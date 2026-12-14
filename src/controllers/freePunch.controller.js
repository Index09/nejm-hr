const User = require('../models/User');
const { USER_STATUS } = require('../config/constants');
const { ok } = require('../utils/response');
const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const audit = require('../utils/audit');
const time = require('../utils/time');

/* ------------------------------------------------------------------
 * The free-punch exception list.
 *
 * Who may punch without a site and without a clock. It is deliberately
 * ONE screen with ONE list rather than a toggle buried in each employee:
 * the question the company actually asks is "who is excused, and why",
 * and that is only answerable if the answers sit in one place.
 *
 * See `models/User.js` -> `freePunch` for what the exception waives, and
 * `utils/attendanceEngine.js` gates 5 and 6 for where it is applied.
 * ------------------------------------------------------------------ */

/** The shape the exceptions screen and the sites counter both read. */
const card = (u) => ({
  id: u._id,
  code: u.code,
  name: u.name,
  nameEn: u.nameEn,
  job: u.job,
  status: u.status,
  anywhere: u.freePunch?.anywhere !== false,
  anytime: u.freePunch?.anytime !== false,
  reason: u.freePunch?.reason || null,
  since: u.freePunch?.since || null,
});

/**
 * GET /free-punch/exceptions
 *
 * Everybody excused, newest first. Not paginated, on purpose: an
 * exception list that needs paging has stopped being an exception list,
 * and both callers (the screen and the sites counter) want the whole
 * thing. `total` is there so the counter need not count the array.
 */
exports.list = asyncHandler(async (req, res) => {
  const users = await User.find({ freePunch: { $exists: true, $ne: null } })
    .select('code name nameEn job status freePunch')
    .sort({ 'freePunch.since': -1, name: 1 })
    .lean();

  return ok(res, {
    items: users.map(card),
    total: users.length,
    active: users.filter((u) => u.status === USER_STATUS.ACTIVE).length,
  });
});

/**
 * PUT /free-punch/exceptions
 *
 * Replaces the whole list. The screen hands back every ticked box, so a
 * man missing from `userIds` has had his exception taken away — that is
 * what PUT means here, and why it is not PATCH.
 *
 * Flags and reason apply to the men being ADDED. Somebody already on the
 * list keeps the reason and the date he was granted it, because that is
 * a record of a decision already taken, not a field to be refreshed on
 * every save of an unrelated name.
 */
exports.replace = asyncHandler(async (req, res) => {
  const ids = Array.isArray(req.body.userIds) ? req.body.userIds.map(String) : null;
  if (!ids) throw ApiError.badRequest('A list of employees is required', 'USER_IDS_REQUIRED');

  const wanted = new Set(ids);
  const found = await User.find({ _id: { $in: ids } }).select('_id name freePunch').lean();
  if (found.length !== wanted.size) {
    throw ApiError.badRequest('An employee on the list does not exist', 'USER_NOT_FOUND');
  }

  const already = await User.find({ freePunch: { $exists: true, $ne: null } })
    .select('_id name freePunch')
    .lean();
  const had = new Set(already.map((u) => String(u._id)));

  const added = ids.filter((id) => !had.has(id));
  const removed = already.filter((u) => !wanted.has(String(u._id)));

  const grant = {
    anywhere: req.body.anywhere !== false,
    anytime: req.body.anytime !== false,
    reason: req.body.reason ? String(req.body.reason).trim() : undefined,
    since: time.dayKey(),
    by: req.user.id,
  };

  if (added.length) {
    await User.updateMany({ _id: { $in: added } }, { $set: { freePunch: grant } });
  }
  if (removed.length) {
    await User.updateMany(
      { _id: { $in: removed.map((u) => u._id) } },
      { $unset: { freePunch: '' } }
    );
  }

  /* The flags can also be changed for men already on the list, without
     disturbing why or when they were granted it. */
  const keeping = ids.filter((id) => had.has(id));
  if (keeping.length) {
    await User.updateMany(
      { _id: { $in: keeping } },
      { $set: { 'freePunch.anywhere': grant.anywhere, 'freePunch.anytime': grant.anytime } }
    );
  }

  if (added.length || removed.length) {
    audit.log(req, {
      action: 'attendance.freePunch',
      entity: 'User',
      summary:
        `Free punch — ${added.length} granted, ${removed.length} withdrawn`
        + (removed.length ? ` (${removed.map((u) => u.name).join('، ')})` : ''),
    });
  }

  const users = await User.find({ freePunch: { $exists: true, $ne: null } })
    .select('code name nameEn job status freePunch')
    .sort({ 'freePunch.since': -1, name: 1 })
    .lean();

  return ok(
    res,
    {
      items: users.map(card),
      total: users.length,
      added: added.length,
      removed: removed.length,
    },
    'Free punch exceptions saved'
  );
});
