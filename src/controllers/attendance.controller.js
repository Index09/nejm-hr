const Attendance = require('../models/Attendance');
const User = require('../models/User');
const Project = require('../models/Project');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const engine = require('../utils/attendanceEngine');
const time = require('../utils/time');
const audit = require('../utils/audit');
const {
  ATTENDANCE_STATUS,
  ATTENDANCE_SOURCE,
  USER_STATUS,
  MOVEMENT,
} = require('../config/constants');

const POPULATE = [
  { path: 'user', select: 'code name nameEn jobTitle department avatar accountNumber' },
  { path: 'project', select: 'name nameEn' },
];

function buildFilter(query) {
  const filter = {};

  if (query.day) filter.dayKey = query.day;
  else if (query.from || query.to) {
    filter.dayKey = {};
    if (query.from) filter.dayKey.$gte = query.from;
    if (query.to) filter.dayKey.$lte = query.to;
  }

  if (query.project) filter.project = query.project;
  if (query.user) filter.user = query.user;
  if (query.status) filter.status = { $in: String(query.status).split(',') };
  if (query.source) filter.source = { $in: String(query.source).split(',') };
  if (query.late === 'true') filter.lateMinutes = { $gt: 0 };
  if (query.open === 'true') filter['checkOut.at'] = null;

  return filter;
}

/**
 * GET /attendance
 * The main attendance table: ?day=YYYY-MM-DD or ?from=&to=, plus project,
 * user, status and source filters. Always 20 rows per page.
 */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = buildFilter(req.query);
  if (!filter.dayKey) filter.dayKey = time.dayKey();

  const result = await paginateQuery(Attendance, filter, {
    page,
    sort: { dayKey: -1, 'checkIn.at': 1 },
    populate: POPULATE,
  });

  return paginated(res, result, 'OK', { day: req.query.day || null });
});

/**
 * GET /attendance/summary
 * The counters above the table — present / late / absent / leave / manual.
 */
exports.summary = asyncHandler(async (req, res) => {
  const filter = buildFilter(req.query);
  if (!filter.dayKey) filter.dayKey = time.dayKey();

  const [byStatus, bySource, expected] = await Promise.all([
    Attendance.aggregate([{ $match: filter }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    Attendance.aggregate([{ $match: filter }, { $group: { _id: '$source', n: { $sum: 1 } } }]),
    User.countDocuments({
      status: { $ne: USER_STATUS.SUSPENDED },
      ...(req.query.project ? { projects: req.query.project } : {}),
    }),
  ]);

  const count = (list, key) => list.find((x) => x._id === key)?.n || 0;

  return ok(res, {
    day: filter.dayKey,
    expected,
    present:
      count(byStatus, ATTENDANCE_STATUS.PRESENT) +
      count(byStatus, ATTENDANCE_STATUS.LATE) +
      count(byStatus, ATTENDANCE_STATUS.EARLY_OUT),
    onTime: count(byStatus, ATTENDANCE_STATUS.PRESENT),
    late: count(byStatus, ATTENDANCE_STATUS.LATE),
    earlyOut: count(byStatus, ATTENDANCE_STATUS.EARLY_OUT),
    absent: count(byStatus, ATTENDANCE_STATUS.ABSENT),
    leave: count(byStatus, ATTENDANCE_STATUS.LEAVE),
    off: count(byStatus, ATTENDANCE_STATUS.OFF),
    waiting: count(byStatus, ATTENDANCE_STATUS.WAITING),
    manual: count(bySource, ATTENDANCE_SOURCE.MANUAL) + count(bySource, ATTENDANCE_SOURCE.ADMIN),
    corrected: count(bySource, ATTENDANCE_SOURCE.CORRECTION),
  });
});

/**
 * GET /attendance/board
 * One row per employee of a site for one day, including the people who have
 * no record at all yet — which is how "who has not punched" is answered.
 */
exports.board = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const day = req.query.day || time.dayKey();

  const userFilter = { status: { $ne: USER_STATUS.SUSPENDED } };
  if (req.query.project) userFilter.projects = req.query.project;

  const [users, records] = await Promise.all([
    User.find(userFilter)
      .select('code name nameEn jobTitle avatar projects shift status')
      .populate('shift', 'name days graceMinutes punchWindowHours type')
      .sort({ name: 1 })
      .lean(),
    Attendance.find({ dayKey: day, ...(req.query.project ? { project: req.query.project } : {}) })
      .populate('project', 'name')
      .lean(),
  ]);

  const byUser = Object.fromEntries(records.map((r) => [String(r.user), r]));

  const rows = users.map((user) => {
    const record = byUser[String(user._id)];
    const dayDef = user.shift ? time.shiftForDay(user.shift, day) : null;
    return {
      user: {
        id: user._id,
        code: user.code,
        name: user.name,
        nameEn: user.nameEn,
        jobTitle: user.jobTitle,
        avatar: user.avatar?.url || null,
      },
      shift: dayDef ? { name: user.shift.name, start: dayDef.start, end: dayDef.end } : null,
      project: record?.project?.name || null,
      checkIn: record?.checkIn?.at || null,
      checkOut: record?.checkOut?.at || null,
      status: record?.status || (dayDef ? ATTENDANCE_STATUS.WAITING : ATTENDANCE_STATUS.OFF),
      source: record?.source || null,
      lateMinutes: record?.lateMinutes || 0,
      workedMinutes: record?.workedMinutes || 0,
      attendanceId: record?._id || null,
    };
  });

  const filtered = req.query.status
    ? rows.filter((r) => String(req.query.status).split(',').includes(r.status))
    : rows;

  const limit = 20;
  const start = (page - 1) * limit;
  return paginated(
    res,
    { items: filtered.slice(start, start + limit), total: filtered.length, page, limit },
    'OK',
    { day }
  );
});

