const Shift = require('../models/Shift');
const User = require('../models/User');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const { hhmmToMinutes } = require('../utils/time');
const audit = require('../utils/audit');
const { WEEK_DAYS } = require('../config/constants');

/**
 * Catches the shift definitions that would break attendance later:
 * a day longer than 16 hours, a day with only one of the two times,
 * or a week with no working day at all.
 */
function validateDays(days) {
  const issues = [];
  if (!Array.isArray(days) || days.length !== 7) {
    return ['days must hold exactly 7 entries, Saturday first'];
  }

  let working = 0;
  days.forEach((d, i) => {
    if (!d || (!d.start && !d.end)) return;
    if (!d.start || !d.end) {
      issues.push(`${WEEK_DAYS[i]}: both start and end are required`);
      return;
    }
    const start = hhmmToMinutes(d.start);
    let end = hhmmToMinutes(d.end);
    if (start === null || end === null) {
      issues.push(`${WEEK_DAYS[i]}: times must look like HH:mm`);
      return;
    }
    if (end <= start) end += 24 * 60; // crosses midnight
    const duration = end - start;
    if (duration > 16 * 60) issues.push(`${WEEK_DAYS[i]}: longer than 16 hours`);
    if (duration < 60) issues.push(`${WEEK_DAYS[i]}: shorter than one hour`);
    working += 1;
  });

  if (!working) issues.push('The shift has no working day');
  return issues;
}

/** Normalises missing or half-filled slots into clean rest days. */
const cleanDays = (days) =>
  days.map((d) => (d && d.start && d.end ? { start: d.start, end: d.end } : {}));

/** GET /shifts */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = {};
  if (req.query.type) filter.type = req.query.type;
  if (req.query.active !== undefined) filter.active = req.query.active === 'true';

  const result = await paginateQuery(Shift, filter, { page, sort: { createdAt: 1 }, lean: false });

  const counts = await User.aggregate([
    { $match: { shift: { $ne: null } } },
    { $group: { _id: '$shift', n: { $sum: 1 } } },
  ]);
  const byShift = Object.fromEntries(counts.map((c) => [String(c._id), c.n]));

  result.items = result.items.map((s) => ({
    ...s.toObject(),
    employeeCount: byShift[String(s._id)] || 0,
    issues: validateDays(s.days),
  }));

  return paginated(res, result, 'OK', { weekDays: WEEK_DAYS });
});

/** GET /shifts/:id */
exports.get = asyncHandler(async (req, res) => {
  const shift = await Shift.findById(req.params.id);
  if (!shift) throw ApiError.notFound('Shift not found', 'SHIFT_NOT_FOUND');
  const employeeCount = await User.countDocuments({ shift: shift._id });
  return ok(res, {
    shift,
    employeeCount,
    issues: validateDays(shift.days),
    weekDays: WEEK_DAYS,
  });
});

/** POST /shifts */
exports.create = asyncHandler(async (req, res) => {
  const days = cleanDays(req.body.days || Array(7).fill(null));
  const issues = validateDays(days);
  if (issues.length) throw ApiError.validation('The shift table is not valid', issues.map((m) => ({ field: 'days', message: m })));

  const shift = await Shift.create({ ...req.body, days });

  audit.log(req, {
    action: 'shift.create',
    entity: 'Shift',
    entityId: shift._id,
    summary: `Shift ${shift.name} created`,
  });

  return created(res, { shift }, 'Shift created');
});

/**
 * PATCH /shifts/:id
 * Editing a shift does NOT rewrite past attendance — every attendance record
 * keeps a frozen snapshot of the shift it was judged against.
 */
exports.update = asyncHandler(async (req, res) => {
  const shift = await Shift.findById(req.params.id);
  if (!shift) throw ApiError.notFound('Shift not found', 'SHIFT_NOT_FOUND');

  const before = shift.toObject();
  if (req.body.days) {
    const days = cleanDays(req.body.days);
    const issues = validateDays(days);
    if (issues.length) throw ApiError.validation('The shift table is not valid', issues.map((m) => ({ field: 'days', message: m })));
    shift.days = days;
  }
  ['name', 'nameEn', 'type', 'kind', 'graceMinutes', 'punchWindowHours', 'active'].forEach((f) => {
    if (req.body[f] !== undefined) shift[f] = req.body[f];
  });
  await shift.save();

  audit.log(req, {
    action: 'shift.update',
    entity: 'Shift',
    entityId: shift._id,
    summary: `Shift ${shift.name} updated`,
    before,
    after: shift.toObject(),
  });

  return ok(res, { shift, issues: validateDays(shift.days) }, 'Shift updated');
});

/** GET /shifts/:id/employees */
exports.employees = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const result = await paginateQuery(
    User,
    { shift: req.params.id },
    { page, sort: { name: 1 }, select: 'code name nameEn jobTitle status projects avatar' }
  );
  return paginated(res, result);
});

/** DELETE /shifts/:id */
exports.remove = asyncHandler(async (req, res) => {
  const shift = await Shift.findById(req.params.id);
  if (!shift) throw ApiError.notFound('Shift not found', 'SHIFT_NOT_FOUND');

  const assigned = await User.countDocuments({ shift: shift._id });
  if (assigned) {
    throw ApiError.conflict(`${assigned} employee(s) still use this shift`, 'SHIFT_IN_USE');
  }

  await shift.deleteOne();
  audit.log(req, { action: 'shift.delete', entity: 'Shift', summary: `Shift ${shift.name} deleted` });
  return ok(res, null, 'Shift deleted');
});
