const User = require('../models/User');
const Attendance = require('../models/Attendance');

/*
 * How long a repeated, identical punch is treated as a retry of the first
 * rather than a new one. Long enough to cover a failed response and a man
 * tapping again; far short of any real second punch.
 */
const RETRY_WINDOW_MS = 2 * 60 * 1000;
const Request = require('../models/Request');
const Leave = require('../models/Leave');
const Notification = require('../models/Notification');
const Message = require('../models/Message');
const Custody = require('../models/Custody');
const Document = require('../models/Document');
const Setting = require('../models/Setting');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const engine = require('../utils/attendanceEngine');
const time = require('../utils/time');
const payrollRules = require('../utils/payroll');
const geo = require('../utils/geo');
const storage = require('../utils/storage');
const notify = require('../utils/notify');
const thread = require('../utils/thread');
const audit = require('../utils/audit');
const {
  ATTENDANCE_STATUS,
  ATTENDANCE_SOURCE,
  MOVEMENT,
  REQUEST_STATUS,
  LEAVE_TYPE,
  USER_STATUS,
  WEEK_DAYS,
  NOTIFICATION_TYPE,
  PUNCH_BLOCK,
} = require('../config/constants');

/* ------------------------------------------------------------------
 * Mobile self-service. `req.account` is the full user document, loaded by
 * the loadUser middleware with shift + projects populated.
 * ------------------------------------------------------------------ */

/* ================= HOME ================= */

/**
 * GET /me/home
 * One call that fills the whole mobile home screen.
 */
exports.home = asyncHandler(async (req, res) => {
  const user = req.account;
  const today = user.shift ? time.resolveWorkDay(user.shift, new Date()) : time.dayKey();
  const day = user.shift ? time.shiftForDay(user.shift, today) : null;

  const monthStart = `${today.slice(0, 7)}-01`;

  const [record, monthStats, pendingRequests, unread, activeLeave, inbox] = await Promise.all([
    Attendance.findOne({ user: user._id, dayKey: today }).populate('project', 'name nameEn').lean(),
    Attendance.aggregate([
      { $match: { user: user._id, dayKey: { $gte: monthStart, $lte: today } } },
      {
        $group: {
          _id: null,
          present: {
            $sum: {
              $cond: [
                { $in: ['$status', [ATTENDANCE_STATUS.PRESENT, ATTENDANCE_STATUS.LATE, ATTENDANCE_STATUS.EARLY_OUT]] },
                1,
                0,
              ],
            },
          },
          late: { $sum: { $cond: [{ $eq: ['$status', ATTENDANCE_STATUS.LATE] }, 1, 0] } },
          absent: { $sum: { $cond: [{ $eq: ['$status', ATTENDANCE_STATUS.ABSENT] }, 1, 0] } },
          leave: { $sum: { $cond: [{ $eq: ['$status', ATTENDANCE_STATUS.LEAVE] }, 1, 0] } },
          manual: {
            $sum: {
              $cond: [{ $in: ['$source', [ATTENDANCE_SOURCE.MANUAL, ATTENDANCE_SOURCE.ADMIN]] }, 1, 0],
            },
          },
          workedMinutes: { $sum: '$workedMinutes' },
        },
      },
    ]),
    Request.countDocuments({ requester: user._id, status: REQUEST_STATUS.PENDING }),
    Notification.countDocuments({ user: user._id, readAt: null }),
    Leave.findOne({ user: user._id, status: 'active', toKey: { $gte: today } }).lean(),
    Request.countDocuments(Request.waitingFor({ id: user._id, role: user.role })),
  ]);

  const checkedIn = Boolean(record?.checkIn?.at);
  const checkedOut = Boolean(record?.checkOut?.at);

  return ok(res, {
    today,
    weekDay: time.weekDayName(today),
    user: {
      id: user._id,
      code: user.code,
      name: user.name,
      nameEn: user.nameEn,
      jobTitle: user.jobTitle,
      role: user.role,
      avatar: user.avatar?.url || null,
      status: user.status,
    },
    shift: day
      ? {
          name: user.shift.name,
          start: day.start,
          end: day.end,
          crossesMidnight: day.crossesMidnight,
          graceMinutes: day.graceMinutes,
          windowOpensAt: day.windowOpensAt,
          windowClosesAt: day.windowClosesAt,
        }
      : null,
    punch: {
      state: checkedOut ? 'done' : checkedIn ? 'checked_in' : 'not_yet',
      nextAction: checkedOut ? null : checkedIn ? MOVEMENT.OUT : MOVEMENT.IN,
      checkInAt: record?.checkIn?.at || null,
      checkOutAt: record?.checkOut?.at || null,
      checkInPhoto: storage.photoUrl(record?.checkIn?.photo),
      checkOutPhoto: storage.photoUrl(record?.checkOut?.photo),
      status: record?.status || (day ? ATTENDANCE_STATUS.WAITING : ATTENDANCE_STATUS.OFF),
      project: record?.project?.name || null,
      checkInPhoto: storage.photoUrl(record?.checkIn?.photo),
      checkOutPhoto: storage.photoUrl(record?.checkOut?.photo),
      lateMinutes: record?.lateMinutes || 0,
      workedMinutes: record?.workedMinutes || 0,
    },
    month: monthStats[0] || { present: 0, late: 0, absent: 0, leave: 0, manual: 0, workedMinutes: 0 },
    leave: activeLeave
      ? { code: activeLeave.code, type: activeLeave.type, from: activeLeave.fromKey, to: activeLeave.toKey }
      : null,
    badges: { myPendingRequests: pendingRequests, waitingMySignature: inbox, unreadNotifications: unread },
    projects: (user.projects || []).map((p) => ({ id: p._id, name: p.name, radius: p.radius })),
  });
});

