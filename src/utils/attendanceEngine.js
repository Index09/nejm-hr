const Attendance = require('../models/Attendance');
const storage = require('./storage');
const Leave = require('../models/Leave');
const {
  ATTENDANCE_STATUS,
  ATTENDANCE_SOURCE,
  PUNCH_BLOCK,
  USER_STATUS,
  DEVICE_STATUS,
  NON_LATE_REASONS,
  MOVEMENT,
} = require('../config/constants');
const strings = require('../config/strings');
const time = require('./time');
const { checkRange, nearestProject } = require('./geo');

/* ------------------------------------------------------------------
 * Everything that decides whether a punch is allowed, and what a day's
 * attendance record looks like afterwards. Controllers only orchestrate.
 * ------------------------------------------------------------------ */

const gate = (key, passed, label, detail = null) => ({ key, passed, label, ...(detail || {}) });

/** The approved leave covering a work day, or null. */
async function leaveOnDay(userId, key) {
  return Leave.findOne({
    user: userId,
    status: 'active',
    fromKey: { $lte: key },
    toKey: { $gte: key },
  }).lean();
}

/**
 * Runs every gate the mobile punch screen shows, in order.
 *
 * @param {object}  ctx
 * @param {object}  ctx.user      full user doc (shift + projects populated)
 * @param {object}  ctx.settings  Setting document
 * @param {Date}    ctx.at        instant of the punch
 * @param {object?} ctx.point     { lat, lng, accuracy }
 * @param {string}  ctx.movement  'in' | 'out'
 * @param {string?} ctx.deviceId
 *
 * @returns {{ allowed, blockedBy, checks[], dayKey, day, project, distance, record }}
 */
