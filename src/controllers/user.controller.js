const User = require('../models/User');
const Role = require('../models/Role');
const Project = require('../models/Project');
const Shift = require('../models/Shift');
const ApiError = require('../utils/ApiError');
const storage = require('../utils/storage');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const { nextCode } = require('../utils/code');
const emailUtil = require('../utils/email');
const audit = require('../utils/audit');
const fieldRules = require('../utils/fieldRules');
const env = require('../config/env');
const { USER_FIELDS, FIELD_GROUPS } = require('../config/userFields');
const { toId } = require('../utils/search');
const {
  CODE_PREFIX,
  USER_STATUS,
  ROLE_VALUES,
  DEVICE_STATUS,
} = require('../config/constants');

/** How a status change reads in the staff file. */
const STATUS_WORD = {
  [USER_STATUS.SUSPENDED]: 'إيقاف عن العمل',
  [USER_STATUS.ON_LEAVE]: 'إجازة',
  [USER_STATUS.ACTIVE]: 'عودة للعمل',
};

const LIST_FIELDS =
  'code name nameEn accountNumber email phone role jobTitle department nationality ' +
  'status salary payType projects shift hireDate avatar iqamaNumber nationalId hasPassport device';

/** Turns the query string into a mongo filter. */
function buildFilter(query) {
  const filter = {};

  if (query.search) {
    const rx = new RegExp(String(query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [
      { name: rx },
      { nameEn: rx },
      { code: rx },
      { accountNumber: rx },
      { email: rx },
      { phone: rx },
      { iqamaNumber: rx },
      { nationalId: rx },
      { jobTitle: rx },
    ];
  }

  if (query.role) filter.role = { $in: String(query.role).split(',') };
  if (query.status) filter.status = { $in: String(query.status).split(',') };
  /* cast: this filter feeds the status counters aggregate below, and
     aggregates don't cast ids — see toId in utils/search */
  if (query.project) filter.projects = toId(query.project);
  if (query.shift) filter.shift = toId(query.shift);
  if (query.department) filter.department = query.department;
  if (query.payType) filter.payType = query.payType;
  if (query.noShift === 'true') filter.shift = { $exists: false };
  if (query.noProject === 'true') filter.projects = { $size: 0 };

  return filter;
}

/**
 * GET /users
 * Paginated at a fixed 20 per page. Supports search + role/status/project/shift
 * filters, and returns the status counters the dashboard header shows.
 */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = buildFilter(req.query);
  const levels = await fieldRules.levelsFor(req.user);

  const result = await paginateQuery(User, filter, {
    page,
    sort: { createdAt: -1 },
    select: LIST_FIELDS,
    populate: [
      { path: 'projects', select: 'name nameEn' },
      { path: 'shift', select: 'name type' },
    ],
  });

  const counters = await User.aggregate([
    { $match: filter },
    { $group: { _id: '$status', n: { $sum: 1 } } },
  ]);

  /* the rules are per caller, so the columns are taken off here rather than
     in the query — one `select` cannot serve two HR men with different rules */
  result.items = fieldRules.redactList(result.items, levels);

  return paginated(res, result, 'OK', {
    counters: {
      total: result.total,
      active: counters.find((c) => c._id === USER_STATUS.ACTIVE)?.n || 0,
      onLeave: counters.find((c) => c._id === USER_STATUS.ON_LEAVE)?.n || 0,
      suspended: counters.find((c) => c._id === USER_STATUS.SUSPENDED)?.n || 0,
    },
    /* so the table knows which columns to draw, rather than guessing from
       the first row — a null salary and a hidden salary look the same */
    fields: { hidden: fieldRules.hiddenFrom(levels), writable: fieldRules.writableBy(levels) },
  });
});

/** GET /users/:id */
exports.get = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id)
    .populate('projects', 'name nameEn area radius location locked')
    .populate('shift')
    .populate('directManager', 'code name nameEn role');
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  const levels = await fieldRules.levelsFor(req.user);
  const role = await Role.findOne({ key: user.role }).lean();
  return ok(res, {
    user: fieldRules.redact(user.toPublic(), levels),
    role,
    /* the form draws its inputs from this: hidden fields are not rendered,
       `read` ones are rendered disabled */
    fields: { levels, hidden: fieldRules.hiddenFrom(levels), writable: fieldRules.writableBy(levels) },
  });
});

