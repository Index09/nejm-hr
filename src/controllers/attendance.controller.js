const Attendance = require('../models/Attendance');
const User = require('../models/User');
const Project = require('../models/Project');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { term, rx, toId } = require('../utils/search');
const { ok, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const engine = require('../utils/attendanceEngine');
const storage = require('../utils/storage');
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

  /**
   * `dayKey` and `userId` are what every other route in this API calls these,
   * and what the clients send. This one only read `day` and `user`, so a
   * perfectly reasonable `?dayKey=2026-12-01` was ignored and the list
   * quietly answered for TODAY instead — a wrong answer with a 200 on it,
   * which nobody can see is wrong. Both spellings are read now.
   */
  const day = query.dayKey || query.day;
  const user = query.userId || query.user;

  if (day) filter.dayKey = day;
  else if (query.from || query.to) {
    filter.dayKey = {};
    if (query.from) filter.dayKey.$gte = query.from;
    if (query.to) filter.dayKey.$lte = query.to;
  }

  const project = query.projectId || query.project;
  /* cast: this filter also feeds aggregates, which do NOT cast for you
     — see toId in utils/search for what that costs when it is skipped */
  if (project) filter.project = toId(project);
  if (user) filter.user = toId(user);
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
/* Anything that narrows the list to something other than a single day. */
const NARROWING = ['userId', 'user', 'source', 'status', 'project', 'projectId',
  'late', 'open', 'search', 'q', 'query', 'keyword'];

/**
 * Turns what somebody typed into a filter on the attendance rows.
 *
 * The words people search attendance by — a name, a code, an account
 * number, a job title, a site — are not ON the attendance row. They live
 * on the man and on the site it points at, so the men and sites that match
 * are looked up first and the rows are filtered by those ids.
 *
 * Returns null when nothing was typed, and MATCH_NOTHING when something
 * was typed and matched nobody. Those two have to stay apart: collapsing
 * them hands back the unfiltered list for a search that found nothing,
 * which reads as 'here is everything' instead of 'no such man'.
 */
const MATCH_NOTHING = { _id: null };

async function searchFilter(query) {
  const typed = term(query);
  if (!typed) return null;
  const matcher = rx(typed);

  const [people, sites] = await Promise.all([
    User.find({
      $or: [
        { name: matcher }, { nameEn: matcher }, { code: matcher },
        { accountNumber: matcher }, { jobTitle: matcher }, { department: matcher },
      ],
    }).select('_id').lean(),
    Project.find({ $or: [{ name: matcher }, { nameEn: matcher }] }).select('_id').lean(),
  ]);

  const or = [];
  if (people.length) or.push({ user: { $in: people.map((u) => u._id) } });
  if (sites.length) or.push({ project: { $in: sites.map((s) => s._id) } });
  if (!or.length) return MATCH_NOTHING;
  return or.length === 1 ? or[0] : { $or: or };
}

/**
 * The counters over the table — حاضر / متأخر / غياب / لم تبدأ فترتهم / إجازة —
 * and the number on each tab.
 *
 * Computed from the SAME filter the list ran on, so the day, the site and the
 * typed words all count. A tile that ignored the filter would say 9 present
 * while the table under it showed one site's three men, and the man reading
 * it has no way to tell which number is answering his question.
 *
 * But NOT the status filter, deliberately. The tabs are how you pick a
 * status, so narrowing the counts by the one already picked would show 0
 * against every other tab the moment you left الكل — and 0 on a tab is
 * indistinguishable from "nothing there", so nobody would click back.
 * `?status=absent` therefore filters the ROWS and leaves the TABS alone.
 *
 * One pass over the rows, not one query per tile: $facet counts by status
 * and by source together, and six counters that each re-ran the same match
 * would make the list six times the work for numbers nobody paged through.
 */
/**
 * How many of the waiting rows under this filter have run out of grace.
 *
 * Shared by the list tiles and by /attendance/summary. They answer the
 * same question for the same screen, and two copies of this rule would
 * disagree the first time one of them was edited — which is the sort of
 * difference nobody notices until two numbers on one page stop matching.
 */
async function missedStartCount(filter, at = new Date()) {
  const { status, ...rest } = filter;
  const rows = await Attendance
    .find({ ...rest, status: ATTENDANCE_STATUS.WAITING })
    .select('dayKey shiftSnapshot checkIn.at status')
    .lean();
  return rows.filter((row) => engine.missedStart(row, at)).length;
}

async function listStats(filter) {
  const { status, ...rest } = filter;

  const [facet] = await Attendance.aggregate([
    { $match: rest },
    {
      $facet: {
        byStatus: [{ $group: { _id: '$status', n: { $sum: 1 } } }],
        bySource: [{ $group: { _id: '$source', n: { $sum: 1 } } }],
        all: [{ $count: 'n' }],
      },
    },
  ]);

  const n = (rows, key) => rows.find((r) => r._id === key)?.n || 0;
  const byStatus = facet?.byStatus || [];
  const bySource = facet?.bySource || [];

  /*
   * Men whose grace ran out with nobody in.
   *
   * Their rows still SAY waiting, because nothing rewrites them: there is
   * no sweep, and `recalculate` runs on a punch or a correction, so a man
   * who simply never arrives triggers no code at all. Left alone, he reads
   * لم تبدأ فترتهم for the rest of the day — on an 07:00 shift that is a
   * board still saying "not in yet" at five in the afternoon.
   *
   * Counted here instead, at the moment somebody looks. Only the waiting
   * rows are fetched and only their snapshot is read, so this is one small
   * query over one day's workforce, not a scan.
   */
  const missed = await missedStartCount(filter);

  return {
    /* the الكل tab: every row the filter allows, whatever its status */
    all: facet?.all?.[0]?.n || 0,

    /*
     * حضور counts the men who turned up, late or gone early included — the
     * tab sits opposite غياب, and a man who came in at 09:30 did not fail
     * to come in. `onTime` is there for whoever wants the stricter number.
     */
    present:
      n(byStatus, ATTENDANCE_STATUS.PRESENT) +
      n(byStatus, ATTENDANCE_STATUS.LATE) +
      n(byStatus, ATTENDANCE_STATUS.EARLY_OUT),
    onTime: n(byStatus, ATTENDANCE_STATUS.PRESENT),
    late: n(byStatus, ATTENDANCE_STATUS.LATE),
    earlyOut: n(byStatus, ATTENDANCE_STATUS.EARLY_OUT),
    /* غياب: the rows already marked absent, plus the men whose grace has
       run out today. He moves back out of here the moment he punches. */
    absent: n(byStatus, ATTENDANCE_STATUS.ABSENT) + missed,
    leave: n(byStatus, ATTENDANCE_STATUS.LEAVE),
    off: n(byStatus, ATTENDANCE_STATUS.OFF),
    /* لم تبدأ فترتهم: only those still inside their grace */
    waiting: Math.max(0, n(byStatus, ATTENDANCE_STATUS.WAITING) - missed),

    /* so a screen can show "لم يحضروا بعد" separately if it wants to, and
       so the number is auditable rather than silently folded in */
    missedStart: missed,

    manual: n(bySource, ATTENDANCE_SOURCE.MANUAL) + n(bySource, ATTENDANCE_SOURCE.ADMIN),
    corrected: n(bySource, ATTENDANCE_SOURCE.CORRECTION),
  };
}


exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = buildFilter(req.query);

  /*
   * Today, but ONLY when nothing else was asked for.
   *
   * `/attendance` with no query is the board, and the board means today.
   * `?source=correction` is a different question — every correction,
   * whenever it was made — and quietly pinning it to today answered a
   * question nobody asked: eight corrections spread over six days came
   * back as the one made this morning, with a 200 on it. The same held
   * for `?userId=`, where the man's history collapsed to a single row.
   *
   * So the default applies only to a query that narrows nothing. Ask for
   * a day and you get that day; ask for a kind and you get all of them.
   */
  const narrowed = NARROWING.some((k) => req.query[k] !== undefined && req.query[k] !== '');
  if (!filter.dayKey && !narrowed) filter.dayKey = time.dayKey();

  /* the typed words, resolved to the men and sites they name */
  const search = await searchFilter(req.query);
  /* $and, not Object.assign: a search that matched only SITES carries its
     own `project` clause, and merging that over an explicit ?project=
     would widen the very filter the caller set. Anded, both must hold. */
  if (search) filter.$and = [...(filter.$and || []), search];

  /* both read the same filter, so they go together rather than one after
     the other — the stats are not a second request the screen waits on */
  const [result, stats] = await Promise.all([
    paginateQuery(Attendance, filter, {
      page,
      sort: { dayKey: -1, 'checkIn.at': 1 },
      populate: POPULATE,
    }),
    listStats(filter),
  ]);

  /*
   * A corrected row without the correction on it is half an answer: the
   * screen that lists them is there to review WHAT was changed and by
   * whom, and would otherwise have to fetch each row again one at a
   * time. Only the latest is carried — the rest are on GET /attendance/:id.
   */
  result.items = result.items.map((raw) => {
    const row = engine.present(raw);
    const all = raw.corrections || [];
    const last = all[all.length - 1] || null;
    return {
      ...row,
      corrections: undefined,
      correctionCount: all.length,
      correction: last && {
        at: last.at,
        by: last.by,
        byName: last.byName || null,
        reason: last.reason || null,
        note: last.note || null,
        before: last.before || null,
        after: last.after || null,
        request: last.request || null,
      },
    };
  });

  const applied = typeof filter.dayKey === 'string' ? filter.dayKey : null;
  return paginated(res, result, 'OK', {
    /* what the list is actually showing, so a default can never pass for
       a choice the caller made */
    day: applied,
    dayKey: applied,
    from: filter.dayKey?.$gte || null,
    to: filter.dayKey?.$lte || null,
    search: term(req.query),
    project: filter.project ? String(filter.project) : null,
    scope: applied ? 'day' : (filter.dayKey ? 'range' : 'all'),
    source: req.query.source ? String(req.query.source).split(',') : null,
    corrected: result.items.filter((r) => r.correctionCount > 0).length,

    /* the tiles and the tab numbers, filtered the same way the rows were
       — except by status, which is what the tabs themselves pick */
    stats,
    statusFiltered: Boolean(filter.status),
  });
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

  /* the same rule the list tiles use — see missedStartCount */
  const missed = await missedStartCount(filter);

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
    absent: count(byStatus, ATTENDANCE_STATUS.ABSENT) + missed,
    leave: count(byStatus, ATTENDANCE_STATUS.LEAVE),
    off: count(byStatus, ATTENDANCE_STATUS.OFF),
    waiting: Math.max(0, count(byStatus, ATTENDANCE_STATUS.WAITING) - missed),
    missedStart: missed,
    manual: count(bySource, ATTENDANCE_SOURCE.MANUAL) + count(bySource, ATTENDANCE_SOURCE.ADMIN),
    corrected: count(bySource, ATTENDANCE_SOURCE.CORRECTION),
  });
});

