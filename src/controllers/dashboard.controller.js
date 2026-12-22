const Attendance = require('../models/Attendance');
const User = require('../models/User');
const Project = require('../models/Project');
const Document = require('../models/Document');
const Request = require('../models/Request');
const RentalWorker = require('../models/RentalWorker');
/* populated below — required here so this controller registers the model
   itself rather than relying on some other file having loaded it first */
require('../models/Shift');
const asyncHandler = require('../utils/asyncHandler');
const { ok } = require('../utils/response');
const time = require('../utils/time');
const engine = require('../utils/attendanceEngine');
const {
  ATTENDANCE_STATUS,
  USER_STATUS,
  RENTAL_STATUS,
  REQUEST_STATUS,
} = require('../config/constants');

/**
 * GET /dashboard
 *
 * The home screen in one call: the KPI row, attendance per site, the
 * workforce split, the week's trend and the documents about to run out.
 *
 * Why this is not `/attendance/summary`
 * -------------------------------------
 * The summary aggregates the Attendance COLLECTION. A man who has not
 * punched has no row, so before a day is closed he is in none of its
 * counters — on a normal morning the tiles read present 0, late 0, absent 0
 * and the workforce is simply missing. The board endpoint gets this right
 * because it starts from the people and falls back to `waiting` / `off`.
 *
 * So this starts from the people too. Everyone who is not suspended is in
 * exactly one bucket, and the buckets add up to the workforce — which is
 * the one property a dashboard has to have, because the whole point of it
 * is that the numbers are the company.
 */
