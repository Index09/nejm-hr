const mongoose = require('mongoose');
const Request = require('../models/Request');
const User = require('../models/User');
const Message = require('../models/Message');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const approval = require('../utils/approval');
const storage = require('../utils/storage');
const thread = require('../utils/thread');
const notify = require('../utils/notify');
const audit = require('../utils/audit');
const { nextCode } = require('../utils/code');
const {
  CODE_PREFIX,
  MESSAGE_TYPE,
  MESSAGE_TARGET,
  ROLES,
  USER_STATUS,
  NOTIFICATION_TYPE,
} = require('../config/constants');

const POPULATE = [
  { path: 'requester', select: 'code name nameEn jobTitle avatar' },
  { path: 'subjects', select: 'code name nameEn' },
  { path: 'project', select: 'name' },
  { path: 'steps.approver', select: 'code name nameEn role' },
  { path: 'steps.actedBy', select: 'code name nameEn' },
];

/* ------------------------------------------------------------------
 * "بانتظار توقيعي" on the phone.
 *
 * No permission check here on purpose: the chain frozen onto the request
 * already names who signs it, and `canAct` enforces that. A man either has a
 * step open or he does not — a rules-table lookup would only be able to
 * disagree with the chain, and the chain is the thing that was agreed.
 * ------------------------------------------------------------------ */

/** GET /me/approvals?type= — oldest first; what has waited longest comes up. */
exports.approvals = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = Request.waitingFor(req.user);
  if (req.query.type) filter.type = { $in: String(req.query.type).split(',') };

  const result = await paginateQuery(Request, filter, {
    page,
    sort: { createdAt: 1 },
    populate: POPULATE,
  });

  const pending = await Request.countDocuments(Request.waitingFor(req.user));
  return paginated(res, result, 'OK', { pending });
});

/** GET /me/approvals/count — the badge on the tab. */
exports.approvalsCount = asyncHandler(async (req, res) => {
  const pending = await Request.countDocuments(Request.waitingFor(req.user));
  return ok(res, { pending });
});

/** GET /me/approvals/:id — one request with everything the signer needs to judge it. */
exports.getApproval = asyncHandler(async (req, res) => {
  const request = await Request.findById(req.params.id).populate(POPULATE);
  if (!request) throw ApiError.notFound('الطلب غير موجود', 'REQUEST_NOT_FOUND');
  return ok(res, { request, canAct: request.canAct(req.user) });
});

/** POST /me/approvals/:id/approve — body: { note? } */
exports.approve = asyncHandler(async (req, res) => {
  const request = await Request.findById(req.params.id);
  if (!request) throw ApiError.notFound('الطلب غير موجود', 'REQUEST_NOT_FOUND');

  const { request: updated, finished, result } = await approval.approve(
    request,
    req.user,
    req.body.note || ''
  );

  audit.log(req, {
    action: 'request.approve',
    entity: 'Request',
    entityId: updated._id,
    entityCode: updated.code,
    summary: finished
      ? `${updated.code} fully approved from the app`
      : `${updated.code} signed from the app, step ${updated.currentStep} of ${updated.steps.length}`,
  });

  await updated.populate(POPULATE);
  return ok(
    res,
    { request: updated, finished, applied: result || null },
    finished ? 'تم اعتماد الطلب' : 'تم التوقيع — انتقل للمعتمد التالي'
  );
});

/** POST /me/approvals/:id/reject — body: { note } */
exports.reject = asyncHandler(async (req, res) => {
  const note = String(req.body.note || req.body.reason || req.body.rejectionReason || '').trim();
  if (!note) throw ApiError.badRequest('سبب الرفض مطلوب', 'NOTE_REQUIRED');

  const request = await Request.findById(req.params.id);
  if (!request) throw ApiError.notFound('الطلب غير موجود', 'REQUEST_NOT_FOUND');

  const { request: updated } = await approval.reject(request, req.user, note);

  audit.log(req, {
    action: 'request.reject',
    entity: 'Request',
    entityId: updated._id,
    entityCode: updated.code,
    summary: `${updated.code} rejected from the app: ${note}`,
  });

  await updated.populate(POPULATE);
  return ok(res, { request: updated }, 'تم رفض الطلب');
});

/* ==================================================================
 * MY TEAM
 * ================================================================== */

/**
 * POST /me/team — body: { userIds: [...] }
 * The people this supervisor actually looks after, out of everyone on his
 * sites. It was being kept on the phone, so it was lost on reinstall and
 * invisible to anyone else; it belongs on the account.
 */
exports.saveTeam = asyncHandler(async (req, res) => {
  const ids = req.body.userIds || req.body.users || [];
  if (!Array.isArray(ids)) throw ApiError.badRequest('userIds must be a list', 'BAD_USERS');

  const mySites = (req.account.projects || []).map((p) => String(p._id));
  const picked = await User.find({ _id: { $in: ids }, status: { $ne: USER_STATUS.SUSPENDED } })
    .select('projects')
    .lean();

  // he may only pick from the sites he is on — not from the whole company
  const outside = picked.filter(
    (u) => !(u.projects || []).some((p) => mySites.includes(String(p)))
  );
  if (outside.length) {
    throw ApiError.forbidden('أحد المختارين ليس على مواقعك', 'USER_NOT_ON_YOUR_SITE');
  }
  if (picked.length !== ids.length) {
    throw ApiError.badRequest('أحد المختارين غير موجود أو موقوف', 'BAD_USERS');
  }

  const user = await User.findById(req.account._id);
  user.team = picked.map((u) => u._id);
  await user.save();

  return ok(res, { team: user.team, count: user.team.length }, 'تم حفظ الفريق');
});

