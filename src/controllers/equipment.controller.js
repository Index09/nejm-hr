const Equipment = require('../models/Equipment');
const Project = require('../models/Project');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const { nextCode } = require('../utils/code');
const time = require('../utils/time');
const audit = require('../utils/audit');
const { CODE_PREFIX, EQUIPMENT_STATUS } = require('../config/constants');

/** GET /equipment */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = {};
  if (req.query.status) filter.status = req.query.status;
  if (req.query.type) filter.type = req.query.type;
  if (req.query.project) filter.project = req.query.project;
  if (req.query.search) {
    const rx = new RegExp(String(req.query.search).trim(), 'i');
    filter.$or = [{ name: rx }, { nameEn: rx }, { code: rx }, { plate: rx }];
  }

  const result = await paginateQuery(Equipment, filter, {
    page,
    sort: { code: 1 },
    select: '-assignments',
    populate: { path: 'project', select: 'code name' },
  });

  const counts = await Equipment.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]);
  return paginated(res, result, 'OK', {
    byStatus: Object.fromEntries(counts.map((c) => [c._id, c.n])),
  });
});

/** GET /equipment/:id — the machine and everywhere it has been. */
exports.get = asyncHandler(async (req, res) => {
  const item = await Equipment.findById(req.params.id)
    .populate('project', 'code name')
    .populate('assignments.project', 'code name');
  if (!item) throw ApiError.notFound('Equipment not found', 'EQUIPMENT_NOT_FOUND');

  const closed = item.assignments.filter((a) => a.toKey);
  return ok(res, {
    equipment: item,
    current: item.current,
    usage: {
      stays: item.assignments.length,
      daysOnSite: closed.reduce((n, a) => n + time.daysBetween(a.fromKey, a.toKey), 0),
      cost: closed.reduce((n, a) => n + time.daysBetween(a.fromKey, a.toKey) * a.dailyRate, 0),
    },
  });
});

/** POST /equipment */
exports.create = asyncHandler(async (req, res) => {
  const item = await Equipment.create({
    ...req.body,
    code: await nextCode(CODE_PREFIX.EQUIPMENT, 2),
    status: EQUIPMENT_STATUS.FREE,
    project: undefined,
    assignments: [],
  });
  return created(res, { equipment: item }, 'Equipment added');
});

/** PATCH /equipment/:id — details only; where it is comes from assign/release. */
exports.update = asyncHandler(async (req, res) => {
  const item = await Equipment.findById(req.params.id);
  if (!item) throw ApiError.notFound('Equipment not found', 'EQUIPMENT_NOT_FOUND');

  ['name', 'nameEn', 'type', 'plate', 'serial', 'dailyRate', 'active', 'note'].forEach((f) => {
    if (req.body[f] !== undefined) item[f] = req.body[f];
  });
  await item.save();
  return ok(res, { equipment: item }, 'Equipment updated');
});

/**
 * POST /equipment/:id/assign
 * body: { projectId, fromKey?, dailyRate? }
 * Sending a machine to a new site closes the stay it is on, so the log never
 * shows one machine in two places.
 */
exports.assign = asyncHandler(async (req, res) => {
  const item = await Equipment.findById(req.params.id);
  if (!item) throw ApiError.notFound('Equipment not found', 'EQUIPMENT_NOT_FOUND');
  if (item.status === EQUIPMENT_STATUS.MAINTENANCE) {
    throw ApiError.conflict('This machine is in maintenance', 'IN_MAINTENANCE');
  }

  const project = await Project.findById(req.body.projectId).select('name');
  if (!project) throw ApiError.badRequest('A valid site is required', 'PROJECT_NOT_FOUND');

  const fromKey = req.body.fromKey || time.dayKey();
  const open = item.current;
  if (open) {
    if (String(open.project) === String(project._id)) {
      throw ApiError.conflict('It is already on this site', 'ALREADY_THERE');
    }
    open.toKey = fromKey;
  }

  item.assignments.push({
    project: project._id,
    projectName: project.name,
    fromKey,
    dailyRate: req.body.dailyRate ?? item.dailyRate,
    by: req.user.id,
    note: req.body.note,
  });
  item.project = project._id;
  item.status = EQUIPMENT_STATUS.BUSY;
  await item.save();

  audit.log(req, {
    action: 'equipment.assign',
    entity: 'Equipment',
    entityId: item._id,
    entityCode: item.code,
    summary: `${item.name} sent to ${project.name} from ${fromKey}`,
  });

  return ok(res, { equipment: item, current: item.current }, 'Equipment assigned');
});

/**
 * POST /equipment/:id/release
 * body: { toKey?, maintenance? }
 */
exports.release = asyncHandler(async (req, res) => {
  const item = await Equipment.findById(req.params.id);
  if (!item) throw ApiError.notFound('Equipment not found', 'EQUIPMENT_NOT_FOUND');

  const open = item.current;
  if (!open) throw ApiError.conflict('It is not on any site', 'NOT_ASSIGNED');

  const toKey = req.body.toKey || time.dayKey();
  if (toKey < open.fromKey) throw ApiError.badRequest('toKey is before it arrived', 'BAD_RANGE');

  open.toKey = toKey;
  item.project = undefined;
  item.status = req.body.maintenance ? EQUIPMENT_STATUS.MAINTENANCE : EQUIPMENT_STATUS.FREE;
  await item.save();

  const days = time.daysBetween(open.fromKey, toKey);
  audit.log(req, {
    action: 'equipment.release',
    entity: 'Equipment',
    entityId: item._id,
    entityCode: item.code,
    summary: `${item.name} released from ${open.projectName} after ${days} day(s)`,
  });

  return ok(
    res,
    { equipment: item, stay: { ...open.toObject(), days, cost: days * open.dailyRate } },
    'Equipment released'
  );
});

/** DELETE /equipment/:id — not while it is still on a site. */
exports.remove = asyncHandler(async (req, res) => {
  const item = await Equipment.findById(req.params.id);
  if (!item) throw ApiError.notFound('Equipment not found', 'EQUIPMENT_NOT_FOUND');
  if (item.current) throw ApiError.conflict('Release it from its site first', 'STILL_ASSIGNED');

  await item.deleteOne();
  return ok(res, null, 'Equipment deleted');
});