/** GET /attendance/:id */
exports.get = asyncHandler(async (req, res) => {
  const record = await Attendance.findById(req.params.id)
    .populate(POPULATE)
    .populate('corrections.by', 'code name')
    .populate('request', 'code type status');
  if (!record) throw ApiError.notFound('Attendance record not found', 'ATTENDANCE_NOT_FOUND');
  return ok(res, { attendance: record });
});

/** GET /attendance/user/:userId — one employee's record, paginated by day. */
exports.byUser = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = { ...buildFilter(req.query), user: req.params.userId };

  const result = await paginateQuery(Attendance, filter, {
    page,
    sort: { dayKey: -1 },
    populate: { path: 'project', select: 'name nameEn' },
  });

  const stats = await Attendance.aggregate([
    { $match: filter },
    {
      $group: {
        _id: null,
        days: { $sum: 1 },
        late: { $sum: { $cond: [{ $gt: ['$lateMinutes', 0] }, 1, 0] } },
        lateMinutes: { $sum: '$lateMinutes' },
        absent: { $sum: { $cond: [{ $eq: ['$status', ATTENDANCE_STATUS.ABSENT] }, 1, 0] } },
        leave: { $sum: { $cond: [{ $eq: ['$status', ATTENDANCE_STATUS.LEAVE] }, 1, 0] } },
        workedMinutes: { $sum: '$workedMinutes' },
      },
    },
  ]);

  return paginated(res, result, 'OK', { stats: stats[0] || null });
});

/**
 * POST /attendance/manual
 * Direct admin entry — no approval chain. The engineer/supervisor route goes
 * through /me/requests/manual instead, which does need signatures.
 *
 * body: { users:[id], dayKey, projectId, movement, checkInAt, checkOutAt, reason, note }
 */