/* ==================================================================
 * MESSAGES I SENT
 * ================================================================== */

/**
 * POST /me/inbox — body: { subject, body, attachments? }
 * A letter up to the administration. It lands in HR's inbox, and in the
 * owner's, because those are the people who answer them.
 */
exports.composeMessage = asyncHandler(async (req, res) => {
  const subject = String(req.body.subject || '').trim();
  const body = String(req.body.body || req.body.message || '').trim();
  if (subject.length < 2) throw ApiError.badRequest('العنوان مطلوب', 'SUBJECT_REQUIRED');
  if (body.length < 2) throw ApiError.badRequest('نص الرسالة مطلوب', 'BODY_REQUIRED');

  const admins = await User.find({
    role: { $in: [ROLES.HR, ROLES.OWNER] },
    status: USER_STATUS.ACTIVE,
  })
    .select('_id')
    .lean();
  if (!admins.length) throw ApiError.badRequest('لا يوجد مستلم للرسالة', 'NO_RECIPIENT');

  const attachments = await storage.collectAttachments(req.body, 'messages');

  const message = await Message.create({
    code: await nextCode(CODE_PREFIX.MESSAGE, 4),
    type: MESSAGE_TYPE.LETTER,
    subject,
    body,
    target: MESSAGE_TARGET.ROLE,
    role: ROLES.HR,
    targetLabel: 'الإدارة',
    from: req.account._id,
    fromName: req.account.name,
    needReply: true,
    attachments,
    receipts: admins.map((a) => ({ user: a._id })),
  });

  return created(
    res,
    { message: { id: message._id, code: message.code, subject: message.subject } },
    'تم إرسال رسالتك للإدارة'
  );
});

/**
 * GET /me/messages — the "رسائلي" tab: what I sent, and who answered.
 * Also served by `GET /me/inbox?box=sent`.
 *
 * A message he sent carries one conversation per person it went to, so the
 * tab can open any of them. `thread` on the row is the flat list the app
 * draws when there is only one — the usual case for a letter upward.
 */
exports.sentMessages = asyncHandler(async (req, res) => {
  const { page } = getPage(req);

  const result = await paginateQuery(Message, { from: req.account._id }, {
    page,
    sort: { createdAt: -1 },
    populate: { path: 'receipts.user', select: 'code name jobTitle' },
  });

  result.items = result.items.map((m) => {
    const conversations = m.receipts.map((r) => ({
      userId: r.user?._id || r.user,
      name: r.user?.name || null,
      jobTitle: r.user?.jobTitle || null,
      readAt: r.readAt || null,
      thread: thread.render(r, req.account._id),
    }));

    return {
      ...m,
      stats: {
        sent: m.receipts.length,
        read: m.receipts.filter((r) => r.readAt).length,
        replied: m.receipts.filter((r) => r.repliedAt).length,
      },
      /* the older shape, kept so nothing already shipped breaks */
      replies: m.receipts
        .filter((r) => r.reply)
        .map((r) => ({ by: r.user?.name || null, reply: r.reply, at: r.repliedAt })),
      conversations,
      /* every line in order — what a letter to the administration needs,
         with anything he said to all of them folded back to one line */
      thread: thread.flatten(m.receipts, req.account._id),
    };
  });

  return paginated(res, result, 'OK', { box: 'sent' });
});

/**
 * POST /me/messages/:id/reply — body: { reply, to? }
 *
 * The other half of the conversation: writing back on something he sent.
 * `to` names one recipient; left out, the line goes to everyone the message
 * went to, which is what he meant by sending it to them in the first place.
 */
exports.replyOnSent = asyncHandler(async (req, res) => {
  const text = String(req.body.reply || req.body.body || '').trim();
  if (!text) throw ApiError.badRequest('نص الرد مطلوب', 'REPLY_REQUIRED');

  const message = await Message.findOne({ _id: req.params.id, from: req.account._id });
  if (!message) throw ApiError.notFound('الرسالة غير موجودة', 'MESSAGE_NOT_FOUND');

  const targets = req.body.to
    ? message.receipts.filter((r) => String(r.user) === String(req.body.to))
    : message.receipts;
  if (!targets.length) throw ApiError.badRequest('المستلم غير موجود في هذه الرسالة', 'BAD_RECIPIENT');

  /* one line, written into each conversation it was addressed to */
  const lineId = new mongoose.Types.ObjectId().toString();
  for (const receipt of targets) thread.append(receipt, req.account, text, lineId);
  await message.save();

  await notify.pushMany(targets.map((r) => r.user), {
    type: NOTIFICATION_TYPE.MESSAGE,
    title: `رد على ${message.subject}`,
    body: `${req.account.name}: ${text.slice(0, 100)}`,
    entity: 'Message',
    entityId: message._id,
    entityCode: message.code,
    data: { messageId: String(message._id), code: message.code },
  });

  await message.populate({ path: 'receipts.user', select: 'code name jobTitle' });
  return ok(
    res,
    {
      sentTo: targets.length,
      thread: thread.flatten(message.receipts, req.account._id),
    },
    'تم إرسال الرد'
  );
});