/**
 * POST /users
 * The account number is the login id, so it is required and unique.
 * The password defaults to the configured one and must be changed on first use.
 */
exports.create = asyncHandler(async (req, res) => {
  const body = req.body;

  /* `password` and `fieldRules` are not fields of the man, and `code` is
     generated here when it is not sent */
  const levels = await fieldRules.levelsFor(req.user);
  fieldRules.assertWritable(body, levels, { ignore: ['password', 'fieldRules'] });

  /* Only the account number. It is what people sign in with, so it has to
     be one of a kind; the email and the code do not, and a repeat of
     either is accepted without comment. */
  if (await User.findOne({ accountNumber: body.accountNumber })) {
    throw ApiError.conflict('This account number is already used', 'USER_EXISTS');
  }

  if (body.projects?.length) {
    const found = await Project.countDocuments({ _id: { $in: body.projects } });
    if (found !== body.projects.length) throw ApiError.badRequest('Unknown project in the list', 'BAD_PROJECT');
  }
  if (body.shift && !(await Shift.exists({ _id: body.shift }))) {
    throw ApiError.badRequest('Unknown shift', 'BAD_SHIFT');
  }
  if (body.role && !(await Role.exists({ key: body.role }))) {
    throw ApiError.badRequest('Unknown role', 'BAD_ROLE');
  }

  const password = body.password || env.defaultPassword;
  /* field rules are set through their own endpoint, behind `roles:update` —
     never smuggled in on the create form */
  delete body.fieldRules;
  const user = await User.create({
    ...body,
    code: body.code || (await nextCode(CODE_PREFIX.USER)),
    password,
    mustChangePassword: !body.password,
  });

  // if (user.email) {
  //   emailUtil.sendWelcome({
  //     to: user.email,
  //     name: user.name,
  //     accountNumber: user.accountNumber,
  //     password,
  //   });
  // }

  audit.log(req, {
    action: 'user.create',
    entity: 'User',
    entityId: user._id,
    entityCode: user.code,
    summary: `${user.name} added as ${user.role}`,
  });

  return created(res, { user: fieldRules.redact(user.toPublic(), levels) }, 'Employee created');
});

/** PATCH /users/:id */
exports.update = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  /* A field this caller cannot write is refused outright rather than dropped
     silently: a form that says it saved the salary and did not is worse than
     one that says it may not. `role` is governed too, so it is not listed as
     an exception here. */
  const levels = await fieldRules.levelsFor(req.user);
  fieldRules.assertWritable(req.body, levels, { ignore: ['fieldRules'] });

  const before = user.toPublic();
  const editable = [
    'name', 'nameEn', 'email', 'phone', 'jobTitle', 'department', 'nationality',
    'iqamaNumber', 'nationalId', 'hasPassport', 'salary', 'payType', 'hireDate',
    'endDate', 'returnDate', 'directManager', 'projects', 'shift', 'accountNumber',
    /* the employee code is typed in by hand, here and on the create form */
    'code',
    /* his own leave allowance, when his contract differs from the company's */
    'leaveEntitlement', 'leaveCarryOver',
  ];
  editable.forEach((f) => {
    if (req.body[f] !== undefined) user[f] = req.body[f];
  });

  // The role is a plain string on the user — this is the only place it changes.
  if (req.body.role !== undefined) {
    /* checked against the Role collection, not a list frozen at boot — the
       rules screen creates roles, and a new one must be assignable at once */
    if (!(await Role.exists({ key: req.body.role }))) {
      throw ApiError.badRequest('Unknown role', 'BAD_ROLE');
    }
    user.role = req.body.role;
  }

  await user.save();

  audit.log(req, {
    action: 'user.update',
    entity: 'User',
    entityId: user._id,
    entityCode: user.code,
    summary: `${user.name} updated`,
    before,
    after: user.toPublic(),
  });

  return ok(res, { user: fieldRules.redact(user.toPublic(), levels) }, 'Employee updated');
});