async function evaluatePunch({
  user, settings, at = new Date(), point, movement = MOVEMENT.IN, deviceId, lang = 'ar',
}) {
  const checks = [];
  const shift = user.shift;
  /** A gate label in the caller's language. */
  const L = (key) => strings.t(lang, 'checkLabel', key, key);

  /* 1. the account itself */
  const active = user.status === USER_STATUS.ACTIVE;
  checks.push(gate('active', active, L('active'), { code: active ? null : PUNCH_BLOCK.INACTIVE }));

  /* 2. a shift must be assigned before anything can be judged */
  const hasShift = Boolean(shift && Array.isArray(shift.days));
  checks.push(gate('shift', hasShift, L('shift'), { code: hasShift ? null : PUNCH_BLOCK.NO_SHIFT }));

  const workKey = hasShift ? time.resolveWorkDay(shift, at) : time.dayKey(at);
  const day = hasShift ? time.shiftForDay(shift, workKey) : null;

  /* 3. not on an approved leave */
  const leave = await leaveOnDay(user._id, workKey);
  checks.push(
    gate('leave', !leave, L('leave'), {
      code: leave ? PUNCH_BLOCK.ON_LEAVE : null,
      leave: leave ? { id: leave._id, code: leave.code, type: leave.type, to: leave.toKey } : null,
    })
  );

  /* 4. today is a working day on that shift */
  checks.push(
    gate('workingDay', Boolean(day), day ? `${L('workingDay')} ${day.start} – ${day.end}` : L('restDay'), {
      code: day ? null : PUNCH_BLOCK.OFF_DAY,
      shiftStart: day?.start || null,
      shiftEnd: day?.end || null,
    })
  );

  /*
   * The free-punch exception, read once and applied to the two gates it
   * covers. It waives what it waives and nothing else: an inactive account,
   * a man on leave, a rest day, a double punch and an unbound phone all
   * still refuse him. A `waived` gate reports as passed with its reason
   * attached, so the punch screen can say WHY it let him through rather
   * than showing a tick nobody can account for.
   */
  const free = user.freePunch || null;

  /* 5. inside the punch window — unless the clock does not apply to him */
  const inWindow = day ? at >= day.windowOpensAt && at <= day.windowClosesAt : false;
  const windowWaived = Boolean(day && !inWindow && free?.anytime);
  checks.push(
    gate('window', inWindow || windowWaived, L('window'), {
      code: inWindow || windowWaived ? null : PUNCH_BLOCK.OUT_OF_WINDOW,
      opensAt: day?.windowOpensAt || null,
      closesAt: day?.windowClosesAt || null,
      ...(windowWaived ? { waived: 'freePunch' } : {}),
    })
  );

  /* 6. inside the range of one of the employee's own sites */
  const assigned = (user.projects || []).filter((p) => p?.location);
  const nearest = point ? nearestProject(point, assigned) : null;
  const allowedHere = nearest ? projectAllows(nearest.project, user._id) : true;
  const inRange = Boolean(nearest?.inside && allowedHere);
  /*
   * `anywhere` waives the site check outright, including the missing-GPS
   * refusal. Demanding a fix from a man the company has just agreed has no
   * fixed place of work would hand the exception back with one hand while
   * granting it with the other. Whatever the phone does send is still
   * written onto the row below, so the trail is richer than an ordinary
   * punch, not thinner.
   */
  const rangeWaived = Boolean(!inRange && free?.anywhere);

  checks.push(
    gate('range', inRange || rangeWaived, L('range'), {
      ...(rangeWaived ? { waived: 'freePunch' } : {}),
      code: rangeWaived
        ? null
        : !point
        ? PUNCH_BLOCK.NO_LOCATION
        : !assigned.length
        ? PUNCH_BLOCK.NO_PROJECT
        : !allowedHere
        ? PUNCH_BLOCK.PROJECT_LOCKED
        : inRange
        ? null
        : PUNCH_BLOCK.OUT_OF_RANGE,
      project: nearest ? { id: nearest.project._id, name: nearest.project.name } : null,
      distance: nearest?.distance ?? null,
      radius: nearest?.radius ?? null,
    })
  );

  /* 7. not a duplicate / the right half of the day */
  const record = await Attendance.findOne({ user: user._id, dayKey: workKey });
  let sequenceOk = true;
  let sequenceCode = null;

  if (movement === MOVEMENT.IN) {
    sequenceOk = !record?.checkIn?.at;
    if (!sequenceOk) sequenceCode = PUNCH_BLOCK.DUPLICATE;
  } else {
    if (!record?.checkIn?.at) {
      sequenceOk = false;
      sequenceCode = PUNCH_BLOCK.NOT_CHECKED_IN;
    } else if (record?.checkOut?.at) {
      sequenceOk = false;
      sequenceCode = PUNCH_BLOCK.ALREADY_CHECKED_OUT;
    }
  }
  checks.push(
    gate('sequence', sequenceOk, L(movement === MOVEMENT.IN ? 'sequenceIn' : 'sequenceOut'), {
      code: sequenceCode,
    })
  );


  /*
   * 7b. long enough on site to be a day's work.
   *
   * A phone in a pocket can check in and out in the same breath, and a man
   * who walks to the gate to see whether the app works does the same on
   * purpose. Either way the row says he worked two minutes, and after the
   * fact it is indistinguishable from a real short shift — so it is caught
   * at the door rather than corrected later.
   *
   * The earliest he may leave is carried on the gate AND spelled into the
   * message, because "not yet" without a time is a thing to keep retrying.
   */
  let tooSoonAt = null;
  let longEnough = true;
  const minMinutes = Number(settings?.attendance?.minMinutesBeforeCheckOut ?? 60);

  if (movement === MOVEMENT.OUT && sequenceOk && minMinutes > 0 && record?.checkIn?.at) {
    tooSoonAt = new Date(new Date(record.checkIn.at).getTime() + minMinutes * 60000);
    longEnough = at >= tooSoonAt;
  }
  checks.push(
    gate('minimumStay', longEnough, L('minimumStay'), {
      code: longEnough ? null : PUNCH_BLOCK.TOO_SOON,
      checkInAt: record?.checkIn?.at || null,
      allowedAt: longEnough ? null : tooSoonAt,
      allowedAtLabel: longEnough ? null : time.minutesToHHmm(time.minutesOfDay(tooSoonAt)),
      minMinutes,
      remainingMinutes: longEnough
        ? 0
        : Math.max(1, Math.ceil((tooSoonAt - at) / 60000)),
    })
  );

  /* 8. the phone this account is bound to */
  let deviceOk = true;
  if (settings?.attendance?.bindAccountToDevice && user.device?.deviceId && deviceId) {
    deviceOk = user.device.deviceId === deviceId && user.device.status === DEVICE_STATUS.BOUND;
  }
  checks.push(gate('device', deviceOk, L('device'), { code: deviceOk ? null : 'DEVICE_NOT_BOUND' }));

  const failed = checks.find((c) => !c.passed);

  return {
    allowed: !failed,
    blockedBy: failed
      ? {
        check: failed.key,
        code: failed.code,
        // the check's label describes it PASSING — a refusal needs its own words
        /*
         * The too-soon message carries the time he may actually leave.
         * "Not yet" on its own is a thing to keep retrying; a time is a
         * thing to wait for, and it is the one part of this message that
         * cannot be written in the strings file up front.
         */
        message: (() => {
          const base = strings.t(lang, 'punchBlock', failed.code)
            || (lang === 'en' ? 'You cannot punch right now' : 'لا يمكن تسجيل البصمة الآن');
          return failed.code === PUNCH_BLOCK.TOO_SOON && failed.allowedAtLabel
            ? `${base} ${failed.allowedAtLabel}`
            : base;
        })(),
        ...(failed.code === PUNCH_BLOCK.TOO_SOON
          ? {
            allowedAt: failed.allowedAt,
            allowedAtLabel: failed.allowedAtLabel,
            remainingMinutes: failed.remainingMinutes,
            minMinutes: failed.minMinutes,
          }
          : {}),
      }
      : null,
    checks,
    /* What the gate waived, so the caller can stamp the row rather than
       work it out again from the user doc that may change tomorrow. */
    freePunch: windowWaived || rangeWaived
      ? { anywhere: rangeWaived, anytime: windowWaived }
      : null,
    dayKey: workKey,
    day,
    shift,
    project: nearest?.project || null,
    distance: nearest?.distance ?? null,
    record,
    leave,
  };
}

