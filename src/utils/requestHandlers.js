const User = require('../models/User');
const RentalWorker = require('../models/RentalWorker');
const RentalSheet = require('../models/RentalSheet');
const Extra = require('../models/Extra');
const SafetyItem = require('../models/SafetyItem');
const Custody = require('../models/Custody');
const Document = require('../models/Document');

const env = require('../config/env');
const engine = require('./attendanceEngine');
const leaves = require('./leave');
const safety = require('./safety');
const time = require('./time');
const notify = require('./notify');
const {
  REQUEST_TYPE,
  ATTENDANCE_STATUS,
  ATTENDANCE_SOURCE,
  DEVICE_STATUS,
  NOTIFICATION_TYPE,
  ROLES,
  USER_STATUS,
  MOVEMENT,
  RENTAL_STATUS,
  SHEET_STATUS,
  LEDGER_KIND,
  LEDGER_SOURCE,
  CUSTODY_STATUS,
} = require('../config/constants');

/* ------------------------------------------------------------------
 * What each request type DOES once it is fully approved.
 * Nothing here runs before the last signature.
 * ------------------------------------------------------------------ */

/** The user plus the shift definition for one day. */
async function dayFor(userId, dayKey) {
  const user = await User.findById(userId).populate('shift');
  return { user, day: user?.shift ? time.shiftForDay(user.shift, dayKey) : null };
}

/**
 * manual attendance
 * payload: { users:[id], dayKey, projectId, movement, checkInAt, checkOutAt,
 *            reason, note, photo }
 */
async function manualAttendance(request) {
  const p = request.payload;
  const written = [];

  for (const userId of p.users) {
    // eslint-disable-next-line no-await-in-loop
    const { user, day } = await dayFor(userId, p.dayKey);
    if (!user) continue;

    // eslint-disable-next-line no-await-in-loop
    const record = await engine.ensureRecord({
      user,
      dayKey: p.dayKey,
      day,
      shift: user.shift,
      project: { _id: p.projectId },
    });

    const stamp = {
      source: ATTENDANCE_SOURCE.MANUAL,
      by: request.requester,
      photo: p.photo,
      note: p.note,
    };
    record.project = p.projectId;
    if (p.movement !== MOVEMENT.OUT) record.checkIn = { ...stamp, at: new Date(p.checkInAt) };
    if (p.movement !== MOVEMENT.IN) record.checkOut = { ...stamp, at: new Date(p.checkOutAt) };
    record.source = ATTENDANCE_SOURCE.MANUAL;
    record.reason = p.reason;
    record.note = p.note;
    record.request = request._id;

    engine.recalculate(record, day, { reason: p.reason });
    // eslint-disable-next-line no-await-in-loop
    await record.save();
    written.push({ user: userId, status: record.status });

    notify.push(userId, {
      type: NOTIFICATION_TYPE.ATTENDANCE,
      title: 'تم تسجيل حضورك يدويًا',
      body: `${p.dayKey} — ${record.status}`,
      entity: 'Attendance',
      entityId: record._id,
    });
  }

  return { written: written.length, records: written };
}

/**
 * punch correction
 * payload: { userId, dayKey, correctionType, checkInAt, checkOutAt,
 *            projectId, reason, note, markAbsent }
 */