/**
 * PATCH /users/:id/status
 * body: { status, reason? }
 * Suspending an account also stops it from punching — the attendance gate
 * checks the status on every punch.
 */
exports.setStatus = asyncHandler(async (req, res) => {
  const { status, reason, returnDate } = req.body;
  const user = await User.findById(req.params.id);
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  const levels = await fieldRules.levelsFor(req.user);
  fieldRules.assertWritable(
    { status, ...(returnDate !== undefined ? { returnDate } : {}) },
    levels
  );

  const before = user.status;
  user.status = status;
  if (status === USER_STATUS.SUSPENDED && !user.endDate) user.endDate = new Date();
  if (status === USER_STATUS.ACTIVE) {
    user.endDate = undefined;
    user.returnDate = undefined;
  } else if (returnDate) {
    user.returnDate = new Date(returnDate);
  }

  // A status change without a line in the file is a change nobody can explain
  // later, so write one here rather than hoping the caller posts a note too.
  const note = status === USER_STATUS.ACTIVE
    ? `عودة للعمل${reason ? ` — ${reason}` : ''}`
    : `${STATUS_WORD[status] || status}${user.returnDate ? ` حتى ${user.returnDate.toISOString().slice(0, 10)}` : ''}${reason ? ` — ${reason}` : ''}`;
  user.notes.unshift({ text: note, by: req.user.id, byName: req.user.name });

  await user.save();

  audit.log(req, {
    action: 'user.status',
    entity: 'User',
    entityId: user._id,
    entityCode: user.code,
    summary: `${user.name}: ${before} -> ${status}${reason ? ` (${reason})` : ''}`,
    before: { status: before },
    after: { status },
  });

  return ok(res, { user: fieldRules.redact(user.toPublic(), levels) }, 'Status updated');
});

/**
 * PUT /users/:id/projects
 * body: { projects: [id] }  — the sites this employee may punch from.
 */
exports.setProjects = asyncHandler(async (req, res) => {
  const { projects = [] } = req.body;
  const user = await User.findById(req.params.id);
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  const levels = await fieldRules.levelsFor(req.user);
  fieldRules.assertWritable({ projects }, levels);

  const found = await Project.countDocuments({ _id: { $in: projects } });
  if (found !== projects.length) throw ApiError.badRequest('Unknown project in the list', 'BAD_PROJECT');

  const before = user.projects.map(String);
  user.projects = projects;
  await user.save();

  audit.log(req, {
    action: 'user.projects',
    entity: 'User',
    entityId: user._id,
    entityCode: user.code,
    summary: `${user.name} assigned to ${projects.length} site(s)`,
    before: { projects: before },
    after: { projects },
  });

  await user.populate('projects', 'name nameEn area radius location');
  return ok(res, { user: fieldRules.redact(user.toPublic(), levels) }, 'Sites updated');
});

/**
 * POST /users/assign-projects
 * body: { users: [id], projects: [id], mode: 'replace' | 'add' | 'remove' }
 * The bulk "assign sites to employees" action on the sites page.
 */
exports.bulkAssignProjects = asyncHandler(async (req, res) => {
  const { users = [], projects = [], mode = 'replace' } = req.body;

  const update =
    mode === 'add'
      ? { $addToSet: { projects: { $each: projects } } }
      : mode === 'remove'
      ? { $pull: { projects: { $in: projects } } }
      : { $set: { projects } };

  const result = await User.updateMany({ _id: { $in: users } }, update);

  audit.log(req, {
    action: 'user.bulk_projects',
    entity: 'User',
    summary: `${result.modifiedCount} employee(s) ${mode} ${projects.length} site(s)`,
  });

  return ok(res, { matched: result.matchedCount, modified: result.modifiedCount }, 'Sites assigned');
});

/**
 * POST /users/assign-shift
 * body: { users: [id], shift: id }
 */