function projectAllows(project, userId) {
  if (!project?.locked) return true;
  return (project.allowedUsers || []).some((u) => String(u) === String(userId));
}

/**
 * Recomputes status, late, early and worked minutes from the punches.
 * Called after every write that touches a day: punch, manual entry, correction.
 */
function recalculate(record, day, { reason } = {}) {
  const hasIn = Boolean(record.checkIn?.at);
  const hasOut = Boolean(record.checkOut?.at);
  const exempt = NON_LATE_REASONS.includes(reason || record.reason);

  if (!day) {
    record.status = ATTENDANCE_STATUS.OFF;
    record.lateMinutes = 0;
    record.earlyMinutes = 0;
    record.workedMinutes = 0;
    return record;
  }

  record.lateMinutes = hasIn && !exempt ? time.lateMinutes(day, record.checkIn.at) : 0;
  record.earlyMinutes = hasOut ? time.earlyMinutes(day, record.checkOut.at) : 0;
  record.workedMinutes = hasIn && hasOut ? time.workedMinutes(record.checkIn.at, record.checkOut.at) : 0;

  if (record.status === ATTENDANCE_STATUS.LEAVE) return record;

  if (!hasIn) {
    /* grace has run out, not the punch window: see graceEndsAt below. He
       flips back to late the moment he does punch, so this is self-healing
       rather than a verdict. */
    const graceEnds = new Date(day.startAt.getTime() + Number(day.graceMinutes || 0) * 60000);
    record.status = new Date() > graceEnds ? ATTENDANCE_STATUS.ABSENT : ATTENDANCE_STATUS.WAITING;
  } else if (record.lateMinutes > 0) {
    record.status = ATTENDANCE_STATUS.LATE;
  } else if (hasOut && record.earlyMinutes > 0) {
    record.status = ATTENDANCE_STATUS.EARLY_OUT;
  } else {
    record.status = ATTENDANCE_STATUS.PRESENT;
  }

  return record;
}