/* ================= PUNCH ================= */

/**
 * GET /me/punch/context?lat=&lng=
 * The five gates the punch screen shows, evaluated live. The client can render
 * each one straight from `checks` — green when `passed`, with `code` telling it
 * exactly what is wrong.
 */
exports.punchContext = asyncHandler(async (req, res) => {
  const user = req.account;
  const settings = await Setting.current();
  const point = geo.readPoint(req.query);
  const movement = req.query.movement === MOVEMENT.OUT ? MOVEMENT.OUT : undefined;

  const openRecord = await Attendance.findOne({
    user: user._id,
    dayKey: user.shift ? time.resolveWorkDay(user.shift, new Date()) : time.dayKey(),
  });
  const intended = movement || (openRecord?.checkIn?.at && !openRecord?.checkOut?.at ? MOVEMENT.OUT : MOVEMENT.IN);

  const result = await engine.evaluatePunch({
    user,
    settings,
    at: new Date(),
    point,
    movement: intended,
    deviceId: req.query.deviceId,
    lang: req.lang,
  });

  return ok(res, {
    movement: intended,
    allowed: result.allowed,
    blockedBy: result.blockedBy,
    checks: result.checks,
    dayKey: result.dayKey,
    shift: result.day
      ? { start: result.day.start, end: result.day.end, graceMinutes: result.day.graceMinutes }
      : null,
    project: result.project
      ? {
          id: result.project._id,
          name: result.project.name,
          radius: result.project.radius,
          location: result.project.location,
        }
      : null,
    distance: result.distance,
    serverTime: new Date(),
  });
});

