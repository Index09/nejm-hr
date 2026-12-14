const Extra = require('../models/Extra');
const User = require('../models/User');
const RentalWorker = require('../models/RentalWorker');
const Project = require('../models/Project');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const { nextCode } = require('../utils/code');
const approval = require('../utils/approval');
const time = require('../utils/time');
const audit = require('../utils/audit');
const {
  CODE_PREFIX,
  EXTRA_PAY,
  SHEET_STATUS,
  LEDGER_KIND,
  LEDGER_SOURCE,
  REQUEST_TYPE,
} = require('../config/constants');

/** GET /extras */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = {};
  if (req.query.project) filter.project = req.query.project;
  if (req.query.type) filter.type = req.query.type;
  if (req.query.status) filter.status = req.query.status;
  if (req.query.from || req.query.to) {
    filter.dayKey = {};
    if (req.query.from) filter.dayKey.$gte = req.query.from;
    if (req.query.to) filter.dayKey.$lte = req.query.to;
  }

  const result = await paginateQuery(Extra, filter, {
    page,
    sort: { dayKey: -1 },
    populate: [
      { path: 'project', select: 'code name' },
      { path: 'createdBy', select: 'code name' },
    ],
    // not lean: `total` is a virtual, and it is the column the screen shows
    lean: false,
  });

  // what is approved but still unpaid — the number finance actually chases
  const unpaid = await Extra.aggregate([
    { $match: { status: SHEET_STATUS.APPROVED } },
    { $unwind: '$rows' },
    { $match: { 'rows.pay': EXTRA_PAY.NONE } },
    { $group: { _id: null, rows: { $sum: 1 }, amount: { $sum: '$rows.amount' } } },
  ]);

  return paginated(res, result, 'OK', {
    unpaid: unpaid[0] ? { rows: unpaid[0].rows, amount: unpaid[0].amount } : { rows: 0, amount: 0 },
  });
});

/** GET /extras/:id */
exports.get = asyncHandler(async (req, res) => {
  const extra = await Extra.findById(req.params.id)
    .populate('project', 'code name')
    .populate('createdBy', 'code name')
    .populate('rows.user', 'code name jobTitle')
    .populate('rows.worker', 'code name job');
  if (!extra) throw ApiError.notFound('Sheet not found', 'EXTRA_NOT_FOUND');

  return ok(res, { extra, total: extra.total });
});

/**
 * POST /extras
 * body: { type, dayKey, projectId, rows: [{ userId|workerId, amount, hours, note }] }
 *
 * Refuses outright if anyone on it is already on another live sheet for that
 * day — paying a man twice for one Friday is the mistake this module exists to
 * stop, so it is checked before anything is written, not warned about after.
 */
exports.create = asyncHandler(async (req, res) => {
  const { type, dayKey, projectId } = req.body;

  const project = await Project.findById(projectId);
  if (!project) throw ApiError.badRequest('A valid site is required', 'PROJECT_NOT_FOUND');

  const userIds = req.body.rows.map((r) => r.userId).filter(Boolean);
  const workerIds = req.body.rows.map((r) => r.workerId).filter(Boolean);
  const [users, workers] = await Promise.all([
    User.find({ _id: { $in: userIds } }).select('name').lean(),
    RentalWorker.find({ _id: { $in: workerIds } }).select('name').lean(),
  ]);
  const nameOf = new Map([
    ...users.map((u) => [String(u._id), u.name]),
    ...workers.map((w) => [String(w._id), w.name]),
  ]);

  const rows = req.body.rows.map((r) => ({
    user: r.userId || undefined,
    worker: r.workerId || undefined,
    name: nameOf.get(String(r.userId || r.workerId)) || r.name,
    amount: Number(r.amount),
    hours: r.hours,
    note: r.note,
  }));

  const missing = rows.filter((r) => !r.name);
  if (missing.length) throw ApiError.badRequest('Some people on the sheet do not exist', 'BAD_ROWS');

  const clashing = await Extra.duplicates({ dayKey, rows });
  if (clashing.length) {
    const names = rows.filter((r) => clashing.includes(String(r.user || r.worker))).map((r) => r.name);
    throw ApiError.conflict(
      `Already on another sheet for ${dayKey}: ${names.join('، ')}`,
      'EXTRA_DUPLICATE'
    );
  }

  const extra = await Extra.create({
    code: await nextCode(CODE_PREFIX.EXTRA, 4),
    type,
    dayKey,
    project: project._id,
    rows,
    createdBy: req.user.id,
    note: req.body.note,
  });

  return created(res, { extra, total: extra.total }, 'Extras sheet opened as a draft');
});

