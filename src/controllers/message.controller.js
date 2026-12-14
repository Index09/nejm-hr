const mongoose = require('mongoose');
const Message = require('../models/Message');
const User = require('../models/User');
const Project = require('../models/Project');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const { nextCode } = require('../utils/code');
const notify = require('../utils/notify');
const thread = require('../utils/thread');
const audit = require('../utils/audit');
const {
  CODE_PREFIX,
  MESSAGE_TARGET,
  NOTIFICATION_TYPE,
  USER_STATUS,
  MOBILE_ROLES,
  PAGE_SIZE,
} = require('../config/constants');

/**
 * Turns "all" / "everyone on Rayan" / "every engineer" / a list of ids into
 * the people who will actually get it, and the label the dashboard shows.
 *
 * Suspended accounts are left out — a man who has left does not need a
 * circular, and a warning to him would never be read.
 */
async function resolveAudience({ target, to = [], projectId, role }) {
  const live = { status: { $ne: USER_STATUS.SUSPENDED } };
  const picked = Array.isArray(to) ? to.filter(Boolean).map(String) : [];

  if (target === MESSAGE_TARGET.ALL) {
    const users = await User.find(live).select('_id').lean();
    return { users, label: 'الكل' };
  }

  if (target === MESSAGE_TARGET.PROJECT) {
    const project = await Project.findById(projectId).select('name').lean();
    if (!project) throw ApiError.badRequest('That site does not exist', 'PROJECT_NOT_FOUND');
    const users = await User.find({ ...live, projects: project._id }).select('_id').lean();
    return { users, label: project.name, project: project._id };
  }

  if (target === MESSAGE_TARGET.ROLE) {
    const users = await User.find({ ...live, role }).select('_id').lean();
    return { users, label: role, role };
  }

  /*
   * `target: "users"` — the named list.
   *
   * An empty list and a list of people who cannot be written to are
   * different mistakes and get different answers. They used to share
   * one: "Nobody on the list can receive this" was also what you got
   * when you had sent no list at all, which sends whoever reads it
   * hunting through their user ids for a problem that was never there.
   */
  if (!picked.length) {
    throw ApiError.badRequest(
      'Pick who this goes to: send `users` with the employee ids',
      'NO_USERS_PICKED'
    );
  }

  const users = await User.find({ ...live, _id: { $in: picked } }).select('_id name').lean();
  if (!users.length) {
    throw ApiError.badRequest(
      'Nobody on the list can receive this — they are suspended or no longer here',
      'NO_RECIPIENTS'
    );
  }

  /*
   * Some of them landing is still a send, but silently dropping names
   * from a letter somebody addressed by hand is not on. The count goes
   * back in the answer so the screen can say who missed it.
   */
  const missing = picked.length - users.length;
  return { users, label: `${users.length} شخص`, picked: picked.length, missing };
}

/** GET /messages — what I sent (or everything, with `?all=true`). */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = req.query.all === 'true' ? {} : { from: req.user.id };
  if (req.query.type) filter.type = req.query.type;

  const result = await paginateQuery(Message, filter, {
    page,
    sort: { createdAt: -1 },
    select: '-body',
    populate: { path: 'project', select: 'code name' },
  });

  result.items = result.items.map((m) => ({
    ...m,
    stats: {
      sent: m.receipts.length,
      read: m.receipts.filter((r) => r.readAt).length,
      replied: m.receipts.filter((r) => r.repliedAt).length,
    },
    receipts: undefined,
  }));

  return paginated(res, result);
});

/** GET /messages/:id — the message and who has seen or answered it. */
/**
 * GET /messages/incoming
 *
 * «الواردة من الموظفين» — what the men have written IN from the phone,
 * as opposed to what the administration has sent out.
 *
 * A message is incoming when its sender holds a mobile role. That is
 * read from the people, not from a flag on the message, so the list is
 * right for everything already written as well as for what comes next —
 * a flag would have been empty on every letter sent before today.
 *
 * Each row carries the conversation as a count and a last line, never in
 * full: a list that shipped every reply would be mostly text nobody is
 * reading. `GET /messages/:id` has the whole thing.
 */
