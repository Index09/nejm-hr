const User = require('../models/User');
const Attendance = require('../models/Attendance');
const Request = require('../models/Request');
const Leave = require('../models/Leave');
const Setting = require('../models/Setting');
const Project = require('../models/Project');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const approval = require('../utils/approval');
const time = require('../utils/time');
const storage = require('../utils/storage');
const strings = require('../config/strings');
const {
  ATTENDANCE_SOURCE,
  MOVEMENT,
  REQUEST_TYPE,
  REQUEST_STATUS,
  LEAVE_TYPE,
  USER_STATUS,
  DEVICE_STATUS,
} = require('../config/constants');

/* ------------------------------------------------------------------
 * The requests an employee, engineer or supervisor raises from the app.
 * They all go through the approval engine — nothing here changes state
 * directly; the type handler does that after the last signature.
 * ------------------------------------------------------------------ */

/** GET /me/requests?status= */
exports.requests = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = { requester: req.account._id };
  if (req.query.status) filter.status = { $in: String(req.query.status).split(',') };
  if (req.query.type) filter.type = { $in: String(req.query.type).split(',') };

  const result = await paginateQuery(Request, filter, {
    page,
    sort: { createdAt: -1 },
    populate: [
      { path: 'steps.approver', select: 'code name nameEn role' },
      { path: 'project', select: 'name' },
    ],
  });

  const counts = await Request.aggregate([
    { $match: { requester: req.account._id } },
    { $group: { _id: '$status', n: { $sum: 1 } } },
  ]);

  return paginated(res, result, 'OK', {
    counters: Object.fromEntries(counts.map((c) => [c._id, c.n])),
  });
});

/** GET /me/requests/:id */
exports.getRequest = asyncHandler(async (req, res) => {
  const request = await Request.findOne({ _id: req.params.id, requester: req.account._id })
    .populate('steps.approver', 'code name nameEn role')
    .populate('steps.actedBy', 'code name nameEn')
    .populate('subjects', 'code name nameEn')
    .populate('project', 'name');
  if (!request) throw ApiError.notFound('Request not found', 'REQUEST_NOT_FOUND');
  return ok(res, { request });
});

/** POST /me/requests/:id/cancel */
exports.cancelRequest = asyncHandler(async (req, res) => {
  const request = await Request.findById(req.params.id);
  if (!request) throw ApiError.notFound('Request not found', 'REQUEST_NOT_FOUND');
  const { request: updated } = await approval.cancel(request, req.user, req.body.reason || '');
  return ok(res, { request: updated }, 'تم سحب الطلب');
});

/**
 * POST /me/requests/leave
 * body: { type, fromKey, toKey, reason, substitute?, attachment? }
 */
exports.requestLeave = asyncHandler(async (req, res) => {
  const user = req.account;
  const { type, fromKey, toKey } = req.body;
  // the app calls it substituteId; substitute was the older name
  const substitute = req.body.substituteId || req.body.substitute || null;
  // the notes field is optional on the form, so fall back to the leave's own name
  const reason = String(req.body.reason || '').trim()
    || strings.t(req.lang, 'leaveType', type, strings.t(req.lang, 'requestTitle', 'leave', 'طلب إجازة'));

  if (toKey < fromKey) throw ApiError.badRequest('تاريخ النهاية قبل البداية', 'BAD_RANGE');
  if (fromKey < time.addDays(time.dayKey(), -30)) {
    throw ApiError.badRequest('لا يمكن طلب إجازة لأكثر من 30 يومًا للخلف', 'RANGE_TOO_OLD');
  }

  const clash = await Leave.findOne({
    user: user._id,
    status: 'active',
    fromKey: { $lte: toKey },
    toKey: { $gte: fromKey },
  });
  if (clash) throw ApiError.conflict(`التواريخ متداخلة مع إجازة ${clash.code}`, 'LEAVE_OVERLAP');

  const openSame = await Request.findOne({
    requester: user._id,
    type: REQUEST_TYPE.LEAVE,
    status: REQUEST_STATUS.PENDING,
  });
  if (openSame) throw ApiError.conflict(`لديك طلب إجازة معلق ${openSame.code}`, 'LEAVE_REQUEST_OPEN');

  const attachments = await storage.collectAttachments(req.body, 'leaves');
  if (type === LEAVE_TYPE.SICK && !attachments.length) {
    throw ApiError.badRequest('التقرير الطبي مطلوب للإجازة المرضية', 'ATTACHMENT_REQUIRED');
  }

  const days = time.daysBetween(fromKey, toKey);

  const request = await approval.createRequest({
    type: REQUEST_TYPE.LEAVE,
    requester: user,
    project: user.projects?.[0]?._id || null,
    title: strings.t(req.lang, 'requestTitle', 'leave'),
    summary: `${type} • ${fromKey} → ${toKey} • ${days} أيام`,
    subjects: [user._id],
    attachments,
    payload: {
      userId: user._id,
      type,
      fromKey,
      toKey,
      days,
      reason,
      substitute,
      attachments,
    },
  });

  await request.populate('steps.approver', 'code name nameEn role');
  return created(res, { request }, 'تم إرسال طلب الإجازة');
});