async function correction(request) {
  const p = request.payload;
  const { user, day } = await dayFor(p.userId, p.dayKey);
  if (!user) return { applied: false, reason: 'user missing' };

  const record = await engine.ensureRecord({ user, dayKey: p.dayKey, day, shift: user.shift });
  if (record.locked) return { applied: false, reason: 'day is locked by an approved payroll' };

  const before = {
    checkIn: record.checkIn?.at || null,
    checkOut: record.checkOut?.at || null,
    status: record.status,
  };

  const stamp = { source: ATTENDANCE_SOURCE.CORRECTION, by: request.requester };
  if (p.markAbsent) {
    record.checkIn = undefined;
    record.checkOut = undefined;
    record.status = ATTENDANCE_STATUS.ABSENT;
  } else {
    if (p.checkInAt) record.checkIn = { ...stamp, at: new Date(p.checkInAt) };
    if (p.checkOutAt) record.checkOut = { ...stamp, at: new Date(p.checkOutAt) };
    engine.recalculate(record, day, { reason: p.reason });
  }
  if (p.projectId) record.project = p.projectId;
  record.source = ATTENDANCE_SOURCE.CORRECTION;
  record.reason = p.reason;
  record.request = request._id;

  record.corrections.push({
    by: request.requester,
    reason: p.reason,
    note: p.note,
    request: request._id,
    before,
    after: {
      checkIn: record.checkIn?.at || null,
      checkOut: record.checkOut?.at || null,
      status: record.status,
    },
  });
  await record.save();

  notify.push(p.userId, {
    type: NOTIFICATION_TYPE.ATTENDANCE,
    title: 'تم تصحيح بصمتك',
    body: `${p.dayKey} — ${record.status}`,
    entity: 'Attendance',
    entityId: record._id,
  });

  return { applied: true, attendance: record._id, status: record.status };
}

/**
 * leave
 * Creates the Leave and blocks its days — from here on the punch gate refuses
 * every attempt inside the range.
 */
async function leave(request) {
  const p = request.payload;
  const user = await User.findById(p.userId).populate('shift');
  if (!user) return { applied: false, reason: 'user missing' };

  /*
   * Days can be taken between asking and signing. A request raised on
   * the phone a fortnight ago, approved today, may now land on top of
   * leave somebody else already recorded — and a second row over the
   * same days charges his balance twice.
   *
   * Refused rather than merged: which of the two is right is a question
   * for whoever is holding the paperwork, not for this.
   */
  const clash = await leaves.overlapping(user._id, p.fromKey, p.toKey);
  if (clash) {
    return {
      applied: false,
      reason: `overlaps leave ${clash.code} (${clash.fromKey} → ${clash.toKey})`,
      conflict: clash.code,
    };
  }

  const created = await leaves.createLeave(user, {
    ...p,
    request: request._id,
    approvedBy: request.steps.filter((s) => s.actedBy).map((s) => s.actedBy),
  });

  return { applied: true, leave: created._id, code: created.code, days: created.days };
}

/** new device — payload: { userId, deviceId, model } */
async function device(request) {
  const p = request.payload;
  const user = await User.findById(p.userId);
  if (!user) return { applied: false };

  user.device = {
    deviceId: p.deviceId,
    model: p.model,
    pushToken: user.device?.pushToken,
    status: DEVICE_STATUS.BOUND,
    boundAt: new Date(),
  };
  await user.save();

  notify.push(p.userId, {
    type: NOTIFICATION_TYPE.REQUEST_APPROVED,
    title: 'تم تفعيل جهازك الجديد',
    body: p.model,
  });

  return { applied: true, device: user.device };
}

/** free-form request — no state change, HR is told. */
async function other(request) {
  const hr = await User.find({ role: ROLES.HR, status: USER_STATUS.ACTIVE }).select('_id').lean();
  await notify.pushMany(
    hr.map((h) => h._id),
    {
      type: NOTIFICATION_TYPE.REQUEST_APPROVED,
      title: `طلب معتمد — ${request.code}`,
      body: request.summary,
      entity: 'Request',
      entityId: request._id,
      entityCode: request.code,
    }
  );
  return { notified: hr.length };
}

/* ---------------- field operations (phase 6) ---------------- */

/**
 * appoint a rental worker
 * payload: { workerId, startKey }
 * The worker row already exists at `pending`; this is what puts him to work.
 */