exports.incoming = asyncHandler(async (req, res) => {
  const { page } = getPage(req);

  /* who counts as "an employee writing in" */
  const staffFilter = { role: { $in: MOBILE_ROLES } };
  if (req.query.projectId) staffFilter.projects = req.query.projectId;
  const people = await User.find(staffFilter)
    .select('code name nameEn jobTitle role avatar')
    .lean();
  const byId = new Map(people.map((p) => [String(p._id), p]));

  const filter = { from: { $in: people.map((p) => p._id) } };
  if (req.query.from) filter.from = req.query.from;
  if (req.query.type) filter.type = req.query.type;

  /*
   * The search box has to reach the SENDER's name as well as the
   * subject, because «سلمان» is how somebody looks for this row — and a
   * name lives on the user, not on the message. So the names are
   * matched here and folded into the same query.
   */
  const term = (req.query.search || req.query.q || '').trim();
  if (term) {
    const rx = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\exports.get = asyncHandler'), 'i');
    const named = people
      .filter((p) => rx.test(p.name || '') || rx.test(p.nameEn || '') || rx.test(p.code || ''))
      .map((p) => p._id);
    filter.$or = [{ subject: rx }, { body: rx }, { code: rx }, { from: { $in: named } }];
  }

  const all = await Message.find(filter)
    .sort({ createdAt: -1 })
    .select('code type subject body from fromName needReply createdAt attachments receipts')
    .lean();

  const rows = all.map((m) => {
    /* folded from the sender's side, so `mine` means HE wrote it */
    const lines = thread.flatten(m.receipts || [], m.from);
    const answers = lines.filter((l) => !l.mine);
    const last = lines[lines.length - 1] || null;
    const who = byId.get(String(m.from));

    return {
      id: m._id,
      code: m.code,
      type: m.type,
      subject: m.subject,
      body: m.body,
      createdAt: m.createdAt,
      attachments: (m.attachments || []).length,
      from: who
        ? {
          id: who._id,
          code: who.code,
          name: who.name,
          nameEn: who.nameEn || null,
          jobTitle: who.jobTitle || null,
          role: who.role,
          avatar: who.avatar?.url || null,
        }
        : { id: m.from, name: m.fromName || null },

      /* the badges on the row */
      replies: lines.length,
      answered: answers.length > 0,
      lastReply: last?.reply || null,
      lastReplyAt: last?.at || null,
      lastReplyBy: last?.name || null,
      /* whose turn it is — the thing the screen is really sorting by */
      awaitingUs: answers.length === 0,
    };
  });

  const wantsReplied = ['1', 'true', 'yes'].includes(String(req.query.replied));
  const wantsUnanswered = ['0', 'false', 'no'].includes(String(req.query.replied));
  const shown = wantsReplied
    ? rows.filter((r) => r.answered)
    : wantsUnanswered
    ? rows.filter((r) => !r.answered)
    : rows;

  /* the tab bar counts every tab at once, so it is built from the whole
     list rather than from whichever tab is open */
  const byType = {};
  rows.forEach((r) => { byType[r.type] = (byType[r.type] || 0) + 1; });

  const start = (page - 1) * PAGE_SIZE;
  return paginated(
    res,
    { items: shown.slice(start, start + PAGE_SIZE), total: shown.length, page, limit: PAGE_SIZE },
    'OK',
    {
      all: rows.length,
      byType,
      withReplies: rows.filter((r) => r.answered).length,
      awaitingUs: rows.filter((r) => r.awaitingUs).length,
      senders: new Set(rows.map((r) => String(r.from.id))).size,
      search: term || null,
    }
  );
});

exports.get = asyncHandler(async (req, res) => {
  const message = await Message.findById(req.params.id)
    .populate('receipts.user', 'code name accountNumber jobTitle')
    .populate('project', 'code name')
    .populate('from', 'code name');
  if (!message) throw ApiError.notFound('Message not found', 'MESSAGE_NOT_FOUND');

  /*
   * Every recipient's WHOLE conversation, not just his first answer.
   *
   * `reply` and `repliedAt` are the first answer and stay what closes a
   * warning — but a man may write three times, and the dialog was
   * showing one line because that is all the stored shape offered at a
   * glance. The conversation already lived on the receipt; it was
   * simply never rendered for this screen.
   *
   * Rendered from the SENDER's side, so `mine` means the sender wrote
   * it. Each recipient reads his own conversation through
   * `GET /me/inbox/:id`, and never anybody else's.
   */
  const conversations = message.receipts.map((r) => ({
    receiptId: r._id,
    user: r.user,
    readAt: r.readAt || null,
    reply: r.reply || null,
    repliedAt: r.repliedAt || null,
    ...thread.preview(r),
    thread: thread.render(r, message.from?._id || message.from),
  }));

  return ok(res, {
    message,
    stats: message.stats,
    conversations,
    /* every line across every recipient, in the order things were said,
       with what the sender wrote to all of them folded back to one */
    timeline: thread.flatten(message.receipts, message.from?._id || message.from),
    pending: message.receipts.filter((r) => !r.readAt).map((r) => r.user),
    awaitingReply: message.needReply
      ? message.receipts.filter((r) => r.readAt && !r.repliedAt).map((r) => r.user)
      : [],
  });
});

/**
 * POST /messages
 * body: { type, subject, body, target, to?, projectId?, role?, needReply?, dueKey?, expiryKey? }
 *
 * The audience is frozen into receipts here. Sending is the only moment it is
 * computed, so who was on the site that day is who gets the circular.
 */