/**
 * What one man reads on the board.
 *
 * A stored row is believed unless it is a `waiting` whose grace has run
 * out. With no row at all there is nothing to believe: a shift covering
 * today means he is expected, and past start plus grace that makes him
 * absent rather than merely not-in-yet.
 */
function boardStatus(record, dayDef, dayKey) {
  if (record?.status) {
    return engine.missedStart(record, new Date())
      ? ATTENDANCE_STATUS.ABSENT
      : record.status;
  }
  if (!dayDef) return ATTENDANCE_STATUS.OFF;
  const deadline = engine.graceEndsAt(dayKey, {
    start: dayDef.start,
    graceMinutes: dayDef.graceMinutes,
  });
  return deadline && new Date() > deadline
    ? ATTENDANCE_STATUS.ABSENT
    : ATTENDANCE_STATUS.WAITING;
}

/**
 * GET /attendance/board
 * One row per employee of a site for one day, including the people who have
 * no record at all yet — which is how "who has not punched" is answered.
 */
exports.board = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  /* `dayKey` as well as `day`: the dashboard has been sending `dayKey` and
     silently getting today back, because only `day` was ever read. */
  const day = req.query.day || req.query.dayKey || time.dayKey();

  const userFilter = { status: { $ne: USER_STATUS.SUSPENDED } };
  if (req.query.project) userFilter.projects = req.query.project;

  const [users, records] = await Promise.all([
    User.find(userFilter)
      .select('code name nameEn jobTitle avatar projects shift status')
      .populate('shift', 'name days graceMinutes punchWindowHours type')
      .populate('projects', 'name')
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

    /*
     * Which site this man belongs to on this row.
     *
     * It used to be read off the attendance record alone, which meant the
     * column was blank for everybody who had not punched yet — exactly the
     * people a supervisor opens this board to chase. Where he PUNCHED is
     * the better answer when there is one, because a man can be sent to
     * another site for the day; where he is ASSIGNED is the answer the
     * rest of the time, and `projectSource` says which of the two you are
     * looking at so "expected at" is never drawn as "was at".
     *
     * A man on several sites with no punch yet shows the first; `projects`
     * carries the rest rather than the row quietly picking a winner.
     */
    const assigned = Array.isArray(user.projects) ? user.projects.filter(Boolean) : [];
    const punched = record?.project || null;
    const site = punched || assigned[0] || null;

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
      /* still the plain name, so nothing reading this column has to change */
      project: site?.name || null,
      projectId: site?._id || null,
      projectSource: site ? (punched ? 'punch' : 'assigned') : null,
      projects: assigned.map((p) => ({ id: p._id, name: p.name })),
      checkIn: record?.checkIn?.at || null,
      checkInPhoto: storage.photoUrl(record?.checkIn?.photo),
      checkOutPhoto: storage.photoUrl(record?.checkOut?.photo),
      hasPhoto: Boolean(record?.checkIn?.photo || record?.checkOut?.photo),
      checkOut: record?.checkOut?.at || null,
      /*
       * The board is the "who has not punched" screen, so the same rule
       * applies here: once his grace has gone he reads غياب, not "not in
       * yet". A man with no row at all is judged on the shift itself,
       * since there is no snapshot to read.
       */
      status: boardStatus(record, dayDef, day),
      source: record?.source || null,
      lateMinutes: record?.lateMinutes || 0,
      workedMinutes: record?.workedMinutes || 0,
      attendanceId: record?._id || null,
    };
  });

  const byStatus = req.query.status
    ? rows.filter((r) => String(req.query.status).split(',').includes(r.status))
    : rows;

  /*
   * Search every column the board draws.
   *
   * It runs over the built rows rather than the database because the row
   * is where the columns exist: `project` can come from the man's file
   * OR from his punch, and `status` is computed for everybody who has no
   * record at all. A Mongo query cannot see either, so a search pushed
   * down to the collection would quietly miss the men it matters for.
   *
   * The whole non-suspended staff is already in memory by this point, so
   * this costs a pass over an array that was built regardless.
   *
   * Times are matched as the board prints them — searching `07:` finds
   * the seven-o'clock arrivals — and the minute counts as plain numbers.
   */
  const text = term(req.query);
  const matcher = text ? rx(text) : null;
  const filtered = text
    ? byStatus.filter((r) => {
      const hhmm = (at) => (at ? time.minutesToHHmm(time.minutesOfDay(new Date(at))) : '');
      return [
        r.user.code, r.user.name, r.user.nameEn, r.user.jobTitle,
        r.project, r.shift?.name, r.status, r.source,
        hhmm(r.checkIn), hhmm(r.checkOut),
        String(r.lateMinutes), String(r.workedMinutes),
        ...r.projects.map((p) => p.name),
      ].some((field) => field && matcher.test(String(field)));
    })
    : byStatus;

  const limit = 20;
  const start = (page - 1) * limit;
  return paginated(
    res,
    { items: filtered.slice(start, start + limit), total: filtered.length, page, limit },
    'OK',
    { day, search: text || null, matched: filtered.length, staff: rows.length }
  );
});

/** GET /attendance/:id */
exports.get = asyncHandler(async (req, res) => {
  const record = await Attendance.findById(req.params.id)
    .populate(POPULATE)
    .populate('corrections.by', 'code name')
    .populate('request', 'code type status');
  if (!record) throw ApiError.notFound('Attendance record not found', 'ATTENDANCE_NOT_FOUND');
  return ok(res, { attendance: engine.present(record) });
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

  result.items = engine.presentMany(result.items);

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

  return ok(res, { written: written.length, records: engine.presentMany(written) }, 'Attendance recorded');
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

  return ok(res, { attendance: engine.present(record) }, 'Punch corrected');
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