async function appointWorker(request) {
  const p = request.payload;
  const worker = await RentalWorker.findById(p.workerId);
  if (!worker) return { applied: false, reason: 'worker missing' };

  worker.status = RENTAL_STATUS.ACTIVE;
  worker.startKey = p.startKey || time.dayKey();
  worker.stopKey = undefined;
  worker.stopReason = undefined;
  worker.appointRequest = request._id;
  await worker.save();

  return { applied: true, worker: worker.code, startKey: worker.startKey };
}

/**
 * stop a rental worker
 * payload: { workerId, stopKey, reason }
 * His statement is left untouched — what he is still owed stays owed.
 */
async function stopWorker(request) {
  const p = request.payload;
  const worker = await RentalWorker.findById(p.workerId);
  if (!worker) return { applied: false, reason: 'worker missing' };

  worker.status = RENTAL_STATUS.STOPPED;
  worker.stopKey = p.stopKey || time.dayKey();
  worker.stopReason = p.reason;
  worker.stopRequest = request._id;
  await worker.save();

  return {
    applied: true,
    worker: worker.code,
    stopKey: worker.stopKey,
    balanceStillOwed: worker.balance,
  };
}

/**
 * rental attendance sheet
 * payload: { sheetId }
 * Locks the sheet and posts every row to that worker's statement. This is the
 * only way a rental worker's days turn into money.
 */
async function rentalSheet(request) {
  const sheet = await RentalSheet.findById(request.payload.sheetId);
  if (!sheet) return { applied: false, reason: 'sheet missing' };
  if (sheet.locked) return { applied: false, reason: 'sheet already locked' };

  sheet.status = SHEET_STATUS.APPROVED;
  sheet.locked = true;
  await sheet.save();

  let posted = 0;
  for (const row of sheet.rows) {
    if (!row.days.length) continue;
    // eslint-disable-next-line no-await-in-loop
    await RentalWorker.updateOne(
      { _id: row.worker },
      {
        $push: {
          ledger: {
            date: sheet.toKey,
            description: `حضور ${sheet.fromKey} — ${sheet.toKey} (${row.days.length} يوم)`,
            amount: row.days.length * row.dailyRate,
            kind: LEDGER_KIND.CREDIT,
            source: LEDGER_SOURCE.SHEET,
            by: request.requester,
            sheet: sheet._id,
          },
        },
      }
    );
    posted += 1;
  }

  return { applied: true, sheet: sheet.code, workersPosted: posted, total: sheet.totals.amount };
}

/**
 * extras sheet
 * payload: { extraId }
 * Approval is what makes the rows payable; paying them is a separate step
 * (PATCH /extras/:id/rows/:rowId/pay) so money is never moved by a signature.
 */
async function extraSheet(request) {
  const extra = await Extra.findById(request.payload.extraId);
  if (!extra) return { applied: false, reason: 'sheet missing' };

  extra.status = SHEET_STATUS.APPROVED;
  extra.locked = true;
  await extra.save();

  await notify.pushMany(
    extra.rows.map((r) => r.user).filter(Boolean),
    {
      type: NOTIFICATION_TYPE.REQUEST_APPROVED,
      title: 'تم اعتماد الإضافي',
      body: `${extra.dayKey} — ${extra.code}`,
      entity: 'Extra',
      entityId: extra._id,
      entityCode: extra.code,
    }
  );

  return { applied: true, extra: extra.code, rows: extra.rows.length, total: extra.total };
}

/**
 * safety order
 * payload: { rows: [{ userId|workerId, name, itemId, variant, quantity }], projectId }
 * The last signature is what moves the stock — nothing before it touches a
 * shelf. A line with nothing left on the shelf is reported, not silently lost.
 */