exports.manualEntry = asyncHandler(async (req, res) => {
  const { users = [], dayKey, projectId, movement = MOVEMENT.BOTH, checkInAt, checkOutAt, reason, note } = req.body;

  if (movement !== MOVEMENT.OUT && !checkInAt) {
    throw ApiError.badRequest('checkInAt is required', 'MISSING_CHECK_IN');
  }
  if (movement !== MOVEMENT.IN && !checkOutAt) {
    throw ApiError.badRequest('checkOutAt is required', 'MISSING_CHECK_OUT');
  }

  const written = [];
  for (const userId of users) {
    // eslint-disable-next-line no-await-in-loop
    const user = await User.findById(userId).populate('shift');
    if (!user) continue;

    const day = user.shift ? time.shiftForDay(user.shift, dayKey) : null;
    // eslint-disable-next-line no-await-in-loop
    const record = await engine.ensureRecord({
      user,
      dayKey,
      day,
      shift: user.shift,
      project: projectId ? { _id: projectId } : null,
    });

    if (record.locked) continue;

    const stamp = { source: ATTENDANCE_SOURCE.ADMIN, by: req.user.id, note };
    if (projectId) record.project = projectId;
    if (movement !== MOVEMENT.OUT) record.checkIn = { ...stamp, at: new Date(checkInAt) };
    if (movement !== MOVEMENT.IN) record.checkOut = { ...stamp, at: new Date(checkOutAt) };

    record.source = ATTENDANCE_SOURCE.ADMIN;
    record.reason = reason;
    record.note = note;
    engine.recalculate(record, day, { reason });
    // eslint-disable-next-line no-await-in-loop
    await record.save();
    written.push({ user: userId, status: record.status });
  }

  audit.log(req, {
    action: 'attendance.manual',
    entity: 'Attendance',
    summary: `Manual attendance for ${written.length} employee(s) on ${dayKey}`,
    after: { dayKey, movement, reason },
  });

  return ok(res, { written: written.length, records: written }, 'Attendance recorded');
});

/**
 * POST /attendance/correct
 * Direct admin correction. The original punch is never overwritten silently —
 * a before/after entry is appended to `corrections`.
 *
 * body: { userId, dayKey, checkInAt?, checkOutAt?, projectId?, markAbsent?, reason, note }
 */
exports.correct = asyncHandler(async (req, res) => {
  const { userId, dayKey, checkInAt, checkOutAt, projectId, markAbsent, reason, note } = req.body;

  const user = await User.findById(userId).populate('shift');
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  const day = user.shift ? time.shiftForDay(user.shift, dayKey) : null;
  const record = await engine.ensureRecord({ user, dayKey, day, shift: user.shift });
  if (record.locked) {
    throw ApiError.badRequest('This day is locked by an approved payroll', 'DAY_LOCKED');
  }

  const before = {
    checkIn: record.checkIn?.at || null,
    checkOut: record.checkOut?.at || null,
    status: record.status,
    project: record.project,
  };

  if (markAbsent) {
    record.checkIn = undefined;
    record.checkOut = undefined;
    record.status = ATTENDANCE_STATUS.ABSENT;
    record.lateMinutes = 0;
    record.earlyMinutes = 0;
    record.workedMinutes = 0;
  } else {
    const stamp = { source: ATTENDANCE_SOURCE.CORRECTION, by: req.user.id };
    if (checkInAt === null) record.checkIn = undefined;
    else if (checkInAt) record.checkIn = { ...(record.checkIn?.toObject?.() || {}), ...stamp, at: new Date(checkInAt) };
    if (checkOutAt === null) record.checkOut = undefined;
    else if (checkOutAt) record.checkOut = { ...(record.checkOut?.toObject?.() || {}), ...stamp, at: new Date(checkOutAt) };
    if (projectId) record.project = projectId;
    engine.recalculate(record, day, { reason });
  }

  record.source = ATTENDANCE_SOURCE.CORRECTION;
  record.reason = reason;
  record.corrections.push({
    by: req.user.id,
    byName: req.user.name,
    reason,
    note,
    before,
    after: {
      checkIn: record.checkIn?.at || null,
      checkOut: record.checkOut?.at || null,
      status: record.status,
      project: record.project,
    },
  });
  await record.save();

  audit.log(req, {
    action: 'attendance.correct',
    entity: 'Attendance',
    entityId: record._id,
    entityCode: user.code,
    summary: `${user.name} ${dayKey}: ${before.status} -> ${record.status}`,
    before,
    after: record.corrections.at(-1).after,
  });

  return ok(res, { attendance: record }, 'Punch corrected');
});

/**
 * POST /attendance/prepare
 * Prepares a date range for a whole site — the "تحضير لفترة" action.
 * Rest days and days already recorded are skipped, nothing is overwritten.
 *
 * body: { projectId, from, to, users?, reason }
 */