/** PATCH /extras/:id — drafts only; re-runs the duplicate check. */
exports.update = asyncHandler(async (req, res) => {
  const extra = await Extra.findById(req.params.id);
  if (!extra) throw ApiError.notFound('Sheet not found', 'EXTRA_NOT_FOUND');
  if (extra.locked || extra.status !== SHEET_STATUS.DRAFT) {
    throw ApiError.conflict(`This sheet is ${extra.status}`, 'SHEET_LOCKED');
  }

  if (req.body.rows) {
    const rows = req.body.rows.map((r) => ({
      user: r.userId || undefined,
      worker: r.workerId || undefined,
      name: r.name,
      amount: Number(r.amount),
      hours: r.hours,
      note: r.note,
    }));
    const clashing = await Extra.duplicates({ dayKey: extra.dayKey, rows, exclude: extra._id });
    if (clashing.length) {
      throw ApiError.conflict('Someone on this sheet is already on another one', 'EXTRA_DUPLICATE');
    }
    extra.rows = rows;
  }
  if (req.body.note !== undefined) extra.note = req.body.note;
  await extra.save();

  return ok(res, { extra, total: extra.total }, 'Sheet updated');
});

/** POST /extras/:id/submit */
exports.submit = asyncHandler(async (req, res) => {
  const extra = await Extra.findById(req.params.id).populate('project', 'name');
  if (!extra) throw ApiError.notFound('Sheet not found', 'EXTRA_NOT_FOUND');
  if (extra.status !== SHEET_STATUS.DRAFT) {
    throw ApiError.conflict(`This sheet is already ${extra.status}`, 'SHEET_LOCKED');
  }
  if (!extra.rows.length) throw ApiError.badRequest('The sheet is empty', 'SHEET_EMPTY');

  const request = await approval.createRequest({
    type: REQUEST_TYPE.EXTRA,
    requester: req.account,
    project: extra.project._id,
    title: 'إضافي',
    summary: `${extra.type} — ${extra.dayKey} — ${extra.project.name} — ${extra.rows.length} شخص — ${extra.total} ريال`,
    payload: { extraId: String(extra._id) },
    subjects: extra.rows.map((r) => r.user).filter(Boolean),
  });

  extra.status = SHEET_STATUS.PENDING;
  extra.request = request._id;
  await extra.save();

  return created(res, { extra, request }, 'Sheet sent for approval');
});

/**
 * PATCH /extras/:id/rows/:rowId/pay
 * body: { pay, note? }
 *
 * Money moves here, not on the signature. `account` posts the amount onto a
 * rental worker's statement instead of paying him cash — the "ترحيل لكشف حسابه"
 * button in the dashboard.
 */
exports.payRow = asyncHandler(async (req, res) => {
  const extra = await Extra.findById(req.params.id);
  if (!extra) throw ApiError.notFound('Sheet not found', 'EXTRA_NOT_FOUND');
  if (extra.status !== SHEET_STATUS.APPROVED) {
    throw ApiError.conflict('Only an approved sheet can be settled', 'NOT_APPROVED');
  }

  const row = extra.rows.id(req.params.rowId);
  if (!row) throw ApiError.notFound('Row not found', 'ROW_NOT_FOUND');
  if (row.pay !== EXTRA_PAY.NONE) {
    throw ApiError.conflict(`This row is already ${row.pay}`, 'ALREADY_SETTLED');
  }

  const pay = req.body.pay || EXTRA_PAY.PAID;
  if (pay === EXTRA_PAY.ACCOUNT) {
    if (!row.worker) {
      throw ApiError.badRequest('Only a rental worker has a statement', 'NOT_RENTAL_WORKER');
    }
    await RentalWorker.updateOne(
      { _id: row.worker },
      {
        $push: {
          ledger: {
            date: time.dayKey(),
            description: `إضافي ${extra.dayKey} (${extra.code})`,
            amount: row.amount,
            kind: LEDGER_KIND.CREDIT,
            source: LEDGER_SOURCE.EXTRA,
            by: req.user.id,
          },
        },
      }
    );
  }

  row.pay = pay;
  row.paidKey = time.dayKey();
  row.paidBy = req.user.id;
  if (req.body.note) row.note = req.body.note;
  await extra.save();

  audit.log(req, {
    action: 'extra.pay',
    entity: 'Extra',
    entityId: extra._id,
    entityCode: extra.code,
    summary: `${row.name} — ${row.amount} — ${pay}`,
  });

  return ok(res, { row, total: extra.total }, 'Row settled');
});

/** DELETE /extras/:id — drafts only. */
exports.remove = asyncHandler(async (req, res) => {
  const extra = await Extra.findById(req.params.id);
  if (!extra) throw ApiError.notFound('Sheet not found', 'EXTRA_NOT_FOUND');
  if (extra.status !== SHEET_STATUS.DRAFT) {
    throw ApiError.conflict(`This sheet is ${extra.status}`, 'SHEET_LOCKED');
  }

  await extra.deleteOne();
  return ok(res, null, 'Draft deleted');
});