/** Shared body of check-in / check-out. */
async function doPunch(req, res, movement) {
  const user = req.account;
  const settings = await Setting.current();
  const point = geo.readPoint(req.body);
  const at = new Date();

  const result = await engine.evaluatePunch({
    user,
    settings,
    at,
    point,
    movement,
    deviceId: req.body.deviceId,
    lang: req.lang,
  });

  /*
   * A punch that was written but never reached the phone.
   *
   * The row is saved before the response is built, so anything that throws
   * in between leaves a man checked in whose app was told it failed. He
   * taps again, is refused as a duplicate, and is stuck: recorded,
   * disbelieved and locked out. That is exactly how this was found.
   *
   * So an identical punch repeated within RETRY_WINDOW_MS is answered with
   * the record that already exists, rather than an error. Nothing is
   * written twice — the stored stamp is replayed as it stands. A genuine
   * second punch comes hours later and is still refused.
   */
  let replay = null;
  if (!result.allowed) {
    const retryCode = movement === MOVEMENT.IN
      ? PUNCH_BLOCK.DUPLICATE
      : PUNCH_BLOCK.ALREADY_CHECKED_OUT;
    if (result.blockedBy.code === retryCode) {
      const open = await Attendance.findOne({ user: user._id, dayKey: result.dayKey });
      const stamped = movement === MOVEMENT.IN ? open?.checkIn : open?.checkOut;
      if (stamped?.at && at - new Date(stamped.at) <= RETRY_WINDOW_MS) replay = open;
    }
  }

  if (!result.allowed && !replay) {
    /*
     * 409 for too-soon, 400 for the rest.
     *
     * Every other refusal says the punch was wrong — wrong place, wrong
     * day, wrong account. This one says it was merely early: the request
     * is correct and will succeed unchanged once the clock catches up,
     * which is what a conflict means and what lets a client retry it
     * instead of making the man fix something.
     */
    const tooSoon = result.blockedBy.code === PUNCH_BLOCK.TOO_SOON;
    const detail = tooSoon
      ? [{ field: 'checkOut', message: result.blockedBy.message,
        allowedAt: result.blockedBy.allowedAt,
        allowedAtLabel: result.blockedBy.allowedAtLabel,
        remainingMinutes: result.blockedBy.remainingMinutes,
        minMinutes: result.blockedBy.minMinutes }]
      : result.checks;
    throw tooSoon
      ? ApiError.conflict(result.blockedBy.message, result.blockedBy.code, detail)
      : ApiError.badRequest(result.blockedBy.message, result.blockedBy.code, detail);
  }

  const record = replay
    || result.record
    || (await engine.ensureRecord({
      user,
      dayKey: result.dayKey,
      day: result.day,
      shift: user.shift,
      project: result.project,
    }));

  /* a replay writes nothing, so it needs no new photo either */
  const photo = replay
    ? null
    : await storage.saveImage(req.body.selfie || req.body.photo, 'punches');

  const stored = replay && (movement === MOVEMENT.IN ? replay.checkIn : replay.checkOut);

  const stamp = {
    at,
    location: point,
    distance: result.distance,
    source: ATTENDANCE_SOURCE.APP,
    photo,
    deviceId: req.body.deviceId,
    /* A free-punch man says where he is; everybody else is at a named site. */
    ...(result.freePunch
      ? { free: true, place: String(req.body.place || req.body.placeName || '').trim() || undefined }
      : {}),
  };

  if (!replay) {
    if (movement === MOVEMENT.IN) {
      /* A man excused the geofence can punch with no site in range at all,
         so the day may legitimately belong to no project. Only overwrite
         when the gate actually found one. */
      if (result.project) record.project = result.project._id;
      record.checkIn = stamp;
    } else {
      record.checkOut = stamp;
    }
    record.source = ATTENDANCE_SOURCE.APP;
    engine.recalculate(record, result.day);
    await record.save();
  }

  /* a replay is not a punch; it already has its audit line from the first
     attempt, and logging it again would invent a movement he never made */
  if (!replay) {
    audit.log(req, {
      action: `attendance.${movement}`,
      entity: 'Attendance',
      entityId: record._id,
      entityCode: user.code,
      summary: `${user.name} ${movement === MOVEMENT.IN ? 'checked in' : 'checked out'} at ${
        result.project ? `${result.project.name} (${result.distance} m)` : stamp.place || 'free punch'
      }${result.freePunch ? ' — free punch' : ''}`,
    });
  }

  return ok(
    res,
    {
      attendance: {
        id: record._id,
        dayKey: record.dayKey,
        status: record.status,
        checkInAt: record.checkIn?.at || null,
        checkOutAt: record.checkOut?.at || null,
        checkInPhoto: storage.photoUrl(record.checkIn?.photo),
        checkOutPhoto: storage.photoUrl(record.checkOut?.photo),
        lateMinutes: record.lateMinutes,
        earlyMinutes: record.earlyMinutes,
        workedMinutes: record.workedMinutes,
        workedLabel: time.formatDuration(record.workedMinutes),
      },
      /*
       * What being late costs him, said at the moment he marks himself
       * rather than discovered on the payslip. null when the company is
       * not charging by the minute.
       *
       * He is NOT stopped — he marks himself in and the figure goes with
       * it, which is what was asked for. Blocking a late man from
       * recording his attendance would only lose the record of a day he
       * actually worked.
       */
      latePenalty: payrollRules.latePenalty(record.lateMinutes, settings),
      /*
       * null when the man is excused the geofence and holds no site — the
       * write path above, the audit line and the context endpoint all
       * already treat that as ordinary; this was the one read that did not,
       * and it threw AFTER the row had been saved. He was checked in, told
       * it had failed, and refused as a duplicate when he tried again.
       */
      project: result.project
        ? { id: result.project._id, name: result.project.name }
        : null,
      /* where he says he is, since there is no site name to show him */
      place: (stored || stamp).place || null,
      /* true when this answered a retry rather than making a new punch,
         so the app can tell "done" from "done just now" */
      replayed: Boolean(replay),
      freePunch: result.freePunch || null,
      distance: result.distance,
    },
    movement === MOVEMENT.IN ? 'تم تسجيل الحضور' : 'تم تسجيل الانصراف'
  );
}