/**
 * The moment a man stops being "not in yet" and starts being absent.
 *
 * Shift start plus his grace. Not the punch window close, which is the
 * shift END plus three hours: on an 07:00–15:00 shift that left somebody
 * who never turned up reading لم تبدأ فترتهم until 18:00, which is not a
 * useful thing for a board to say at ten in the morning.
 *
 * Takes the row's OWN `shiftSnapshot` rather than the shift as it stands
 * today. The snapshot is frozen when the row is made, so a shift whose
 * hours are edited next month does not re-date absences already recorded
 * against the old hours.
 */
function graceEndsAt(dayKey, snapshot) {
  if (!snapshot?.start) return null;
  const startMin = time.hhmmToMinutes(snapshot.start);
  if (startMin === null) return null;
  return time.instantFrom(dayKey, startMin + Number(snapshot.graceMinutes || 0));
}

/**
 * Has this row's grace run out with nobody in?
 *
 * Read at the moment it is ASKED, not written down when the row was made.
 * Nothing sweeps the database as the day wears on — `recalculate` runs on
 * a punch or a correction and on nothing else — so a man who simply never
 * arrives triggers no code at all. Decided on read, he is right the
 * instant anybody looks; decided on write, he would need a job that does
 * not exist.
 */
function missedStart(row, at = new Date()) {
  if (!row || row.checkIn?.at) return false;
  if (row.status !== ATTENDANCE_STATUS.WAITING) return false;
  const deadline = graceEndsAt(row.dayKey, row.shiftSnapshot);
  return Boolean(deadline) && at > deadline;
}

/** Builds (or finds) the day record, with a frozen copy of the shift. */
async function ensureRecord({ user, dayKey, day, shift, project }) {
  let record = await Attendance.findOne({ user: user._id, dayKey });
  if (record) return record;

  record = new Attendance({
    user: user._id,
    project: project?._id || user.projects?.[0]?._id || null,
    shift: shift?._id || null,
    dayKey,
    date: time.dayDate(dayKey),
    shiftSnapshot: day
      ? {
          name: shift?.name,
          start: day.start,
          end: day.end,
          graceMinutes: day.graceMinutes,
          crossesMidnight: day.crossesMidnight,
          durationMinutes: day.durationMinutes,
        }
      : { name: shift?.name },
    status: day ? ATTENDANCE_STATUS.WAITING : ATTENDANCE_STATUS.OFF,
    source: ATTENDANCE_SOURCE.APP,
  });
  return record;
}


/**
 * An attendance row on its way out to a client.
 *
 * Two jobs. It refreshes the photo URLs — the stored ones go stale, see
 * storage.photoUrl — and it lifts them to the top of the row as
 * `checkInPhoto` and `checkOutPhoto`.
 *
 * The lift is not decoration. The photo was already in the response all
 * along, buried at `checkIn.photo.url`: three levels down, and null on
 * most rows because most punches carry no selfie. A dashboard reading
 * that could not tell a man who sent a photo from a man who did not, so
 * it showed nothing for either. `hasPhoto` answers that outright.
 *
 * Takes a lean object or a document, and never mutates what it is given.
 */
function present(row) {
  if (!row) return row;
  const r = row.toObject ? row.toObject() : row;

  const inPhoto = storage.presentPhoto(r.checkIn?.photo);
  const outPhoto = storage.presentPhoto(r.checkOut?.photo);

  return {
    ...r,
    checkIn: r.checkIn ? { ...r.checkIn, photo: inPhoto } : r.checkIn,
    checkOut: r.checkOut ? { ...r.checkOut, photo: outPhoto } : r.checkOut,
    checkInPhoto: inPhoto?.url || null,
    checkOutPhoto: outPhoto?.url || null,
    hasPhoto: Boolean(inPhoto || outPhoto),
  };
}

/** The same, for a list. */
const presentMany = (rows) => (Array.isArray(rows) ? rows.map(present) : rows);

module.exports = { evaluatePunch, recalculate, ensureRecord, present, presentMany, graceEndsAt, missedStart };
