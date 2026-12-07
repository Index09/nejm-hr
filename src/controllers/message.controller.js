const Message = require('../models/Message');
const User = require('../models/User');
const Project = require('../models/Project');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const { nextCode } = require('../utils/code');
const notify = require('../utils/notify');
const audit = require('../utils/audit');
const {
  CODE_PREFIX,
  MESSAGE_TARGET,
  NOTIFICATION_TYPE,
  USER_STATUS,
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

  const users = await User.find({ ...live, _id: { $in: to } }).select('_id').lean();
  if (!users.length) throw ApiError.badRequest('Nobody on the list can receive this', 'NO_RECIPIENTS');
  return { users, label: `${users.length} شخص` };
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
exports.get = asyncHandler(async (req, res) => {
  const message = await Message.findById(req.params.id)
    .populate('receipts.user', 'code name accountNumber jobTitle')
    .populate('project', 'code name')
    .populate('from', 'code name');
  if (!message) throw ApiError.notFound('Message not found', 'MESSAGE_NOT_FOUND');

  return ok(res, {
    message,
    stats: message.stats,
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
    to: req.body.to,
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
    needReply: Boolean(req.body.needReply),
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
    { message, sentTo: audience.users.length, label: audience.label },
    `Sent to ${audience.users.length} people`
  );
});

/** GET /messages/:id/receipts — the read/reply grid, paginated. */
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