async function safetyOrder(request) {
  const p = request.payload;
  const at = time.dayKey();
  const results = [];

  for (const row of p.rows) {
    // eslint-disable-next-line no-await-in-loop
    const item = await SafetyItem.findById(row.itemId);
    if (!item) {
      results.push({ issued: false, reason: 'item missing' });
      continue;
    }
    const who = row.userId
      ? { user: row.userId, name: row.name }
      : { worker: row.workerId, name: row.name };

    // eslint-disable-next-line no-await-in-loop
    const out = await safety.issue({
      item,
      who,
      variant: row.variant || null,
      quantity: row.quantity || 1,
      at,
      project: p.projectId,
      request: request._id,
      by: request.requester,
    });
    results.push({ ...out, to: row.name });

    if (out.issued && row.userId) {
      notify.push(row.userId, {
        type: NOTIFICATION_TYPE.SAFETY,
        title: 'تم صرف مهمات سلامة لك',
        body: `${row.variant ? `${item.name} (${row.variant})` : item.name} — ${at}`,
        entity: 'Request',
        entityId: request._id,
        entityCode: request.code,
      });
    }
  }

  const issued = results.filter((r) => r.issued).length;
  return {
    applied: issued > 0,
    issued,
    failed: results.length - issued,
    lowStock: results.filter((r) => r.low).map((r) => r.item),
    rows: results,
  };
}

/* ---------------- HR records (phase 7) ---------------- */

/**
 * clearance (end of service)
 * payload: { userId, reason, lastDayKey }
 *
 * The last signature is what actually ends the employment: the account is
 * suspended, so he can no longer sign in or punch, and his end date is set.
 * Anything still in his name is returned to the store and named in the result
 * — a clearance that was forced through does not quietly lose a laptop.
 */
async function clearance(request) {
  const p = request.payload;
  const user = await User.findById(p.userId);
  if (!user) return { applied: false, reason: 'user missing' };

  const stillOut = await Custody.find({ holder: user._id, status: CUSTODY_STATUS.WITH });
  const lastDay = p.lastDayKey || time.dayKey();

  for (const item of stillOut) {
    item.log.push({
      from: user._id,
      fromName: user.name,
      toName: 'المستودع',
      dayKey: lastDay,
      reason: `إخلاء طرف ${request.code}`,
      by: request.requester,
    });
    item.holder = undefined;
    item.holderName = 'المستودع';
    item.status = CUSTODY_STATUS.RETURNED;
    item.returnedKey = lastDay;
    item.assignedKey = undefined;
    // eslint-disable-next-line no-await-in-loop
    await item.save();
  }

  user.status = USER_STATUS.SUSPENDED;
  user.endDate = time.dayDate(lastDay);
  await user.save();

  await Document.updateMany({ user: user._id, active: true }, { $set: { active: false } });

  return {
    applied: true,
    user: user.code,
    endDate: lastDay,
    custodyReturned: stillOut.map((c) => `${c.code} ${c.item}`),
  };
}

/* ---------------- the three the rules screen was drawing ---------------- */

/**
 * payroll — المسيرات والرواتب
 * payload: { payrollId }
 *
 * The signatures are the authority to pay; the run is what gets paid.
 * This only flips the run to approved and locks it — it does NOT settle
 * the rows, because settling is `POST /payroll/:id/approve` and doing it
 * in two places is how a month gets paid twice. A chain that ends here
 * leaves the run approved and the money still to be released by finance
 * on the payroll screen, which is the order the office already works in.
 */
async function payrollApproval(request) {
  const Payroll = require('../models/Payroll');
  const p = request.payload || {};
  if (!p.payrollId) return { applied: false, reason: 'no payroll named' };

  const payroll = await Payroll.findById(p.payrollId);
  if (!payroll) return { applied: false, reason: 'payroll missing' };
  if (payroll.locked) return { applied: false, reason: 'already locked' };

  payroll.signedOff = { at: new Date(), request: request._id };
  await payroll.save();

  return {
    applied: true,
    payroll: payroll.code,
    note: 'signed off — release it on the payroll screen',
  };
}

/**
 * password — استعادة كلمة المرور
 * payload: { userId }
 *
 * Resets to the company default and forces a change at the next sign-in.
 * The new password is NOT carried on the request: a request is read by
 * everybody in the chain and lives in the log afterwards, so a password
 * written on it would be readable by all of them for ever.
 */
