const Project = require('../models/Project');
const User = require('../models/User');
const Attendance = require('../models/Attendance');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const { nextCode } = require('../utils/code');
const { readPoint, checkRange } = require('../utils/geo');
const { dayKey } = require('../utils/time');
const audit = require('../utils/audit');
const { USER_STATUS, CODE_PREFIX } = require('../config/constants');

/** GET /projects */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = {};
  if (req.query.search) {
    const rx = new RegExp(String(req.query.search).trim(), 'i');
    filter.$or = [{ name: rx }, { nameEn: rx }, { fullName: rx }, { area: rx }, { code: rx }];
  }
  if (req.query.active !== undefined) filter.active = req.query.active === 'true';

  const result = await paginateQuery(Project, filter, {
    /* 50, not the usual 20: there are a few dozen sites at most and the
       screen draws them as cards, so paging them is friction for nothing */
    limit: 50,
    page,
    sort: { createdAt: 1 },
    populate: { path: 'manager', select: 'code name nameEn' },
  });

  // headcount per site, in one query
  const counts = await User.aggregate([
    { $match: { status: { $ne: USER_STATUS.SUSPENDED } } },
    { $unwind: '$projects' },
    { $group: { _id: '$projects', n: { $sum: 1 } } },
  ]);
  const byProject = Object.fromEntries(counts.map((c) => [String(c._id), c.n]));
  result.items = result.items.map((p) => ({ ...p, employeeCount: byProject[String(p._id)] || 0 }));

  return paginated(res, result);
});

/** GET /projects/:id */
exports.get = asyncHandler(async (req, res) => {
  const project = await Project.findById(req.params.id)
    .populate('manager', 'code name nameEn role')
    .populate('allowedUsers', 'code name nameEn');
  if (!project) throw ApiError.notFound('Site not found', 'PROJECT_NOT_FOUND');

  /*
   * The men on this site come back with it.
   *
   * The screen that opens a site always wants both, and fetching them apart
   * meant two round trips and a moment where the header said 30 employees
   * while the list below it was still empty.
   *
   * Capped, because a site is not guaranteed to be small: past the cap the
   * list is cut and `users.truncated` says so, with GET /projects/:id/employees
   * there to page through the rest. A silently short list would read as a
   * site that has lost half its men.
   */
  const USER_CAP = 200;

  const [employeeCount, todayPresent, staff, todayRows] = await Promise.all([
    User.countDocuments({ projects: project._id, status: { $ne: USER_STATUS.SUSPENDED } }),
    Attendance.countDocuments({
      project: project._id,
      dayKey: dayKey(),
      'checkIn.at': { $ne: null },
    }),
    User.find({ projects: project._id })
      .select('code name nameEn accountNumber jobTitle department role status shift avatar')
      .populate('shift', 'name type')
      .sort({ name: 1 })
      .limit(USER_CAP + 1)
      .lean(),
    /* so each man carries whether he is in today, which is the first thing
       anybody opening a site wants to know */
    Attendance.find({ project: project._id, dayKey: dayKey() })
      .select('user status checkIn.at checkOut.at lateMinutes')
      .lean(),
  ]);

  const todayBy = Object.fromEntries(todayRows.map((r) => [String(r.user), r]));
  const truncated = staff.length > USER_CAP;
  const items = (truncated ? staff.slice(0, USER_CAP) : staff).map((u) => {
    const row = todayBy[String(u._id)];
    return {
      ...u,
      avatar: u.avatar?.url || null,
      today: row
        ? {
          status: row.status,
          checkInAt: row.checkIn?.at || null,
          checkOutAt: row.checkOut?.at || null,
          lateMinutes: row.lateMinutes || 0,
        }
        : null,
    };
  });

  return ok(res, {
    project,
    stats: { employeeCount, todayPresent },
    users: {
      items,
      /* every man on the site, suspended included — `employeeCount` above
         counts only the active ones, and two different numbers on one
         screen need to say which is which */
      total: staff.length > USER_CAP ? await User.countDocuments({ projects: project._id }) : staff.length,
      shown: items.length,
      truncated,
    },
  });
});

