const User = require('../models/User');
const Request = require('../models/Request');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { term, rx } = require('../utils/search');
const { ok, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const approval = require('../utils/approval');
const audit = require('../utils/audit');
const { REQUEST_STATUS } = require('../config/constants');

const POPULATE = [
  { path: 'requester', select: 'code name nameEn jobTitle role avatar' },
  { path: 'project', select: 'name nameEn' },
  { path: 'subjects', select: 'code name nameEn jobTitle avatar' },
  { path: 'steps.approver', select: 'code name nameEn role' },
];

/**
 * The list filter. Async because searching by a person's NAME cannot be
 * done against this collection alone: a request stores who asked as an
 * id, so the names are resolved to ids first and the request query is
 * then an ordinary `$in`.
 *
 * That is one extra query on a search, and worth it — "find Khalid's
 * leave" is the question people actually have, and searching a code
 * like LV-2026-0001 answers it only for whoever already knows it.
 */
async function buildFilter(query) {
  const filter = {};
  if (query.type) filter.type = { $in: String(query.type).split(',') };
  if (query.status) filter.status = { $in: String(query.status).split(',') };
  if (query.requester) filter.requester = query.requester;
  if (query.subject) filter.subjects = query.subject;
  if (query.project) filter.project = query.project;

  const text = term(query);
  if (text) {
    const matcher = rx(text);
    const people = await User.find({ $or: [{ name: matcher }, { nameEn: matcher }, { code: matcher }] })
      .select('_id')
      .lean();
    const ids = people.map((p) => p._id);

    filter.$or = [
      { code: matcher },
      { title: matcher },
      { summary: matcher },
      ...(ids.length ? [{ requester: { $in: ids } }, { subjects: { $in: ids } }] : []),
    ];
  }
  return filter;
}

/** GET /requests — the admin view across every type. */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);

  const result = await paginateQuery(Request, await buildFilter(req.query), {
    page,
    sort: { createdAt: -1 },
    populate: POPULATE,
  });

  const counts = await Request.aggregate([
    { $group: { _id: { type: '$type', status: '$status' }, n: { $sum: 1 } } },
  ]);
  const byType = {};
  counts.forEach((c) => {
    byType[c._id.type] = byType[c._id.type] || {};
    byType[c._id.type][c._id.status] = c.n;
  });

  return paginated(res, result, 'OK', { byType });
});

/**
 * GET /requests/inbox
 * Everything waiting on the signed-in person's signature — "موافقاتي".
 * Oldest first: what has waited longest comes up first.
 */
exports.inbox = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = Request.waitingFor(req.user);
  if (req.query.type) filter.type = { $in: String(req.query.type).split(',') };

  const result = await paginateQuery(Request, filter, {
    page,
    sort: { createdAt: 1 },
    populate: POPULATE,
  });

  return paginated(res, result);
});

/** GET /requests/inbox/count — the sidebar badge. */
exports.inboxCount = asyncHandler(async (req, res) => {
  const pending = await Request.countDocuments(Request.waitingFor(req.user));
  return ok(res, { pending });
});

/** GET /requests/history — everything this person has already decided. */
exports.history = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const result = await paginateQuery(
    Request,
    { status: { $ne: REQUEST_STATUS.PENDING }, 'steps.actedBy': req.user.id },
    { page, sort: { decidedAt: -1 }, populate: POPULATE }
  );
  return paginated(res, result);
});

/** GET /requests/:id */
exports.get = asyncHandler(async (req, res) => {
  const request = await Request.findById(req.params.id)
    .populate(POPULATE)
    .populate('steps.actedBy', 'code name nameEn role');
  if (!request) throw ApiError.notFound('Request not found', 'REQUEST_NOT_FOUND');

  return ok(res, { request, canAct: request.canAct(req.user), pendingStep: request.pendingStep });
});

/**
 * POST /requests/:id/approve — body: { note? }
 * The last signature runs the type handler, which is where the request
 * actually changes attendance / creates a leave / binds a device.
 */
exports.approve = asyncHandler(async (req, res) => {
  const request = await Request.findById(req.params.id);
  if (!request) throw ApiError.notFound('Request not found', 'REQUEST_NOT_FOUND');

  const { request: updated, finished, result } = await approval.approve(
    request,
    req.user,
    req.body.note || ''
  );

  audit.log(req, {
    action: 'request.approve',
    entity: 'Request',
    entityCode: updated.code,
    summary: finished
      ? `${updated.code} fully approved`
      : `${updated.code} signed, step ${updated.currentStep} of ${updated.steps.length}`,
  });

  await updated.populate(POPULATE);
  return ok(
    res,
    { request: updated, finished, applied: result || null },
    finished ? 'Request approved' : 'Signed, moved to the next approver'
  );
});

/** POST /requests/:id/reject — body: { note } */
exports.reject = asyncHandler(async (req, res) => {
  const request = await Request.findById(req.params.id);
  if (!request) throw ApiError.notFound('Request not found', 'REQUEST_NOT_FOUND');

  const { request: updated } = await approval.reject(request, req.user, req.body.note);

  audit.log(req, {
    action: 'request.reject',
    entity: 'Request',
    entityCode: updated.code,
    summary: `${updated.code} rejected: ${req.body.note}`,
  });

  await updated.populate(POPULATE);
  return ok(res, { request: updated }, 'Request rejected');
});