/** POST /me/punch/in — body: { lat, lng, accuracy?, photo?, deviceId? } */
exports.punchIn = asyncHandler((req, res) => doPunch(req, res, MOVEMENT.IN));

/** POST /me/punch/out */
exports.punchOut = asyncHandler((req, res) => doPunch(req, res, MOVEMENT.OUT));

/* ================= MY RECORD ================= */

/**
 * GET /me/attendance?month=YYYY-MM&source=&status=
 * "سجلّي" — paginated at 20 days per page, with the month's counters.
 */
exports.attendance = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const month = req.query.month || time.dayKey().slice(0, 7);

  const filter = { user: req.account._id, dayKey: { $gte: `${month}-01`, $lte: `${month}-31` } };
  if (req.query.status) filter.status = { $in: String(req.query.status).split(',') };
  if (req.query.source) filter.source = { $in: String(req.query.source).split(',') };

  const result = await paginateQuery(Attendance, filter, {
    page,
    sort: { dayKey: -1 },
    populate: { path: 'project', select: 'name nameEn' },
    select: '-corrections',
  });

  const stats = await Attendance.aggregate([
    { $match: { user: req.account._id, dayKey: { $gte: `${month}-01`, $lte: `${month}-31` } } },
    { $group: { _id: '$status', n: { $sum: 1 } } },
  ]);
  const count = (k) => stats.find((s) => s._id === k)?.n || 0;

  return paginated(res, result, 'OK', {
    month,
    counters: {
      present: count(ATTENDANCE_STATUS.PRESENT) + count(ATTENDANCE_STATUS.LATE) + count(ATTENDANCE_STATUS.EARLY_OUT),
      late: count(ATTENDANCE_STATUS.LATE),
      absent: count(ATTENDANCE_STATUS.ABSENT),
      leave: count(ATTENDANCE_STATUS.LEAVE),
    },
  });
});

/** GET /me/schedule?week=YYYY-MM-DD — the weekly shift table. */
exports.schedule = asyncHandler(async (req, res) => {
  const user = req.account;
  const anchor = req.query.week || time.dayKey();
  const start = time.addDays(anchor, -time.weekDayIndex(anchor)); // back to Saturday

  const keys = time.dayRange(start, time.addDays(start, 6));
  const records = await Attendance.find({ user: user._id, dayKey: { $in: keys } })
    .populate('project', 'name')
    .lean();
  const byDay = Object.fromEntries(records.map((r) => [r.dayKey, r]));

  const days = keys.map((key) => {
    const day = user.shift ? time.shiftForDay(user.shift, key) : null;
    const record = byDay[key];
    return {
      dayKey: key,
      weekDay: time.weekDayName(key),
      isRestDay: !day,
      shift: day ? { start: day.start, end: day.end, crossesMidnight: day.crossesMidnight } : null,
      status: record?.status || (day ? ATTENDANCE_STATUS.WAITING : ATTENDANCE_STATUS.OFF),
      checkInAt: record?.checkIn?.at || null,
      checkOutAt: record?.checkOut?.at || null,
      project: record?.project?.name || null,
    };
  });

  return ok(res, {
    weekStart: start,
    weekDays: WEEK_DAYS,
    shiftName: user.shift?.name || null,
    days,
  });
});

