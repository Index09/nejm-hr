const Leave = require('../models/Leave');
const User = require('../models/User');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const leaves = require('../utils/leave');
const time = require('../utils/time');
const audit = require('../utils/audit');
const { LEAVE_TYPE, USER_STATUS } = require('../config/constants');

/** Days of annual leave granted per year. */
const ANNUAL_ENTITLEMENT = 30;

const POPULATE = [
  { path: 'user', select: 'code name nameEn jobTitle department avatar' },
  { path: 'substitute', select: 'code name nameEn' },
  { path: 'request', select: 'code status steps' },
];

/** GET /leaves */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = {};

  if (req.query.user) filter.user = req.query.user;
  if (req.query.type) filter.type = { $in: String(req.query.type).split(',') };
  if (req.query.status) filter.status = { $in: String(req.query.status).split(',') };
  if (req.query.current === 'true') {
    const today = time.dayKey();
    Object.assign(filter, { status: 'active', fromKey: { $lte: today }, toKey: { $gte: today } });
  }

  const result = await paginateQuery(Leave, filter, { page, sort: { fromKey: -1 }, populate: POPULATE });
  return paginated(res, result);
});

/** GET /leaves/:id */
exports.get = asyncHandler(async (req, res) => {
  const leave = await Leave.findById(req.params.id)
    .populate(POPULATE)
    .populate('approvedBy', 'code name nameEn role');
  if (!leave) throw ApiError.notFound('Leave not found', 'LEAVE_NOT_FOUND');
  return ok(res, { leave });
});

/**
 * GET /leaves/balance/:userId
 * Days used this calendar year per type, and what is left of the annual quota.
 */
exports.balance = asyncHandler(async (req, res) => {
  const year = Number(req.query.year) || new Date().getUTCFullYear();
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;

  const rows = await Leave.find({
    user: req.params.userId,
    status: { $ne: 'cancelled' },
    fromKey: { $lte: to },
    toKey: { $gte: from },
  }).lean();

  const used = Object.fromEntries(Object.values(LEAVE_TYPE).map((t) => [t, 0]));
  rows.forEach((l) => {
    // only the days that actually fall inside the year
    const start = l.fromKey < from ? from : l.fromKey;
    const end = l.toKey > to ? to : l.toKey;
    used[l.type] += time.daysBetween(start, end);
  });

  return ok(res, {
    year,
    entitlement: { annual: ANNUAL_ENTITLEMENT },
    used,
    remaining: { annual: Math.max(0, ANNUAL_ENTITLEMENT - used[LEAVE_TYPE.ANNUAL]) },
  });
});

/**
 * POST /leaves
 * HR entering a leave that was agreed offline — this path skips the approval
 * chain on purpose. The employee-raised path is POST /me/requests/leave.
 */
exports.create = asyncHandler(async (req, res) => {
  const { userId, type, fromKey, toKey, reason, substitute } = req.body;
  if (toKey < fromKey) throw ApiError.badRequest('The end date is before the start date', 'BAD_RANGE');

  const user = await User.findById(userId).populate('shift');
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  const clash = await Leave.findOne({
    user: userId,
    status: 'active',
    fromKey: { $lte: toKey },
    toKey: { $gte: fromKey },
  });
  if (clash) throw ApiError.conflict(`This range overlaps leave ${clash.code}`, 'LEAVE_OVERLAP');

  const leave = await leaves.createLeave(user, {
    type,
    fromKey,
    toKey,
    reason,
    substitute,
    approvedBy: [req.user.id],
  });

  audit.log(req, {
    action: 'leave.create',
    entity: 'Leave',
    entityCode: leave.code,
    summary: `${user.name}: ${type} ${fromKey} → ${toKey} (${leave.days} d)`,
  });

  return created(res, { leave }, 'Leave recorded');
});

/** POST /leaves/:id/cancel — frees the days again. */
exports.cancel = asyncHandler(async (req, res) => {
  const leave = await Leave.findById(req.params.id);
  if (!leave) throw ApiError.notFound('Leave not found', 'LEAVE_NOT_FOUND');
  if (leave.status === 'cancelled') throw ApiError.badRequest('Already cancelled', 'ALREADY_CANCELLED');

  leave.status = 'cancelled';
  leave.cancelledAt = new Date();
  leave.cancelledBy = req.user.id;
  leave.cancelReason = req.body.reason;
  await leave.save();

  await leaves.releaseLeave(leave);

  audit.log(req, {
    action: 'leave.cancel',
    entity: 'Leave',
    entityCode: leave.code,
    summary: `${leave.code} cancelled: ${req.body.reason || '-'}`,
  });

  return ok(res, { leave }, 'Leave cancelled');
});

/**
 * POST /leaves/refresh-statuses
 * Flips employees on and off leave for today and closes finished leaves.
 * Safe to run repeatedly — e.g. once a night.
 */
exports.refreshStatuses = asyncHandler(async (_req, res) => {
  const today = time.dayKey();

  const current = await Leave.find({ status: 'active', fromKey: { $lte: today }, toKey: { $gte: today } })
    .select('user')
    .lean();
  const onLeave = current.map((l) => l.user);

  const [toLeave, toActive, finished] = await Promise.all([
    User.updateMany({ _id: { $in: onLeave }, status: USER_STATUS.ACTIVE }, { $set: { status: USER_STATUS.ON_LEAVE } }),
    User.updateMany({ _id: { $nin: onLeave }, status: USER_STATUS.ON_LEAVE }, { $set: { status: USER_STATUS.ACTIVE } }),
    Leave.updateMany({ status: 'active', toKey: { $lt: today } }, { $set: { status: 'finished' } }),
  ]);

  return ok(res, {
    day: today,
    setOnLeave: toLeave.modifiedCount,
    setActive: toActive.modifiedCount,
    finishedLeaves: finished.modifiedCount,
  });
});