exports.prepareRange = asyncHandler(async (req, res) => {
  const { projectId, from, to, users, reason = 'admin_prepare' } = req.body;

  const project = await Project.findById(projectId);
  if (!project) throw ApiError.notFound('Site not found', 'PROJECT_NOT_FOUND');

  const filter = { projects: project._id, status: USER_STATUS.ACTIVE };
  if (users?.length) filter._id = { $in: users };
  const staff = await User.find(filter).populate('shift');

  const keys = time.dayRange(from, to);
  if (keys.length > 62) throw ApiError.badRequest('Range is longer than 62 days', 'RANGE_TOO_LONG');

  let createdCount = 0;
  let skipped = 0;

  for (const user of staff) {
    for (const key of keys) {
      const day = user.shift ? time.shiftForDay(user.shift, key) : null;
      if (!day) { skipped += 1; continue; }

      // eslint-disable-next-line no-await-in-loop
      const existing = await Attendance.findOne({ user: user._id, dayKey: key });
      if (existing?.checkIn?.at || existing?.status === ATTENDANCE_STATUS.LEAVE || existing?.locked) {
        skipped += 1;
        continue;
      }

      // eslint-disable-next-line no-await-in-loop
      const record = existing || (await engine.ensureRecord({ user, dayKey: key, day, shift: user.shift, project }));
      record.project = project._id;
      record.checkIn = { at: time.instantFrom(key, day.startMin), source: ATTENDANCE_SOURCE.ADMIN, by: req.user.id };
      record.checkOut = { at: time.instantFrom(key, day.endMin), source: ATTENDANCE_SOURCE.ADMIN, by: req.user.id };
      record.source = ATTENDANCE_SOURCE.ADMIN;
      record.reason = reason;
      engine.recalculate(record, day, { reason });
      // eslint-disable-next-line no-await-in-loop
      await record.save();
      createdCount += 1;
    }
  }

  audit.log(req, {
    action: 'attendance.prepare',
    entity: 'Attendance',
    summary: `Prepared ${createdCount} day(s) at ${project.name} (${from} → ${to})`,
  });

  return ok(res, { prepared: createdCount, skipped, days: keys.length, employees: staff.length }, 'Range prepared');
});

/**
 * POST /attendance/close-day
 * Marks everyone whose punch window has closed with no check-in as absent, and
 * closes dangling check-ins at the shift end. Safe to run repeatedly.
 *
 * body: { day? }
 */
exports.closeDay = asyncHandler(async (req, res) => {
  const day = req.body.day || time.dayKey(new Date(Date.now() - 6 * 60 * 60 * 1000));

  const staff = await User.find({ status: { $ne: USER_STATUS.SUSPENDED } }).populate('shift');
  let absent = 0;
  let closed = 0;

  for (const user of staff) {
    const dayDef = user.shift ? time.shiftForDay(user.shift, day) : null;
    if (!dayDef) continue;
    if (new Date() < dayDef.windowClosesAt) continue; // still open

    // eslint-disable-next-line no-await-in-loop
    const record = await Attendance.findOne({ user: user._id, dayKey: day });

    if (!record || (!record.checkIn?.at && record.status === ATTENDANCE_STATUS.WAITING)) {
      // eslint-disable-next-line no-await-in-loop
      const doc = record || (await engine.ensureRecord({ user, dayKey: day, day: dayDef, shift: user.shift }));
      if (doc.status === ATTENDANCE_STATUS.LEAVE || doc.locked) continue;
      doc.status = ATTENDANCE_STATUS.ABSENT;
      // eslint-disable-next-line no-await-in-loop
      await doc.save();
      absent += 1;
    } else if (record.checkIn?.at && !record.checkOut?.at && !record.locked) {
      record.checkOut = { at: dayDef.endAt, source: ATTENDANCE_SOURCE.ADMIN, note: 'auto-closed at shift end' };
      engine.recalculate(record, dayDef, { reason: record.reason });
      // eslint-disable-next-line no-await-in-loop
      await record.save();
      closed += 1;
    }
  }

  audit.log(req, {
    action: 'attendance.close_day',
    entity: 'Attendance',
    summary: `${day}: ${absent} marked absent, ${closed} open punches closed`,
  });

  return ok(res, { day, markedAbsent: absent, closedPunches: closed }, 'Day closed');
});