async function passwordReset(request) {
  const p = request.payload || {};
  const user = await User.findById(p.userId).select('+password');
  if (!user) return { applied: false, reason: 'user missing' };

  user.password = env.defaultPassword;
  user.mustChangePassword = true;
  await user.save();

  notify.push(user._id, {
    type: NOTIFICATION_TYPE.REQUEST_APPROVED,
    title: 'تم إعادة تعيين كلمة المرور',
    body: 'سجّل الدخول بكلمة المرور الافتراضية ثم اختر كلمة مرور جديدة.',
  });

  return { applied: true, user: user.code, mustChangePassword: true };
}

/**
 * stop_employee — إيقاف موظف شركة
 * payload: { userId, reason, returnDate? }
 *
 * Stands a company employee down. Suspended means he cannot sign in and
 * cannot punch, so the attendance board stops expecting him instead of
 * marking him absent every morning.
 *
 * `returnDate` makes it a stop with an end in sight; without one it is
 * open-ended. Either way a line goes in his file, because a man finding
 * out he is stopped should not be the first record of it.
 */
async function stopEmployee(request) {
  const p = request.payload || {};
  const user = await User.findById(p.userId);
  if (!user) return { applied: false, reason: 'user missing' };
  if (user.status === USER_STATUS.SUSPENDED) {
    return { applied: false, reason: 'already stopped' };
  }

  const before = user.status;
  user.status = USER_STATUS.SUSPENDED;
  if (p.returnDate) user.returnDate = new Date(p.returnDate);
  user.notes.unshift({
    text: `إيقاف${p.returnDate ? ` حتى ${String(p.returnDate).slice(0, 10)}` : ''}`
      + `${p.reason ? ` — ${p.reason}` : ''} (${request.code})`,
    /* the chain signed it, not a person at a keyboard — and the request
       code above is what leads back to who actually put their name to it */
    byName: 'سلسلة الاعتماد',
  });
  await user.save();

  notify.push(user._id, {
    type: NOTIFICATION_TYPE.REQUEST_APPROVED,
    title: 'تم إيقافك عن العمل',
    body: p.reason || 'راجع الموارد البشرية',
    entity: 'Request',
    entityId: request._id,
    entityCode: request.code,
  });

  return {
    applied: true,
    user: user.code,
    from: before,
    to: USER_STATUS.SUSPENDED,
    returnDate: p.returnDate || null,
  };
}

const handlers = {
  [REQUEST_TYPE.MANUAL_ATTENDANCE]: manualAttendance,
  [REQUEST_TYPE.CORRECTION]: correction,
  [REQUEST_TYPE.LEAVE]: leave,
  [REQUEST_TYPE.DEVICE]: device,
  [REQUEST_TYPE.OTHER]: other,
  [REQUEST_TYPE.APPOINT_WORKER]: appointWorker,
  [REQUEST_TYPE.STOP_WORKER]: stopWorker,
  [REQUEST_TYPE.RENTAL_ATTENDANCE]: rentalSheet,
  [REQUEST_TYPE.EXTRA]: extraSheet,
  [REQUEST_TYPE.SAFETY]: safetyOrder,
  [REQUEST_TYPE.CLEARANCE]: clearance,
  [REQUEST_TYPE.PAYROLL]: payrollApproval,
  [REQUEST_TYPE.PASSWORD_RESET]: passwordReset,
  [REQUEST_TYPE.STOP_EMPLOYEE]: stopEmployee,
};

/**
 * Runs the side effect of a fully approved request. A type with no handler yet
 * records the approval and changes nothing.
 */
async function run(request) {
  const handler = handlers[request.type];
  if (!handler) return { applied: false, reason: 'no handler for this type yet' };
  try {
    return await handler(request);
  } catch (err) {
    console.error(`[request:${request.type}] handler failed:`, err);
    return { applied: false, error: err.message };
  }
}

module.exports = { run };
