const { Types } = require('mongoose');
const Equipment = require('../models/Equipment');
const Project = require('../models/Project');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const { nextCode } = require('../utils/code');
const time = require('../utils/time');
const audit = require('../utils/audit');
const { CODE_PREFIX, EQUIPMENT_STATUS, PAGE_SIZE } = require('../config/constants');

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
/**
 * GET /equipment/movements — the engineer entries tab.
 *
 * Every stay every machine has had, newest first, flattened across the
 * whole yard. `GET /equipment/:id` already tells you one machine's
 * history; this answers the other question, the one the office actually
 * asks on a Sunday morning: what did the engineers record this week?
 *
 * It reads the assignment log rather than the audit trail because the
 * log is the record the invoice is built from. An audit line can be
 * written and still describe nothing that was billed.
 *
 * `open: 'true'` narrows it to machines still standing on a site.
 */
exports.movements = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const match = {};
  /* An aggregation does no casting of its own: a plain string never
     matches an ObjectId, and a malformed one throws. Both are the
     caller's mistake, so both are told so rather than returning an
     empty list that looks like an answer. */
  const asId = (value, field) => {
    if (!Types.ObjectId.isValid(value)) {
      throw ApiError.badRequest(`${field} is not a valid id`, 'BAD_ID');
    }
    return new Types.ObjectId(String(value));
  };
  if (req.query.projectId) match['assignments.project'] = asId(req.query.projectId, 'projectId');
  if (req.query.by) match['assignments.by'] = asId(req.query.by, 'by');
  if (req.query.from) match['assignments.fromKey'] = { $gte: String(req.query.from) };
  if (req.query.to) {
    match['assignments.fromKey'] = { ...(match['assignments.fromKey'] || {}), $lte: String(req.query.to) };
  }
  if (req.query.open === 'true') match['assignments.toKey'] = { $in: [null, ''] };

  const pipeline = [
    { $match: { assignments: { $ne: [] } } },
    { $unwind: '$assignments' },
    ...(Object.keys(match).length ? [{ $match: match }] : []),
    { $sort: { 'assignments.fromAt': -1, 'assignments.fromKey': -1, _id: -1 } },
  ];

  const [countRow] = await Equipment.aggregate([...pipeline, { $count: 'total' }]);
  const total = countRow?.total || 0;

  const rows = await Equipment.aggregate([
    ...pipeline,
    { $skip: (page - 1) * PAGE_SIZE },
    { $limit: PAGE_SIZE },
    {
      $lookup: { from: 'users', localField: 'assignments.by', foreignField: '_id', as: 'who' },
    },
  ]);

  const items = rows.map((r) => {
    const a = r.assignments;
    const who = r.who?.[0];
    const days = time.daysBetween(a.fromKey, a.toKey || time.dayKey());
    return {
      equipmentId: r._id,
      code: r.code,
      name: r.name,
      type: r.type,
      projectId: a.project,
      projectName: a.projectName,
      from: a.fromKey,
      fromAt: a.fromAt || null,
      fromTime: a.fromAt ? time.minutesToHHmm(time.minutesOfDay(a.fromAt)) : null,
      to: a.toKey || null,
      toAt: a.toAt || null,
      toTime: a.toAt ? time.minutesToHHmm(time.minutesOfDay(a.toAt)) : null,
      open: !a.toKey,
      days,
      dailyRate: a.dailyRate,
      cost: days * (a.dailyRate || 0),
      by: who ? { id: who._id, code: who.code, name: who.name } : null,
      note: a.note || null,
    };
  });

  return paginated(
    res,
    { items, total, page, limit: PAGE_SIZE },
    'OK',
    { open: items.filter((i) => i.open).length }
  );
});

exports.assign = asyncHandler(async (req, res) => {
  const item = await Equipment.findById(req.params.id);
  if (!item) throw ApiError.notFound('Equipment not found', 'EQUIPMENT_NOT_FOUND');
  if (item.status === EQUIPMENT_STATUS.MAINTENANCE) {
    throw ApiError.conflict('This machine is in maintenance', 'IN_MAINTENANCE');
  }

  const project = await Project.findById(req.body.projectId).select('name');
  if (!project) throw ApiError.badRequest('A valid site is required', 'PROJECT_NOT_FOUND');

  /* The same shapes the phone sends, on purpose: both clients write into
     one assignment log, and a log where half the rows carry an hour and
     the other half carry a different field is not a log. */
  const { key: fromKey, at: fromAt } = time.stampFrom({
    at: req.body.fromAt,
    day: req.body.fromKey || req.body.from,
    hhmm: req.body.fromTime || req.body.time,
  });

  const open = item.current;
  if (open) {
    if (String(open.project) === String(project._id)) {
      throw ApiError.conflict('It is already on this site', 'ALREADY_THERE');
    }
    if (fromAt && open.fromAt && fromAt < open.fromAt) {
      throw ApiError.badRequest('It cannot leave before it arrived', 'BAD_RANGE');
    }
    open.toKey = fromKey;
    if (fromAt) open.toAt = fromAt;
  }

  item.assignments.push({
    project: project._id,
    projectName: project.name,
    fromKey,
    ...(fromAt ? { fromAt } : {}),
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

  const { key: toKey, at: toAt } = time.stampFrom({
    at: req.body.toAt,
    day: req.body.toKey || req.body.to,
    hhmm: req.body.toTime || req.body.time,
  });
  if (toKey < open.fromKey) throw ApiError.badRequest('toKey is before it arrived', 'BAD_RANGE');
  if (toAt && open.fromAt && toAt < open.fromAt) {
    throw ApiError.badRequest('It cannot be released before the hour it arrived', 'BAD_RANGE');
  }

  open.toKey = toKey;
  if (toAt) open.toAt = toAt;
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
    {
      equipment: item,
      stay: {
        ...open.toObject(),
        days,
        /* hours only when both ends were timed; the cost is still the days,
           because a part day on site is a day on the rate */
        hours: toAt && open.fromAt
          ? Math.round(((toAt - open.fromAt) / 3600000) * 10) / 10
          : null,
        cost: days * open.dailyRate,
      },
    },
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