exports.create = asyncHandler(async (req, res) => {
  const audience = await resolveAudience({
    target: req.body.target,
    /* `users` is what the compose screen sends, and it reads better next
       to `target: "users"` — the parameter is named after the target. `to`
       and `userIds` are taken as well so nothing that already works stops. */
    to: req.body.users || req.body.userIds || req.body.to,
    projectId: req.body.projectId,
    role: req.body.role,
  });

  const message = await Message.create({
    code: await nextCode(CODE_PREFIX.MESSAGE, 4),
    type: req.body.type,
    subject: req.body.subject,
    body: req.body.body,
    target: req.body.target,
    project: audience.project,
    role: audience.role,
    targetLabel: audience.label,
    receipts: audience.users.map((u) => ({ user: u._id })),
    from: req.user.id,
    fromName: req.user.name,
    /* `needsReply` as well: the compose screen sends that spelling, and a
       letter that silently stopped demanding a reply is a quiet failure */
    needReply: Boolean(req.body.needReply ?? req.body.needsReply),
    dueKey: req.body.dueKey,
    expiryKey: req.body.expiryKey,
    attachments: req.body.attachments,
  });

  await notify.pushMany(audience.users.map((u) => u._id), {
    type: NOTIFICATION_TYPE.MESSAGE,
    title: req.body.subject,
    body: String(req.body.body).slice(0, 120),
    entity: 'Message',
    entityId: message._id,
    entityCode: message.code,
    // so a tap opens the full text instead of just the 120-character body
    data: { messageId: String(message._id), code: message.code },
  });

  audit.log(req, {
    action: 'message.send',
    entity: 'Message',
    entityId: message._id,
    entityCode: message.code,
    summary: `${req.body.type} "${req.body.subject}" sent to ${audience.label} (${audience.users.length})`,
  });

  return created(
    res,
    {
      message,
      sentTo: audience.users.length,
      label: audience.label,
      /* only when a list was named: how many of the picked names could
         not be written to, so the screen can say so rather than report
         a clean send of a letter two people never got */
      ...(audience.picked !== undefined
        ? { picked: audience.picked, skipped: audience.missing }
        : {}),
    },
    audience.missing
      ? `Sent to ${audience.users.length} of ${audience.picked} — ${audience.missing} could not be reached`
      : `Sent to ${audience.users.length} people`
  );
});

/** GET /messages/:id/receipts — the read/reply grid, paginated. */
/**
 * POST /messages/:id/reply
 * body: { reply, to? }
 *
 * The desk writes back into a recipient's conversation. With `to` it
 * goes to that one man; without it, to everyone on the message as a
 * single line written into each conversation — folded back to one in
 * the sender's view, so he is not shown saying it twice.
 *
 * Not restricted to whoever sent the message: an HR desk is several
 * people and the man expects an answer from the department, not from
 * one named clerk. Every line records who wrote it, so it stays
 * attributable.
 */
exports.replyTo = asyncHandler(async (req, res) => {
  const text = String(req.body.reply || req.body.body || '').trim();
  if (!text) throw ApiError.badRequest('نص الرد مطلوب', 'REPLY_REQUIRED');

  const message = await Message.findById(req.params.id);
  if (!message) throw ApiError.notFound('Message not found', 'MESSAGE_NOT_FOUND');

  const targets = req.body.to
    ? message.receipts.filter((r) => String(r.user) === String(req.body.to))
    : message.receipts;
  if (!targets.length) {
    throw ApiError.badRequest('المستلم غير موجود في هذه الرسالة', 'BAD_RECIPIENT');
  }

  /* one line, written into each conversation it was addressed to */
  const lineId = new mongoose.Types.ObjectId().toString();
  for (const receipt of targets) thread.append(receipt, req.user, text, lineId);
  await message.save();

  await notify.pushMany(targets.map((r) => r.user), {
    type: NOTIFICATION_TYPE.MESSAGE,
    title: `رد على ${message.subject}`,
    body: `${req.user.name}: ${text.slice(0, 100)}`,
    entity: 'Message',
    entityId: message._id,
    entityCode: message.code,
    data: { messageId: String(message._id), code: message.code },
  });

  await message.populate({ path: 'receipts.user', select: 'code name jobTitle' });
  return created(
    res,
    {
      sentTo: targets.length,
      conversations: message.receipts.map((r) => ({
        receiptId: r._id,
        user: r.user,
        ...thread.preview(r),
        thread: thread.render(r, req.user.id),
      })),
    },
    'تم إرسال الرد'
  );
});

exports.receipts = asyncHandler(async (req, res) => {
  const message = await Message.findById(req.params.id)
    .populate('receipts.user', 'code name accountNumber role')
    .lean();
  if (!message) throw ApiError.notFound('Message not found', 'MESSAGE_NOT_FOUND');

  const { page } = getPage(req);
  let rows = message.receipts;
  if (req.query.state === 'unread') rows = rows.filter((r) => !r.readAt);
  if (req.query.state === 'unanswered') rows = rows.filter((r) => !r.repliedAt);

  const start = (page - 1) * 20;
  return paginated(res, {
    items: rows.slice(start, start + 20),
    total: rows.length,
    page,
    limit: 20,
  });
});

/** DELETE /messages/:id — nobody has read it yet. */
exports.remove = asyncHandler(async (req, res) => {
  const message = await Message.findById(req.params.id);
  if (!message) throw ApiError.notFound('Message not found', 'MESSAGE_NOT_FOUND');
  if (message.receipts.some((r) => r.readAt)) {
    throw ApiError.conflict('Somebody has already read this', 'ALREADY_READ');
  }

  await message.deleteOne();
  return ok(res, null, 'Message deleted');
});
