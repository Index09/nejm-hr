const Leave = require('../models/Leave');
const Attendance = require('../models/Attendance');
const User = require('../models/User');
const engine = require('./attendanceEngine');
const notify = require('./notify');
const time = require('./time');
const { nextYearlyCode } = require('./code');
const {
  ATTENDANCE_STATUS,
  ATTENDANCE_SOURCE,
  USER_STATUS,
  CODE_PREFIX,
  NOTIFICATION_TYPE,
} = require('../config/constants');

/*
 * Creating a leave is the same work whether it arrives from the mobile app
 * through the approval chain or is entered straight by HR, so both paths call
 * this. Marking the days is what stops the app recording attendance during a
 * leave — the punch gate then has nothing to judge.
 */

/** Writes `status` onto every day in the range, skipping days a payroll locked. */
async function markDays(user, fromKey, toKey, leaveId) {
  for (const key of time.dayRange(fromKey, toKey)) {
    // eslint-disable-next-line no-await-in-loop
    const existing = await Attendance.findOne({ user: user._id, dayKey: key });
    if (existing?.locked) continue;

    const day = user.shift ? time.shiftForDay(user.shift, key) : null;
    const record =
      existing ||
      // eslint-disable-next-line no-await-in-loop
      (await engine.ensureRecord({ user, dayKey: key, day, shift: user.shift }));

    record.status = day ? ATTENDANCE_STATUS.LEAVE : ATTENDANCE_STATUS.OFF;
    record.source = ATTENDANCE_SOURCE.ADMIN;
    record.leave = leaveId;
    record.lateMinutes = 0;
    record.earlyMinutes = 0;
    // eslint-disable-next-line no-await-in-loop
    await record.save();
  }
}

/** Flags the employee on leave (or back to active) for today. */
async function syncUserStatus(userId, fromKey, toKey) {
  const today = time.dayKey();
  const onLeave = fromKey <= today && toKey >= today;
  await User.updateOne(
    { _id: userId, status: onLeave ? USER_STATUS.ACTIVE : USER_STATUS.ON_LEAVE },
    { $set: { status: onLeave ? USER_STATUS.ON_LEAVE : USER_STATUS.ACTIVE } }
  );
}

/**
 * The leave already covering any part of this range, or null.
 *
 * Anything but a CANCELLED leave occupies its days: one still running,
 * and one the man already took and came back from. Only a cancellation
 * genuinely frees them.
 *
 * Both ways into a leave use this — the one HR types in and the one that
 * arrives through the approval chain — because a duplicate raised on the
 * phone and signed a week later is exactly as wrong as one typed twice,
 * and the approval path had no check at all.
 */
async function overlapping(userId, fromKey, toKey, exceptId = null) {
  return Leave.findOne({
    user: userId,
    status: { $ne: 'cancelled' },
    fromKey: { $lte: toKey },
    toKey: { $gte: fromKey },
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
  }).lean();
}

/**
 * Creates the Leave row, blocks its days and notifies the employee.
 * @param {object} user  full user document (shift populated)
 */
async function createLeave(user, {
  type, fromKey, toKey, reason, substitute, attachment, attachments, request, approvedBy = [],
}) {
  const leave = await Leave.create({
    code: await nextYearlyCode(CODE_PREFIX.LEAVE),
    user: user._id,
    type,
    fromKey,
    toKey,
    days: time.daysBetween(fromKey, toKey),
    returnKey: time.addDays(toKey, 1),
    reason,
    substitute: substitute || null,
    attachment: attachment || attachments?.[0] || null,
    status: 'active',
    request: request || null,
    approvedBy,
    approvedAt: new Date(),
  });

  await markDays(user, fromKey, toKey, leave._id);
  await syncUserStatus(user._id, fromKey, toKey);

  notify.push(user._id, {
    type: NOTIFICATION_TYPE.REQUEST_APPROVED,
    title: `تمت الموافقة على إجازتك ${leave.code}`,
    body: `${fromKey} → ${toKey} (${leave.days} يوم)`,
    entity: 'Leave',
    entityId: leave._id,
    entityCode: leave.code,
  });

  return leave;
}

/**
 * Hands a stretch of days back: they stop being leave and become whatever
 * the attendance rules make of them.
 *
 * The status has to be cleared BEFORE recalculating. `engine.recalculate`
 * returns early on a day already marked `leave` — a deliberate guard, so
 * that nothing recomputes a man's approved leave into an absence behind
 * his back — but it means clearing only the `leave` link leaves the word
 * «إجازة» sitting on a day nobody is on leave for. The day would still
 * read as leave on the board and in every report built on status, which
 * is how a cancelled leave went on looking like a taken one.
 *
 * @returns the number of days actually freed (a payroll-locked day is not)
 */
async function freeDays(leave, fromKey, toKey) {
  if (!fromKey || !toKey || fromKey > toKey) return 0;
  const user = await User.findById(leave.user).populate('shift');
  let freed = 0;

  for (const key of time.dayRange(fromKey, toKey)) {
    // eslint-disable-next-line no-await-in-loop
    const record = await Attendance.findOne({ user: leave.user, dayKey: key, leave: leave._id });
    if (!record || record.locked) continue;

    const day = user?.shift ? time.shiftForDay(user.shift, key) : null;
    record.leave = undefined;
    record.status = ATTENDANCE_STATUS.WAITING;   // let recalculate decide
    engine.recalculate(record, day);
    // eslint-disable-next-line no-await-in-loop
    await record.save();
    freed += 1;
  }
  return freed;
}

/** Frees the days again so the employee can punch normally. */
async function releaseLeave(leave) {
  await freeDays(leave, leave.fromKey, leave.toKey);

  const today = time.dayKey();
  if (leave.fromKey <= today && leave.toKey >= today) {
    await User.updateOne(
      { _id: leave.user, status: USER_STATUS.ON_LEAVE },
      { $set: { status: USER_STATUS.ACTIVE } }
    );
  }
}

/**
 * Frees a RANGE of a leave's days, leaving the rest of it alone.
 *
 * `releaseLeave` above gives back the whole thing because the leave is
 * being cancelled. This one is for a leave that still stands but has
 * got shorter — a man back early — where only the tail is handed back.
 */
async function releaseRange(leave, fromKey, toKey) {
  return freeDays(leave, fromKey, toKey);
}

/**
 * Marks a RANGE as leave for an existing leave — the other half of the
 * pair, used when a leave is extended. Takes the user document because
 * marking a day needs his shift to know whether it was a working day.
 */
async function markRange(user, leave, fromKey, toKey) {
  if (fromKey > toKey) return;
  await markDays(user, fromKey, toKey, leave._id);
}

module.exports = {
  overlapping,
  createLeave,
  releaseLeave,
  releaseRange,
  markRange,
  markDays,
  syncUserStatus,
};