/**
 * POST /me/requests/correction
 * body: { dayKey, correctionType, checkInAt?, checkOutAt?, projectId?, reason, note? }
 */
exports.requestCorrection = asyncHandler(async (req, res) => {
  const user = req.account;
  const { dayKey, correctionType, checkInAt, checkOutAt, projectId, reason, note } = req.body;

  if (dayKey > time.dayKey()) throw ApiError.badRequest('لا يمكن تصحيح يوم في المستقبل', 'FUTURE_DAY');
  if (time.daysUntil(dayKey) < -30) {
    throw ApiError.badRequest('لا يمكن تصحيح يوم أقدم من 30 يومًا', 'DAY_TOO_OLD');
  }

  const record = await Attendance.findOne({ user: user._id, dayKey });
  if (record?.locked) throw ApiError.badRequest('هذا اليوم مقفل بمسير رواتب معتمد', 'DAY_LOCKED');

  const open = await Request.findOne({
    requester: user._id,
    type: REQUEST_TYPE.CORRECTION,
    status: REQUEST_STATUS.PENDING,
    'payload.dayKey': dayKey,
  });
  if (open) throw ApiError.conflict(`لديك طلب تصحيح معلق لنفس اليوم ${open.code}`, 'CORRECTION_OPEN');

  const attachments = await storage.collectAttachments(req.body, 'corrections');

  const request = await approval.createRequest({
    type: REQUEST_TYPE.CORRECTION,
    requester: user,
    project: projectId || record?.project || user.projects?.[0]?._id || null,
    title: strings.t(req.lang, 'requestTitle', 'correction'),
    summary: `${correctionType} • ${dayKey}`,
    subjects: [user._id],
    attachments,
    payload: {
      userId: user._id,
      dayKey,
      correctionType,
      checkInAt: checkInAt || null,
      checkOutAt: checkOutAt || null,
      projectId: projectId || null,
      reason,
      note: note || req.body.notes || null,
      attachments,
    },
  });

  await request.populate('steps.approver', 'code name nameEn role');
  return created(res, { request }, 'تم إرسال طلب التصحيح');
});

/**
 * POST /me/requests/other
 * body: { category, title, details, attachment? }
 */
exports.requestOther = asyncHandler(async (req, res) => {
  const user = req.account;
  const attachments = await storage.collectAttachments(req.body, 'requests');

  const request = await approval.createRequest({
    type: REQUEST_TYPE.OTHER,
    requester: user,
    project: user.projects?.[0]?._id || null,
    title: req.body.title,
    summary: `${req.body.category} • ${req.body.title}`,
    subjects: [user._id],
    attachments,
    payload: {
      category: req.body.category,
      title: req.body.title,
      details: req.body.details,
      attachments,
    },
  });

  await request.populate('steps.approver', 'code name nameEn role');
  return created(res, { request }, 'تم إرسال الطلب');
});

/**
 * POST /me/requests/device
 * body: { deviceId, model }
 * Raised when the employee signs in from a phone the account is not bound to.
 */