/** GET /me/projects — "مواقعي المحددة", with live distance when a point is sent. */
exports.projects = asyncHandler(async (req, res) => {
  const point = geo.readPoint(req.query);
  const projects = (req.account.projects || []).map((p) => {
    const range = point ? geo.checkRange(point, p) : null;
    return {
      id: p._id,
      name: p.name,
      nameEn: p.nameEn,
      fullName: p.fullName,
      area: p.area,
      radius: p.radius,
      location: p.location,
      locked: p.locked,
      distance: range?.distance ?? null,
      inside: range?.inside ?? null,
    };
  });
  return ok(res, { projects, count: projects.length });
});

/** GET /me/profile — read-only; edits are made by HR. */
exports.profile = asyncHandler(async (req, res) => {
  const user = req.account;
  const [leaveBalance, totals] = await Promise.all([
    Leave.aggregate([
      { $match: { user: user._id, status: { $ne: 'cancelled' }, type: LEAVE_TYPE.ANNUAL } },
      { $group: { _id: null, days: { $sum: '$days' } } },
    ]),
    Attendance.countDocuments({ user: user._id, status: { $ne: ATTENDANCE_STATUS.OFF } }),
  ]);

  return ok(res, {
    profile: {
      id: user._id,
      code: user.code,
      name: user.name,
      nameEn: user.nameEn,
      accountNumber: user.accountNumber,
      identityNumber: user.identityNumber,
      email: user.email,
      phone: user.phone,
      jobTitle: user.jobTitle,
      department: user.department,
      nationality: user.nationality,
      role: user.role,
      status: user.status,
      hireDate: user.hireDate,
      avatar: user.avatar?.url || null,
      shift: user.shift ? { name: user.shift.name, type: user.shift.type } : null,
      projects: (user.projects || []).map((p) => ({ id: p._id, name: p.name, radius: p.radius })),
      device: user.device,
    },
    stats: { recordedDays: totals, annualLeaveDaysTaken: leaveBalance[0]?.days || 0 },
    note: 'البيانات للاطلاع فقط — أي تعديل يتم من الإدارة',
  });
});

/** POST /me/avatar — the one profile field an employee may change. */
exports.uploadAvatar = asyncHandler(async (req, res) => {
  const up = req.file
    ? await storage.saveUpload(req.file, 'avatars')
    : await storage.saveImage(req.body.selfie || req.body.photo, 'avatars');
  if (!up) throw ApiError.badRequest('No image received', 'NO_FILE');

  const user = await User.findById(req.user.id);
  storage.remove(user.avatar?.key);
  user.avatar = { key: up.key, url: up.url };
  await user.save();

  return ok(res, { avatar: user.avatar }, 'تم تحديث الصورة');
});

/* ================= TEAM (engineer / supervisor) ================= */

/**
 * GET /me/team?scope=mine|all
 * The people an engineer can act on: everyone on their sites by default.
 */