exports.bulkAssignShift = asyncHandler(async (req, res) => {
  const { users = [], shift } = req.body;
  if (shift && !(await Shift.exists({ _id: shift }))) {
    throw ApiError.badRequest('Unknown shift', 'BAD_SHIFT');
  }

  const result = await User.updateMany(
    { _id: { $in: users } },
    shift ? { $set: { shift } } : { $unset: { shift: '' } }
  );

  audit.log(req, {
    action: 'user.bulk_shift',
    entity: 'User',
    summary: `Shift set for ${result.modifiedCount} employee(s)`,
  });

  return ok(res, { matched: result.matchedCount, modified: result.modifiedCount }, 'Shift assigned');
});

/** POST /users/:id/reset-password — admin reset, forces a change on next sign-in. */
exports.resetPassword = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id).select('+password');
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  const password = req.body.password || env.defaultPassword;
  user.password = password;
  user.mustChangePassword = true;
  await user.save();

  audit.log(req, {
    action: 'user.reset_password',
    entity: 'User',
    entityId: user._id,
    entityCode: user.code,
    summary: `Password reset for ${user.name}`,
  });

  return ok(res, { mustChangePassword: true }, 'Password reset');
});

/** POST /users/:id/avatar — multipart field `file`. */
exports.uploadAvatar = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  fieldRules.assertWritable({ avatar: true }, await fieldRules.levelsFor(req.user));

  // through the storage layer, so this works with or without a Bunny account
  const uploaded = await storage.saveUpload(req.file, 'avatars');
  storage.remove(user.avatar?.key);

  user.avatar = { key: uploaded.key, url: uploaded.url };
  await user.save();

  return ok(res, { avatar: user.avatar }, 'Photo updated');
});

/**
 * POST /users/:id/device
 * body: { action: 'approve' | 'reject' | 'unbind' }
 * Handles the "new phone needs activation" flow from the owner side.
 */
exports.manageDevice = asyncHandler(async (req, res) => {
  const { action } = req.body;
  const user = await User.findById(req.params.id);
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  fieldRules.assertWritable({ device: true }, await fieldRules.levelsFor(req.user));

  if (action === 'approve') {
    if (!user.device?.pendingDeviceId) {
      throw ApiError.badRequest('There is no pending device', 'NO_PENDING_DEVICE');
    }
    user.device.deviceId = user.device.pendingDeviceId;
    user.device.model = user.device.pendingModel;
    user.device.status = DEVICE_STATUS.BOUND;
    user.device.boundAt = new Date();
    user.device.pendingDeviceId = undefined;
    user.device.pendingModel = undefined;
  } else if (action === 'reject') {
    user.device.pendingDeviceId = undefined;
    user.device.pendingModel = undefined;
    user.device.status = user.device.deviceId ? DEVICE_STATUS.BOUND : DEVICE_STATUS.NONE;
  } else if (action === 'unbind') {
    user.device = { status: DEVICE_STATUS.NONE };
  } else {
    throw ApiError.badRequest('action must be approve, reject or unbind', 'BAD_ACTION');
  }

  await user.save();

  audit.log(req, {
    action: 'user.device',
    entity: 'User',
    entityId: user._id,
    entityCode: user.code,
    summary: `Device ${action} for ${user.name}`,
  });

  return ok(res, { device: user.device }, 'Device updated');
});

/** DELETE /users/:id — suspends rather than destroys unless `hard=true`. */
exports.remove = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  if (req.query.hard === 'true') {
    await user.deleteOne();
    audit.log(req, {
      action: 'user.delete',
      entity: 'User',
      entityCode: user.code,
      summary: `${user.name} deleted`,
    });
    return ok(res, null, 'Employee deleted');
  }

  user.status = USER_STATUS.SUSPENDED;
  user.endDate = new Date();
  await user.save();

  audit.log(req, {
    action: 'user.suspend',
    entity: 'User',
    entityId: user._id,
    entityCode: user.code,
    summary: `${user.name} suspended`,
  });

  return ok(res, { user: user.toPublic() }, 'Employee suspended');
});

/**
 * POST /users/:id/notes
 * A line in the staff file — the reason behind a stop, a warning given by
 * hand, a promise made. Newest first, because that is what HR reads.
 */
