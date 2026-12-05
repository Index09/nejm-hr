const Document = require('../models/Document');
const User = require('../models/User');
const RentalWorker = require('../models/RentalWorker');
const Setting = require('../models/Setting');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const { nextCode } = require('../utils/code');
const time = require('../utils/time');
const notify = require('../utils/notify');
const audit = require('../utils/audit');
const { CODE_PREFIX, NOTIFICATION_TYPE, ROLES, USER_STATUS } = require('../config/constants');

/** Looks up whoever the document belongs to, employee or rental worker. */
async function holderOf({ userId, workerId }) {
  if (userId) {
    const user = await User.findById(userId).select('name').lean();
    return user && { user: userId, holderName: user.name };
  }
  const worker = await RentalWorker.findById(workerId).select('name').lean();
  return worker && { worker: workerId, holderName: worker.name };
}

/** GET /documents */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = { active: true };
  if (req.query.userId) filter.user = req.query.userId;
  if (req.query.workerId) filter.worker = req.query.workerId;
  if (req.query.type) filter.type = req.query.type;
  if (req.query.all === 'true') delete filter.active;

  const result = await paginateQuery(Document, filter, {
    page,
    sort: { expiryKey: 1 },
    populate: [
      { path: 'user', select: 'code name accountNumber' },
      { path: 'worker', select: 'code name' },
    ],
  });

  const today = time.dayKey();
  result.items = result.items.map((d) => ({ ...d, daysLeft: time.daysUntil(d.expiryKey, today) }));
  return paginated(res, result);
});

/**
 * GET /documents/expiring?days=
 * The HR chase list. `days` defaults to the configured alert window, and the
 * already-expired come first because those are the ones stopping work today.
 */
exports.expiring = asyncHandler(async (req, res) => {
  const settings = await Setting.current();
  const days = Number(req.query.days) || settings.alerts.documentExpiryDays;
  const today = time.dayKey();
  const until = time.addDays(today, days);

  const docs = await Document.expiringBy(until)
    .populate('user', 'code name accountNumber role')
    .populate('worker', 'code name')
    .lean();

  const items = docs.map((d) => ({
    ...d,
    daysLeft: time.daysUntil(d.expiryKey, today),
    expired: d.expiryKey < today,
  }));

  return ok(res, {
    windowDays: days,
    until,
    expired: items.filter((i) => i.expired),
    expiringSoon: items.filter((i) => !i.expired),
    counts: {
      expired: items.filter((i) => i.expired).length,
      soon: items.filter((i) => !i.expired).length,
    },
  });
});

/**
 * POST /documents/expiring/notify
 * Turns the chase list into notifications for HR. Separate from the GET so
 * that opening the screen does not spam anyone.
 */
exports.notifyExpiring = asyncHandler(async (req, res) => {
  const settings = await Setting.current();
  const days = Number(req.body.days) || settings.alerts.documentExpiryDays;
  const until = time.addDays(time.dayKey(), days);

  const docs = await Document.expiringBy(until).lean();
  if (!docs.length) return ok(res, { notified: 0, documents: 0 }, 'Nothing is expiring');

  const hr = await User.find({
    role: { $in: [ROLES.HR, ROLES.OWNER] },
    status: USER_STATUS.ACTIVE,
  }).select('_id').lean();

  await notify.pushMany(hr.map((h) => h._id), {
    type: NOTIFICATION_TYPE.DOCUMENT_EXPIRY,
    title: `${docs.length} مستند قارب على الانتهاء`,
    body: docs.slice(0, 5).map((d) => `${d.holderName}: ${d.type} (${d.expiryKey})`).join('، '),
    entity: 'Document',
  });

  return ok(res, { notified: hr.length, documents: docs.length }, 'HR notified');
});

/** POST /documents */
exports.create = asyncHandler(async (req, res) => {
  const holder = await holderOf({ userId: req.body.userId, workerId: req.body.workerId });
  if (!holder) throw ApiError.badRequest('A valid employee or rental worker is required', 'HOLDER_NOT_FOUND');

  const document = await Document.create({
    ...holder,
    code: await nextCode(CODE_PREFIX.DOCUMENT, 4),
    type: req.body.type,
    number: req.body.number,
    issueKey: req.body.issueKey,
    expiryKey: req.body.expiryKey,
    file: req.body.file,
    note: req.body.note,
  });

  return created(res, { document }, 'Document saved');
});

/**
 * POST /documents/:id/renew
 * body: { expiryKey, number?, issueKey? }
 * Keeps the old row — the history of a man's iqama is worth having — and
 * points it at the new one, so the expiry list only ever shows the live paper.
 */
exports.renew = asyncHandler(async (req, res) => {
  const old = await Document.findById(req.params.id);
  if (!old) throw ApiError.notFound('Document not found', 'DOCUMENT_NOT_FOUND');
  if (!old.active) throw ApiError.conflict('This document was already renewed', 'ALREADY_RENEWED');

  const fresh = await Document.create({
    code: await nextCode(CODE_PREFIX.DOCUMENT, 4),
    user: old.user,
    worker: old.worker,
    holderName: old.holderName,
    type: old.type,
    number: req.body.number || old.number,
    issueKey: req.body.issueKey,
    expiryKey: req.body.expiryKey,
    file: req.body.file,
    note: req.body.note,
  });

  old.active = false;
  old.replacedBy = fresh._id;
  await old.save();

  audit.log(req, {
    action: 'document.renew',
    entity: 'Document',
    entityId: fresh._id,
    entityCode: fresh.code,
    summary: `${old.holderName} — ${old.type} renewed to ${fresh.expiryKey}`,
    before: { expiryKey: old.expiryKey },
    after: { expiryKey: fresh.expiryKey },
  });

  return created(res, { document: fresh, replaced: old.code }, 'Document renewed');
});

/** PATCH /documents/:id */
exports.update = asyncHandler(async (req, res) => {
  const document = await Document.findById(req.params.id);
  if (!document) throw ApiError.notFound('Document not found', 'DOCUMENT_NOT_FOUND');

  ['type', 'number', 'issueKey', 'expiryKey', 'file', 'note'].forEach((f) => {
    if (req.body[f] !== undefined) document[f] = req.body[f];
  });
  await document.save();
  return ok(res, { document }, 'Document updated');
});

/** DELETE /documents/:id */
exports.remove = asyncHandler(async (req, res) => {
  const document = await Document.findById(req.params.id);
  if (!document) throw ApiError.notFound('Document not found', 'DOCUMENT_NOT_FOUND');

  await document.deleteOne();
  return ok(res, null, 'Document deleted');
});