exports.team = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const mySites = (req.account.projects || []).map((p) => p._id);

  /*
   * scope=all     everyone on the company's books
   * scope=site    everyone on my sites (the default)
   * scope=picked  only the men I saved through POST /me/team
   */
  const scope = req.query.scope || 'site';
  const live = { status: { $ne: USER_STATUS.SUSPENDED } };
  const filter =
    scope === 'all'
      ? live
      : scope === 'picked'
        ? { _id: { $in: req.account.team || [] }, ...live }
        : { projects: { $in: mySites }, ...live };

  if (req.query.search) {
    const rx = new RegExp(String(req.query.search).trim(), 'i');
    filter.$or = [{ name: rx }, { nameEn: rx }, { code: rx }, { accountNumber: rx }];
  }

  const result = await paginateQuery(User, filter, {
    page,
    sort: { name: 1 },
    select: 'code name nameEn jobTitle department avatar status projects shift',
    populate: { path: 'shift', select: 'name type' },
  });

  // today's state for the people on this page
  const today = time.dayKey();
  const records = await Attendance.find({
    user: { $in: result.items.map((u) => u._id) },
    dayKey: today,
  })
    .select('user status checkIn.at checkIn.photo checkOut.at checkOut.photo lateMinutes')
    .lean();
  const byUser = Object.fromEntries(records.map((r) => [String(r.user), r]));

  result.items = result.items.map((u) => ({
    ...u,
    today: byUser[String(u._id)]
      ? {
          status: byUser[String(u._id)].status,
          checkInAt: byUser[String(u._id)].checkIn?.at || null,
          checkOutAt: byUser[String(u._id)].checkOut?.at || null,
          lateMinutes: byUser[String(u._id)].lateMinutes,
          checkInPhoto: storage.photoUrl(byUser[String(u._id)].checkIn?.photo),
          checkOutPhoto: storage.photoUrl(byUser[String(u._id)].checkOut?.photo),
        }
      : { status: ATTENDANCE_STATUS.WAITING },
  }));

  return paginated(res, result, 'OK', {
    day: today,
    scope,
    /* what POST /me/team has saved, so the picker opens on the right people */
    picked: (req.account.team || []).map(String),
  });
});

/* ================= INBOX ================= */

/**
 * GET /me/inbox
 * Circulars, warnings, tasks and letters addressed to me. A circular that has
 * expired drops off on its own.
 */
exports.inbox = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const today = time.dayKey();
  const filter = {
    'receipts.user': req.account._id,
    $or: [{ expiryKey: null }, { expiryKey: { $gte: today } }],
  };
  if (req.query.type) filter.type = req.query.type;
  if (req.query.unread === 'true') filter.receipts = { $elemMatch: { user: req.account._id, readAt: null } };

  const result = await paginateQuery(Message, filter, {
    page,
    sort: { createdAt: -1 },
    populate: { path: 'from', select: 'code name jobTitle' },
  });

  // each person only ever sees their own receipt, never the whole grid
  result.items = result.items.map((m) => {
    const mine = m.receipts.find((r) => String(r.user) === String(req.account._id));
    return {
      ...m,
      receipts: undefined,
      read: Boolean(mine?.readAt),
      myReply: mine?.reply || null,
      // a preview only — the whole conversation comes with the message itself
      thread: thread.preview(mine),
    };
  });

  const unread = await Message.countDocuments({
    receipts: { $elemMatch: { user: req.account._id, readAt: null } },
  });
  const awaitingReply = await Message.countDocuments({
    needReply: true,
    receipts: { $elemMatch: { user: req.account._id, repliedAt: null } },
  });

  return paginated(res, result, 'OK', { unread, awaitingReply });
});

/** GET /me/inbox/:id — opening it is what marks it read. */
exports.readInboxMessage = asyncHandler(async (req, res) => {
  const message = await Message.findOne({
    _id: req.params.id,
    'receipts.user': req.account._id,
  }).populate('from', 'code name jobTitle');
  if (!message) throw ApiError.notFound('Message not found', 'MESSAGE_NOT_FOUND');

  const mine = message.receipts.find((r) => String(r.user) === String(req.account._id));
  if (!mine.readAt) {
    mine.readAt = new Date();
    await message.save();
  }

  return ok(res, {
    message: { ...message.toObject(), receipts: undefined },
    myReceipt: { readAt: mine.readAt, reply: mine.reply, repliedAt: mine.repliedAt },
    thread: thread.render(mine, req.account._id),
  });
});

/**
 * POST /me/inbox/:id/reply — body: { reply }
 *
 * A conversation, not a single answer: he may write again, and the sender
 * can write back on `POST /me/messages/:id/reply`. The first line from him is
 * still what marks a warning answered — see utils/thread.js.
 */
