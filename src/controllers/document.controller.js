const Document = require('../models/Document');
const User = require('../models/User');
const RentalWorker = require('../models/RentalWorker');
const Setting = require('../models/Setting');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { textFilter } = require('../utils/search');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const { nextCode } = require('../utils/code');
const time = require('../utils/time');
const storage = require('../utils/storage');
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
  /* `holderName` is frozen onto the document when it is filed, so a man
     who has since left is still findable by the name on his papers. */
  const search = textFilter(req.query, ['holderName', 'number', 'type', 'note']);
  if (search) Object.assign(filter, search);

  const result = await paginateQuery(Document, filter, {
    page,
    sort: { expiryKey: 1 },
    populate: [
      { path: 'user', select: 'code name accountNumber' },
      { path: 'worker', select: 'code name' },
    ],
  });

  const today = time.dayKey();
  result.items = result.items.map((d) => ({
    ...present(d),
    daysLeft: time.daysUntil(d.expiryKey, today),
  }));
  return paginated(res, result);
});

/**
 * GET /documents/:id — one document, with its holder.
 *
 * `daysLeft` is computed here rather than stored, the same as in the
 * list: a stored countdown is wrong by one every midnight.
 */
exports.get = asyncHandler(async (req, res) => {
  const document = await Document.findById(req.params.id)
    .populate('user', 'code name accountNumber job status')
    .populate('worker', 'code name status')
    .lean();
  if (!document) throw ApiError.notFound('Document not found', 'DOCUMENT_NOT_FOUND');

  return ok(res, {
    document: { ...present(document), daysLeft: time.daysUntil(document.expiryKey, time.dayKey()) },
  });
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
/**
 * The paper itself, however it arrived.
 *
 * Three shapes reach this, and all three have to keep working:
 *
 *   multipart        the file is really attached — `req.file` — and is
 *                    written to storage here
 *   { url, name }    already uploaded through POST /uploads, which is
 *                    what the dashboard has always done
 *   a bare string    a url on its own, or the JSON object as text, which
 *                    is what a form-data field named `file` looks like
 *                    when somebody types the old body into the new form
 *
 * Returning `undefined` rather than null matters on update: undefined
 * leaves the stored file alone, where null would wipe it.
 */
async function fileFrom(req) {
  if (req.file) {
    /* saveUpload checks the type and the size, and writes to BunnyCDN or
       to the uploads volume depending on what is configured — this is
       the same path POST /uploads takes, so nothing new is on disk. */
    const saved = await storage.saveUpload(req.file, 'documents');
    return {
      key: saved.key,
      url: saved.url,
      /* what the man called it, not the random name it is stored under */
      name: String(req.body.fileName || req.file.originalname || '').trim() || undefined,
    };
  }

  const given = req.body.file;
  if (given === undefined || given === null || given === '') return undefined;

  if (typeof given === 'string') {
    const text = given.trim();
    if (!text) return undefined;
    if (text.startsWith('{')) {
      try { return JSON.parse(text); } catch { /* not JSON — treat it as a url */ }
    }
    return { url: text, name: String(req.body.fileName || '').trim() || undefined };
  }
  return given;
}

/**
 * Throw away a stored file, but only when nothing else points at it.
 *
 * A renewal can legitimately carry the same url forward, and two rows
 * sharing one file is not a reason for the first delete to break the
 * second. Checking is one query and saves a dead link nobody would
 * notice until they went looking for the paper.
 */
async function dropFile(file, exceptId) {
  if (!file?.key) return;
  const others = await Document.countDocuments({
    'file.key': file.key,
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
  });
  if (!others) storage.remove(file.key);
}

/**
 * One document, with the file spelled out.
 *
 * `file` is ALWAYS present and `file.url` is always a string or null,
 * even when no scan was ever attached. Mongoose leaves the whole field
 * off when it is empty, and a client reading `document.file.url` on
 * that gets a TypeError rather than a blank — so every screen would
 * have to guard it, and sooner or later one of them would not.
 *
 * `hasFile` is the honest answer to the question people actually ask,
 * which is whether the paper is on file at all.
 */
function present(doc) {
  const d = doc?.toObject ? doc.toObject() : doc;
  if (!d) return d;
  const file = d.file && (d.file.url || d.file.key) ? d.file : null;
  return {
    ...d,
    file: {
      url: file?.url || null,
      name: file?.name || null,
      key: file?.key || null,
    },
    hasFile: Boolean(file),
  };
}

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
    file: await fileFrom(req),
    note: req.body.note,
  });

  /*
   * The message changes when nothing was attached.
   *
   * A form-data request whose file picker was left empty looks exactly
   * like one that never meant to send a file, and both used to come
   * back as a flat "Document saved" with a 201 — so a scan that failed
   * to attach was indistinguishable from success until somebody went
   * looking for the paper months later.
   */
  return created(
    res,
    { document: present(document) },
    document.file?.url ? 'تم حفظ الوثيقة مع المرفق' : 'تم حفظ الوثيقة بدون مرفق'
  );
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
    /* a renewal with no new scan keeps pointing at the old one, which is
       better than a fresh row with no paper behind it */
    file: (await fileFrom(req)) || old.file,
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

  return created(res, { document: present(fresh), replaced: old.code }, 'Document renewed');
});

/** PATCH /documents/:id */
exports.update = asyncHandler(async (req, res) => {
  const document = await Document.findById(req.params.id);
  if (!document) throw ApiError.notFound('Document not found', 'DOCUMENT_NOT_FOUND');

  ['type', 'number', 'issueKey', 'expiryKey', 'note'].forEach((f) => {
    if (req.body[f] !== undefined) document[f] = req.body[f];
  });

  /* a new scan replaces the old one, and the old one goes — otherwise
     every correction leaves a file on the disk that nothing can reach */
  const replacement = await fileFrom(req);
  if (replacement) {
    const previous = document.file?.toObject ? document.file.toObject() : document.file;
    document.file = replacement;
    await document.save();
    if (previous?.key !== replacement.key) await dropFile(previous, document._id);
    return ok(res, { document: present(document) }, 'Document updated');
  }

  await document.save();
  return ok(res, { document: present(document) }, 'Document updated');
});

/** DELETE /documents/:id */
exports.remove = asyncHandler(async (req, res) => {
  const document = await Document.findById(req.params.id);
  if (!document) throw ApiError.notFound('Document not found', 'DOCUMENT_NOT_FOUND');

  const file = document.file?.toObject ? document.file.toObject() : document.file;
  await document.deleteOne();
  /* after the row, so a failed delete never strands a document whose
     paper has already gone */
  await dropFile(file, document._id);

  return ok(res, null, 'Document deleted');
});