exports.addNote = asyncHandler(async (req, res) => {
  const text = String(req.body.text || '').trim();
  if (!text) throw ApiError.badRequest('A note needs text', 'NOTE_EMPTY');

  const user = await User.findById(req.params.id);
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  /* the staff file is one of the fields an HR man can be shut out of */
  fieldRules.assertWritable({ notes: true }, await fieldRules.levelsFor(req.user));

  user.notes.unshift({ text, by: req.user.id, byName: req.user.name });
  await user.save();

  audit.log(req, {
    action: 'user.note',
    entity: 'User',
    entityId: user._id,
    entityCode: user.code,
    summary: `Note added to ${user.name}`,
  });

  return created(res, { notes: user.notes }, 'Note added');
});

/** DELETE /users/:id/notes/:noteId */
exports.removeNote = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  fieldRules.assertWritable({ notes: true }, await fieldRules.levelsFor(req.user));

  const note = user.notes.id(req.params.noteId);
  if (!note) throw ApiError.notFound('Note not found', 'NOTE_NOT_FOUND');
  note.deleteOne();
  await user.save();

  audit.log(req, {
    action: 'user.note.delete',
    entity: 'User',
    entityId: user._id,
    entityCode: user.code,
    summary: `Note removed from ${user.name}`,
  });

  return ok(res, { notes: user.notes }, 'Note removed');
});

/** GET /users/options — light list for pickers (no pagination, capped). */
exports.options = asyncHandler(async (req, res) => {
  const filter = {};
  if (req.query.project) filter.projects = req.query.project;
  if (req.query.role) filter.role = { $in: String(req.query.role).split(',') };
  if (req.query.status !== 'all') filter.status = { $ne: USER_STATUS.SUSPENDED };

  const users = await User.find(filter)
    .select('code name nameEn accountNumber jobTitle role iqamaNumber nationalId avatar')
    .sort({ name: 1 })
    .limit(500)
    .lean();

  const levels = await fieldRules.levelsFor(req.user);
  return ok(res, { users: fieldRules.redactList(users, levels) });
});

/**
 * GET /users/field-rules
 * The governable fields with their Arabic labels and groups, plus the levels
 * the CALLER has — so the rules screen can be drawn, and so a dashboard can
 * ask once instead of inferring what is missing from a response.
 */
exports.fieldCatalog = asyncHandler(async (req, res) => {
  const mine = await fieldRules.catalogFor(req.user);
  return ok(res, {
    fields: USER_FIELDS,
    groups: FIELD_GROUPS,
    levels: ['hidden', 'read', 'write'],
    mine: { levels: mine.levels, hidden: mine.hidden, writable: mine.writable },
  });
});

/**
 * PUT /users/:id/field-rules
 * body: { fieldRules: { salary: 'hidden', iqamaNumber: 'read' } }
 *
 * One person's exceptions to what their role allows. Behind `roles:update`,
 * not `employees:update`: deciding who may see a salary is managing the rules,
 * not managing an employee, and the two must not be the same key — otherwise
 * anyone who can edit staff could widen their own access.
 *
 * Send `{}` to clear the exceptions and put the person back on the role.
 */
exports.setFieldRules = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  const clean = fieldRules.validateRules(req.body.fieldRules);
  const before = user.fieldRules ? Object.fromEntries(user.fieldRules) : {};

  user.fieldRules = Object.keys(clean).length ? clean : undefined;
  await user.save();

  audit.log(req, {
    action: 'user.field_rules',
    entity: 'User',
    entityId: user._id,
    entityCode: user.code,
    summary: Object.keys(clean).length
      ? `${user.name}: ${Object.entries(clean).map(([f, l]) => `${f}=${l}`).join(', ')}`
      : `${user.name} put back on the ${user.role} role's field rules`,
    before: { fieldRules: before },
    after: { fieldRules: clean },
  });

  return ok(
    res,
    { fieldRules: clean, effective: await fieldRules.levelsFor({ id: user._id, role: user.role }) },
    'Field rules updated'
  );
});