exports.requestDevice = asyncHandler(async (req, res) => {
  const user = req.account;
  const { deviceId, model } = req.body;

  if (user.device?.deviceId === deviceId && user.device?.status === DEVICE_STATUS.BOUND) {
    throw ApiError.badRequest('هذا الجهاز مفعّل بالفعل', 'DEVICE_ALREADY_BOUND');
  }

  const open = await Request.findOne({
    requester: user._id,
    type: REQUEST_TYPE.DEVICE,
    status: REQUEST_STATUS.PENDING,
  });
  if (open) throw ApiError.conflict(`لديك طلب تفعيل جهاز معلق ${open.code}`, 'DEVICE_REQUEST_OPEN');

  user.device = {
    ...(user.device?.toObject?.() || {}),
    pendingDeviceId: deviceId,
    pendingModel: model,
    status: DEVICE_STATUS.PENDING,
  };
  await user.save();

  const request = await approval.createRequest({
    type: REQUEST_TYPE.DEVICE,
    requester: user,
    title: strings.t(req.lang, 'requestTitle', 'device'),
    summary: `جهاز جديد: ${model || deviceId}${user.device.model ? ` بدل ${user.device.model}` : ''}`,
    subjects: [user._id],
    payload: { userId: user._id, deviceId, model },
  });

  await request.populate('steps.approver', 'code name nameEn role');
  return created(res, { request }, 'تم إرسال طلب تفعيل الجهاز');
});

/**
 * POST /me/requests/manual
 * Engineer / supervisor recording attendance for other people.
 * body: { users:[id], dayKey, projectId, movement, checkInAt, checkOutAt,
 *         reason, note, photo }
 */
exports.requestManualAttendance = asyncHandler(async (req, res) => {
  const user = req.account;
  const settings = await Setting.current();
  const { users = [], dayKey, projectId, movement = MOVEMENT.IN, checkInAt, checkOutAt, reason, note } = req.body;

  if (!users.length) throw ApiError.badRequest('اختر موظفًا واحدًا على الأقل', 'NO_USERS');
  if (movement !== MOVEMENT.OUT && !checkInAt) throw ApiError.badRequest('وقت الحضور مطلوب', 'MISSING_CHECK_IN');
  if (movement !== MOVEMENT.IN && !checkOutAt) throw ApiError.badRequest('وقت الانصراف مطلوب', 'MISSING_CHECK_OUT');

  const project = await Project.findById(projectId);
  if (!project) throw ApiError.badRequest('اختر الموقع', 'BAD_PROJECT');

  // the engineer may only record at a site they are assigned to
  const mySites = (user.projects || []).map((p) => String(p._id));
  if (!mySites.includes(String(project._id))) {
    throw ApiError.forbidden('هذا الموقع ليس ضمن مواقعك', 'PROJECT_NOT_YOURS');
  }

  const targets = await User.find({ _id: { $in: users }, status: { $ne: USER_STATUS.SUSPENDED } })
    .select('code name')
    .lean();
  if (targets.length !== users.length) {
    throw ApiError.badRequest('أحد الموظفين غير موجود أو موقوف', 'BAD_USERS');
  }

  // refuse a day that is already recorded by the app
  const already = await Attendance.find({
    user: { $in: users },
    dayKey,
    'checkIn.at': { $ne: null },
    source: ATTENDANCE_SOURCE.APP,
  })
    .select('user')
    .lean();
  if (already.length && movement !== MOVEMENT.OUT) {
    throw ApiError.conflict(`${already.length} موظف سجّل حضوره من التطبيق بالفعل`, 'ALREADY_PUNCHED');
  }

  const attachments = await storage.collectAttachments(req.body, 'manual-attendance');
  if (settings.attendance.requirePhotoOnManual && !attachments.length) {
    throw ApiError.badRequest('صورة الإثبات من الموقع مطلوبة', 'PHOTO_REQUIRED');
  }

  const names = targets.map((t) => t.name).join('، ');
  const request = await approval.createRequest({
    type: REQUEST_TYPE.MANUAL_ATTENDANCE,
    requester: user,
    project: project._id,
    title: strings.t(req.lang, 'requestTitle', 'manual'),
    summary: `${names} • ${reason}`,
    subjects: users,
    attachments,
    payload: {
      users,
      dayKey,
      projectId: project._id,
      movement,
      checkInAt: checkInAt || null,
      checkOutAt: checkOutAt || null,
      reason,
      note: note || req.body.notes || null,
      attachments,
    },
  });

  await request.populate('steps.approver', 'code name nameEn role');
  return created(res, { request, employees: targets.length }, 'أُرسل للاعتماد — لا يُحتسب الحضور قبل الاعتماد النهائي');
});