exports.home = asyncHandler(async (req, res) => {
  const day = req.query.day || time.dayKey();
  const projectId = req.query.projectId || req.query.project || null;

  const userFilter = { status: { $ne: USER_STATUS.SUSPENDED } };
  if (projectId) userFilter.projects = projectId;

  const [staff, records, projects, pending, rentals] = await Promise.all([
    User.find(userFilter)
      .select('code name status projects shift')
      .populate('shift', 'name days graceMinutes punchWindowHours type')
      .lean(),
    Attendance.find({ dayKey: day, ...(projectId ? { project: projectId } : {}) })
      .select('user project status lateMinutes')
      .lean(),
    Project.find({ active: { $ne: false } }).select('name').lean(),
    Request.countDocuments({ status: REQUEST_STATUS.PENDING }),
    RentalWorker.find({ status: RENTAL_STATUS.ACTIVE, ...(projectId ? { project: projectId } : {}) })
      .select('dailyRate project').lean(),
  ]);

  const byUser = Object.fromEntries(records.map((r) => [String(r.user), r]));

  /* ---- one bucket per person, so the tiles add up to the workforce ---- */
  const counters = {
    present: 0, onTime: 0, late: 0, earlyOut: 0,
    absent: 0, leave: 0, off: 0, waiting: 0,
  };
  let missedStart = 0;
  const perProject = {};

  for (const person of staff) {
    const record = byUser[String(person._id)];
    const dayDef = person.shift ? time.shiftForDay(person.shift, day) : null;

    /* No record is not "absent". Until the punch window has closed he is
       simply not due yet — that is the "لم تبدأ فترتهم" tile, and calling
       it absence is how a night shift gets marked absent every morning. */
    let status = record?.status
      || (dayDef ? ATTENDANCE_STATUS.WAITING : ATTENDANCE_STATUS.OFF);

    /*
     * Grace gone with nobody in.
     *
     * The comment above is still right that no record is not absence —
     * but only until his grace runs out. After that "لم تبدأ فترتهم" is
     * a board claiming at five in the afternoon that a man on an 07:00
     * shift has not started yet.
     *
     * A night shift is still safe: its `dayDef.startAt` is tonight, so
     * the deadline has not passed this morning and he stays waiting.
     */
    if (status === ATTENDANCE_STATUS.WAITING) {
      const deadline = record?.shiftSnapshot?.start
        ? engine.graceEndsAt(day, record.shiftSnapshot)
        : (dayDef && engine.graceEndsAt(day, {
          start: dayDef.start,
          graceMinutes: dayDef.graceMinutes,
        }));
      if (deadline && new Date() > deadline && !record?.checkIn?.at) {
        status = ATTENDANCE_STATUS.ABSENT;
        missedStart += 1;
      }
    }

    if (status === ATTENDANCE_STATUS.PRESENT) { counters.present++; counters.onTime++; }
    else if (status === ATTENDANCE_STATUS.LATE) { counters.present++; counters.late++; }
    else if (status === ATTENDANCE_STATUS.EARLY_OUT) { counters.present++; counters.earlyOut++; }
    else if (status === ATTENDANCE_STATUS.ABSENT) counters.absent++;
    else if (status === ATTENDANCE_STATUS.LEAVE) counters.leave++;
    else if (status === ATTENDANCE_STATUS.OFF) counters.off++;
    else counters.waiting++;

    const key = String(record?.project || person.projects?.[0] || '');
    if (!perProject[key]) perProject[key] = { expected: 0, present: 0 };
    perProject[key].expected++;
    if ([ATTENDANCE_STATUS.PRESENT, ATTENDANCE_STATUS.LATE, ATTENDANCE_STATUS.EARLY_OUT]
      .includes(status)) perProject[key].present++;
  }

  const expected = staff.length;
  /* The people the day actually asks for — a rest day is not a no-show, so
     the percentage is against those due in, not against the payroll. */
  const due = expected - counters.off - counters.leave;

  /* ---- the workforce split, including the suspended ---- */
  const workforce = await User.aggregate([
    { $group: { _id: '$status', n: { $sum: 1 } } },
  ]);
  const headcount = Object.fromEntries(workforce.map((w) => [w._id, w.n]));

  /* ---- the week behind, for the trend line ---- */
  const days = [];
  for (let i = 6; i >= 0; i--) days.push(time.addDays(day, -i));
  const weekRows = await Attendance.aggregate([
    { $match: { dayKey: { $in: days } } },
    {
      $group: {
        _id: '$dayKey',
        present: {
          $sum: {
            $cond: [{
              $in: ['$status', [ATTENDANCE_STATUS.PRESENT, ATTENDANCE_STATUS.LATE,
                ATTENDANCE_STATUS.EARLY_OUT]],
            }, 1, 0],
          },
        },
        counted: {
          $sum: {
            $cond: [{ $in: ['$status', [ATTENDANCE_STATUS.OFF, ATTENDANCE_STATUS.LEAVE]] }, 0, 1],
          },
        },
      },
    },
  ]);
  const weekBy = Object.fromEntries(weekRows.map((w) => [w._id, w]));
  const week = days.map((d) => {
    const row = weekBy[d];
    /* A day with no records at all is not 0% attendance — it is a day
       nobody has closed. It is reported as null and the chart leaves a gap
       rather than drawing a crash that did not happen. */
    const rate = row && row.counted
      ? Math.round((row.present / row.counted) * 100)
      : (d === day && due ? Math.round((counters.present / due) * 100) : null);
    return { day: d, weekDay: time.weekDayName(d), rate };
  });

  /* ---- documents about to run out ---- */
  const soon = await Document.find({ active: true, expiryKey: { $lte: time.addDays(day, 30) } })
    .populate('user', 'code name')
    .sort({ expiryKey: 1 }).limit(10).lean();

  const projectName = Object.fromEntries(projects.map((p) => [String(p._id), p.name]));

  return ok(res, {
    day,
    attendance: {
      ...counters,
      expected,
      due,
      rate: due ? Math.round((counters.present / due) * 100) : 0,
      /* how many of the absent are "has not turned up yet today" rather
         than a day already closed. Not a bucket of its own — it is a
         subset of `absent`, and adding it to the counters would make the
         workforce add up to more than itself. */
      missedStart,
      /* the buckets add up to the workforce — the dashboard's own invariant,
         returned so a client can assert it rather than trust it */
      accountedFor: Object.values(counters).reduce((a, b) => a + b, 0) - counters.present,
    },
    sites: Object.entries(perProject)
      .filter(([id]) => id)
      .map(([id, v]) => ({
        id,
        name: projectName[id] || '—',
        expected: v.expected,
        present: v.present,
        rate: v.expected ? Math.round((v.present / v.expected) * 100) : 0,
      }))
      .sort((a, b) => b.expected - a.expected),
    workforce: {
      total: Object.values(headcount).reduce((a, b) => a + b, 0),
      active: headcount[USER_STATUS.ACTIVE] || 0,
      onLeave: headcount[USER_STATUS.ON_LEAVE] || 0,
      suspended: headcount[USER_STATUS.SUSPENDED] || 0,
    },
    approvals: { pending },
    rental: {
      active: rentals.length,
      dailyCost: rentals.reduce((a, w) => a + (w.dailyRate || 0), 0),
    },
    week,
    documents: soon.map((d) => ({
      id: d._id,
      code: d.user?.code || null,
      holder: d.holderName,
      type: d.type,
      expiryKey: d.expiryKey,
      daysLeft: time.daysUntil(d.expiryKey, day),
    })),
  });
});