exports.replyToMessage = asyncHandler(async (req, res) => {
  const text = String(req.body.reply || '').trim();
  if (!text) throw ApiError.badRequest('نص الرد مطلوب', 'REPLY_REQUIRED');

  const message = await Message.findOne({
    _id: req.params.id,
    'receipts.user': req.account._id,
  });
  if (!message) throw ApiError.notFound('Message not found', 'MESSAGE_NOT_FOUND');

  const mine = message.receipts.find((r) => String(r.user) === String(req.account._id));
  thread.append(mine, req.account, text);
  await message.save();

  notify.push(message.from, {
    type: NOTIFICATION_TYPE.MESSAGE,
    title: `رد على ${message.subject}`,
    body: `${req.account.name}: ${text.slice(0, 100)}`,
    entity: 'Message',
    entityId: message._id,
    entityCode: message.code,
    data: { messageId: String(message._id), code: message.code },
  });

  return ok(
    res,
    {
      myReceipt: { readAt: mine.readAt, reply: mine.reply, repliedAt: mine.repliedAt },
      thread: thread.render(mine, req.account._id),
    },
    'تم إرسال الرد'
  );
});

/** GET /me/custody — what the company has in my name. */
exports.myCustody = asyncHandler(async (req, res) => {
  const items = await Custody.heldBy(req.account._id).select('code item serial value assignedKey').lean();
  return ok(res, {
    items,
    count: items.length,
    value: items.reduce((n, c) => n + (c.value || 0), 0),
  });
});

/** GET /me/documents — my papers and how long each one has left. */
exports.myDocuments = asyncHandler(async (req, res) => {
  const today = time.dayKey();
  const docs = await Document.find({ user: req.account._id, active: true })
    .sort({ expiryKey: 1 })
    .select('code type number issueKey expiryKey file')
    .lean();

  return ok(res, {
    documents: docs.map((d) => ({
      ...d,
      daysLeft: time.daysUntil(d.expiryKey, today),
      expired: d.expiryKey < today,
    })),
  });
});

/* ================= NOTIFICATIONS ================= */

/** GET /me/notifications */
exports.notifications = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = { user: req.account._id };
  if (req.query.unread === 'true') filter.readAt = null;

  const result = await paginateQuery(Notification, filter, { page, sort: { createdAt: -1 } });
  const unread = await Notification.countDocuments({ user: req.account._id, readAt: null });

  /* The app routes a tap off `data`, so every row carries one — derived from
     the entity it already points at, not from whoever remembered to set it.
     That way notifications written before this existed open too. */
  const KEY = { Message: 'messageId', Request: 'requestId', Attendance: 'attendanceId' };
  result.items = result.items.map((row) => {
    const key = KEY[row.entity];
    return {
      ...row,
      data: {
        ...(key && row.entityId ? { [key]: String(row.entityId) } : {}),
        ...(row.entity ? { entity: row.entity, entityId: String(row.entityId || ''), code: row.entityCode || null } : {}),
        ...(row.data || {}),
      },
    };
  });

  return paginated(res, result, 'OK', { unread });
});

/** POST /me/notifications/:id/read */
exports.readNotification = asyncHandler(async (req, res) => {
  await Notification.updateOne(
    { _id: req.params.id, user: req.account._id },
    { $set: { readAt: new Date() } }
  );
  const unread = await Notification.countDocuments({ user: req.account._id, readAt: null });
  return ok(res, { unread }, 'Marked as read');
});

/** POST /me/notifications/read-all */
exports.readAllNotifications = asyncHandler(async (req, res) => {
  const result = await Notification.updateMany(
    { user: req.account._id, readAt: null },
    { $set: { readAt: new Date() } }
  );
  return ok(res, { marked: result.modifiedCount, unread: 0 }, 'All marked as read');
});

/** POST /me/device/push-token — body: { pushToken, deviceId?, model? } */
exports.savePushToken = asyncHandler(async (req, res) => {
  await User.updateOne({ _id: req.user.id }, { $set: { 'device.pushToken': req.body.pushToken } });
  return ok(res, null, 'Push token saved');
});
