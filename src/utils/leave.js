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

/** Frees the days again so the employee can punch normally. */
async function releaseLeave(leave) {
  const user = await User.findById(leave.user).populate('shift');

  for (const key of time.dayRange(leave.fromKey, leave.toKey)) {
    // eslint-disable-next-line no-await-in-loop
    const record = await Attendance.findOne({ user: leave.user, dayKey: key, leave: leave._id });
    if (!record || record.locked) continue;
    record.leave = undefined;
    engine.recalculate(record, user?.shift ? time.shiftForDay(user.shift, key) : null);
    // eslint-disable-next-line no-await-in-loop
    await record.save();
  }

  const today = time.dayKey();
  if (leave.fromKey <= today && leave.toKey >= today) {
    await User.updateOne(
      { _id: leave.user, status: USER_STATUS.ON_LEAVE },
      { $set: { status: USER_STATUS.ACTIVE } }
    );
  }
}

module.exports = { createLeave, releaseLeave };
