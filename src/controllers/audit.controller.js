const AuditLog = require('../models/AuditLog');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');

/**
 * The trail is written by every controller through utils/audit.js. These two
 * handlers are the only way to read it back — nothing edits or deletes it, so
 * there is no update or remove here on purpose.
 */

/**
 * GET /audit
 * ?actor= &action= &entity= &entityId= &from= &to= &search=
 * `search` matches the summary or the entity code, which is how somebody looks
 * for "what happened to EMP-1042" without knowing the action names.
 */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const { actor, action, entity, entityId, from, to, search } = req.query;

  const filter = {};
  if (actor) filter.actor = actor;
  if (action) filter.action = { $in: String(action).split(',') };
  if (entity) filter.entity = entity;
  if (entityId) filter.entityId = entityId;
  if (from || to) {
    filter.createdAt = {};
    if (from) filter.createdAt.$gte = new Date(from);
    if (to) filter.createdAt.$lte = new Date(`${to}T23:59:59.999Z`);
  }
  if (search) {
    const rx = new RegExp(String(search).trim(), 'i');
    filter.$or = [{ summary: rx }, { entityCode: rx }, { actorName: rx }];
  }

  const result = await paginateQuery(AuditLog, filter, {
    page,
    sort: { createdAt: -1 },
    select: '-before -after',   // the diff is big; it belongs on the one entry
  });

  return paginated(res, result);
});

/** GET /audit/:id — one entry with the before/after the list leaves out. */
exports.get = asyncHandler(async (req, res) => {
  const entry = await AuditLog.findById(req.params.id).lean();
  if (!entry) throw ApiError.notFound('Entry not found', 'AUDIT_NOT_FOUND');
  return ok(res, { entry });
});