/** POST /projects */
exports.create = asyncHandler(async (req, res) => {
  const { name, location, radius } = req.body;
  if (!location || typeof location.lat !== 'number' || typeof location.lng !== 'number') {
    throw ApiError.badRequest('location.lat and location.lng are required', 'BAD_LOCATION');
  }
  if (await Project.findOne({ name })) throw ApiError.conflict('A site with this name exists', 'PROJECT_EXISTS');

  const project = await Project.create({
    ...req.body,
    code: req.body.code || (await nextCode(CODE_PREFIX.PROJECT, 2)),
    radius: radius || 150,
  });

  audit.log(req, {
    action: 'project.create',
    entity: 'Project',
    entityId: project._id,
    entityCode: project.code,
    summary: `Site ${project.name} created (range ${project.radius} m)`,
  });

  return created(res, { project }, 'Site created');
});

/** PATCH /projects/:id */
exports.update = asyncHandler(async (req, res) => {
  const project = await Project.findById(req.params.id);
  if (!project) throw ApiError.notFound('Site not found', 'PROJECT_NOT_FOUND');

  const before = project.toObject();
  ['name', 'nameEn', 'fullName', 'area', 'description', 'radius', 'locked',
   'allowedUsers', 'manager', 'startDate', 'endDate', 'active'].forEach((f) => {
    if (req.body[f] !== undefined) project[f] = req.body[f];
  });
  if (req.body.location) {
    project.location = { lat: req.body.location.lat, lng: req.body.location.lng };
  }
  await project.save();

  audit.log(req, {
    action: 'project.update',
    entity: 'Project',
    entityId: project._id,
    entityCode: project.code,
    summary: `Site ${project.name} updated`,
    before,
    after: project.toObject(),
  });

  return ok(res, { project }, 'Site updated');
});

/**
 * PATCH /projects/:id/geofence
 * body: { lat, lng, radius }
 * Separated because moving the fence changes who can punch tomorrow.
 */
exports.setGeofence = asyncHandler(async (req, res) => {
  const project = await Project.findById(req.params.id);
  if (!project) throw ApiError.notFound('Site not found', 'PROJECT_NOT_FOUND');

  const point = readPoint(req.body);
  if (!point) throw ApiError.badRequest('lat and lng are required', 'BAD_LOCATION');

  const before = { location: project.location, radius: project.radius };
  project.location = { lat: point.lat, lng: point.lng };
  if (req.body.radius !== undefined) project.radius = Number(req.body.radius);
  await project.save();

  audit.log(req, {
    action: 'project.geofence',
    entity: 'Project',
    entityId: project._id,
    entityCode: project.code,
    summary: `Range of ${project.name} set to ${project.radius} m`,
    before,
    after: { location: project.location, radius: project.radius },
  });

  return ok(res, { project }, 'Attendance range updated');
});

/** GET /projects/:id/employees */
exports.employees = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const project = await Project.findById(req.params.id);
  if (!project) throw ApiError.notFound('Site not found', 'PROJECT_NOT_FOUND');

  const result = await paginateQuery(
    User,
    { projects: project._id },
    {
      page,
      sort: { name: 1 },
      select: 'code name nameEn accountNumber jobTitle role status shift avatar',
      populate: { path: 'shift', select: 'name type' },
    }
  );
  return paginated(res, result);
});

/**
 * POST /projects/:id/check-location
 * body: { lat, lng }
 * Lets the dashboard (and the mobile sites screen) test a point against the
 * fence without creating anything.
 */
exports.checkLocation = asyncHandler(async (req, res) => {
  const project = await Project.findById(req.params.id);
  if (!project) throw ApiError.notFound('Site not found', 'PROJECT_NOT_FOUND');

  const point = readPoint(req.body);
  if (!point) throw ApiError.badRequest('lat and lng are required', 'BAD_LOCATION');

  const result = checkRange(point, project);
  return ok(res, {
    inside: result.inside,
    distance: result.distance,
    radius: result.radius,
    project: { id: project._id, name: project.name },
  });
});

/** DELETE /projects/:id — refused while employees are still attached. */
exports.remove = asyncHandler(async (req, res) => {
  const project = await Project.findById(req.params.id);
  if (!project) throw ApiError.notFound('Site not found', 'PROJECT_NOT_FOUND');

  const assigned = await User.countDocuments({ projects: project._id });
  if (assigned && req.query.force !== 'true') {
    throw ApiError.conflict(
      `${assigned} employee(s) are still assigned to this site`,
      'PROJECT_IN_USE'
    );
  }

  await User.updateMany({ projects: project._id }, { $pull: { projects: project._id } });
  await project.deleteOne();

  audit.log(req, {
    action: 'project.delete',
    entity: 'Project',
    entityCode: project.code,
    summary: `Site ${project.name} deleted`,
  });

  return ok(res, null, 'Site deleted');
});
