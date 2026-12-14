const Role = require('../models/Role');
const User = require('../models/User');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const audit = require('../utils/audit');
const fieldRules = require('../utils/fieldRules');
const { USER_FIELDS, FIELD_GROUPS } = require('../config/userFields');
const {
  ROLES,
  ROLE_VALUES,
  PERMISSION_MODULES,
  PERMISSION_ACTIONS,
  ALL_PERMISSIONS,
  COLUMN_PREFIX,
  COLUMN_ALL,
  COLUMN_NONE,
  COLUMN_ALIASES,
  isColumnKey,
  isReportKey,
} = require('../config/constants');

/* ------------------------------------------------------------------
 * The rules table.
 *
 * A role holds three kinds of key, and only the first is checked against a
 * list the server knows:
 *
 *   attendance:view        a module action
 *   employees:col:iq       a COLUMN of the employee record
 *   reports:amount:view    a REPORT
 *
 * The column and report vocabularies belong to the screens, and they grow.
 * Rejecting a name the server has not heard of would mean the rules screen
 * cannot save a grid it can already draw, so the shape is validated and the
 * name is not.
 *
 * The columns are the ROLE's whole say in which fields its people see. There
 * is no second map on the role to disagree with them — `GET
 * /roles/:key/field-rules` reads them back as levels, computed, never
 * stored. The per-PERSON exception is a map on the user document, and that
 * one is written directly (`PUT /users/:id/field-rules`).
 * ------------------------------------------------------------------ */

/**
 * The keys that existed before roles could be created. The seed writes them,
 * the approval chains name them by role, `MOBILE_ROLES` decides which client
 * they open, and every token already issued carries one. Deleting any of
 * them breaks something that cannot be put back from the rules screen, so
 * none of them can go — checked by key rather than by the `isSystem` flag,
 * which a hand-edited row could be missing.
 */
const PROTECTED = new Set(ROLE_VALUES);

/** The card a client draws, with the two key families pulled out of the list. */
const card = (role, userCount = 0) => ({
  ...role,
  userCount,
  columns: (role.permissions || []).filter(isColumnKey),
  reports: (role.permissions || []).filter(isReportKey),
});

/**
 * GET /roles
 * Every role with its live permission list, its column and report keys, the
 * field levels those columns work out to, and how many people hold it.
 */
exports.list = asyncHandler(async (_req, res) => {
  const roles = await Role.find().sort({ isSystem: -1, createdAt: 1 }).lean();
  const counts = await User.aggregate([{ $group: { _id: '$role', n: { $sum: 1 } } }]);
  const byRole = Object.fromEntries(counts.map((c) => [c._id, c.n]));

  const withRules = await Promise.all(roles.map(async (r) => ({
    ...card(r, byRole[r.key] || 0),
    /* computed from `columns` above — the rules screen reads this rather
       than working the levels out again on its own */
    fieldRules: await fieldRules.levelsForRole(r.key),
  })));

  return ok(res, {
    roles: withRules,
    modules: PERMISSION_MODULES,
    actions: PERMISSION_ACTIONS,
    /* the second grid on the rules screen: which columns of an employee */
    userFields: USER_FIELDS,
    fieldGroups: FIELD_GROUPS,
    columnPrefix: COLUMN_PREFIX,
    columnAliases: COLUMN_ALIASES,
  });
});

/** GET /roles/:key */
exports.get = asyncHandler(async (req, res) => {
  const role = await Role.findOne({ key: req.params.key }).lean();
  if (!role) throw ApiError.notFound('Role not found', 'ROLE_NOT_FOUND');
  const userCount = await User.countDocuments({ role: role.key });
  return ok(res, {
    role: { ...card(role, userCount), fieldRules: await fieldRules.levelsForRole(role.key) },
    modules: PERMISSION_MODULES,
    actions: PERMISSION_ACTIONS,
    userFields: USER_FIELDS,
    fieldGroups: FIELD_GROUPS,
  });
});

/**
 * POST /roles
 * body: { key, name, nameEn?, description?, color?, permissions? }
 *
 * A card of its own. The key is a slug, because it ends up inside a
 * permission string and a url; it cannot be one of the seeded seven, and it
 * cannot be changed afterwards — tokens, approval chains and the seed all
 * name roles by key.
 */
exports.create = asyncHandler(async (req, res) => {
  const key = String(req.body.key || '').trim().toLowerCase();

  if (await Role.exists({ key })) {
    throw ApiError.conflict('A role with this key already exists', 'ROLE_EXISTS');
  }

  const permissions = normalise(req.body.permissions || []);

  const role = await Role.create({
    key,
    name: req.body.name,
    nameEn: req.body.nameEn,
    description: req.body.description,
    color: req.body.color,
    permissions,
    isSystem: false,
  });

  audit.log(req, {
    action: 'role.create',
    entity: 'Role',
    entityCode: role.key,
    summary: `Role ${role.name} (${role.key}) created with ${permissions.length} permission(s)`,
  });

  return created(res, { role: card(role.toObject(), 0) }, 'Role created');
});

/** PATCH /roles/:key — label, colour, description. The key never moves. */
exports.update = asyncHandler(async (req, res) => {
  const role = await Role.findOne({ key: req.params.key });
  if (!role) throw ApiError.notFound('Role not found', 'ROLE_NOT_FOUND');

  ['name', 'nameEn', 'description', 'color'].forEach((f) => {
    if (req.body[f] !== undefined) role[f] = req.body[f];
  });
  await role.save();

  audit.log(req, {
    action: 'role.update',
    entity: 'Role',
    entityCode: role.key,
    summary: `Role ${role.name} updated`,
  });

  return ok(res, { role: card(role.toObject()) }, 'Role updated');
});

/**
 * DELETE /roles/:key
 *
 * Refused for the seeded roles, and refused while anybody still holds it —
 * a user whose role no longer exists has no permissions and no way back in,
 * so the people are moved first and the card goes after. `?moveTo=employee`
 * does both in one call.
 */
exports.remove = asyncHandler(async (req, res) => {
  const role = await Role.findOne({ key: req.params.key });
  if (!role) throw ApiError.notFound('Role not found', 'ROLE_NOT_FOUND');

  if (role.isSystem || PROTECTED.has(role.key)) {
    throw ApiError.badRequest('This role is part of the system and cannot be deleted', 'ROLE_PROTECTED');
  }

  const holders = await User.countDocuments({ role: role.key });
  const moveTo = req.query.moveTo ? String(req.query.moveTo).trim().toLowerCase() : null;

  if (holders && !moveTo) {
    throw ApiError.conflict(
      `${holders} ${holders === 1 ? 'person holds' : 'people hold'} this role — move them first, or pass ?moveTo=<key>`,
      'ROLE_IN_USE',
      [{ field: 'moveTo', message: `${holders} user(s) on ${role.key}` }]
    );
  }

  let moved = 0;
  if (holders && moveTo) {
    if (!(await Role.exists({ key: moveTo }))) {
      throw ApiError.badRequest(`There is no role called ${moveTo}`, 'BAD_ROLE');
    }
    moved = (await User.updateMany({ role: role.key }, { $set: { role: moveTo } })).modifiedCount;
  }

  await role.deleteOne();

  audit.log(req, {
    action: 'role.delete',
    entity: 'Role',
    entityCode: role.key,
    summary: moved
      ? `Role ${role.name} deleted; ${moved} person(s) moved to ${moveTo}`
      : `Role ${role.name} deleted`,
  });

  return ok(res, { key: role.key, moved, movedTo: moved ? moveTo : null }, 'Role deleted');
});

/**
 * GET /roles/:key/users
 * The people on the card — the "الموظفون" tab, which had only a count.
 * Paginated at the usual 20, and it says which of them carry field-rule
 * exceptions of their own, because those are the people a change to this
 * role will not fully reach.
 */
exports.users = asyncHandler(async (req, res) => {
  const role = await Role.findOne({ key: req.params.key }).lean();
  if (!role) throw ApiError.notFound('Role not found', 'ROLE_NOT_FOUND');

  const { page } = getPage(req);
  const filter = { role: role.key };
  if (req.query.status) filter.status = req.query.status;
  if (req.query.search) {
    const rx = new RegExp(String(req.query.search).trim(), 'i');
    filter.$or = [{ name: rx }, { nameEn: rx }, { code: rx }, { accountNumber: rx }];
  }

  const result = await paginateQuery(User, filter, {
    page,
    sort: { name: 1 },
    select: 'code name nameEn jobTitle department status avatar fieldRules',
    populate: { path: 'projects', select: 'name' },
  });

  result.items = result.items.map((u) => {
    const own = u.fieldRules && Object.keys(u.fieldRules).length ? u.fieldRules : null;
    return { ...u, fieldRules: own, hasOwnFieldRules: Boolean(own) };
  });

  return paginated(res, result, 'OK', {
    role: { key: role.key, name: role.name, color: role.color },
    withOwnFieldRules: result.items.filter((u) => u.hasOwnFieldRules).length,
  });
});

/**
 * PUT /roles/:key/permissions
 * body: { permissions: ["attendance:view", "employees:col:iq", "reports:amount:view"] }
 *
 * The list is replaced wholesale — which is what the grid sends. It applies
 * to everyone holding the role on their very next request.
 *
 * All three key shapes are stored and returned as sent. Only module actions
 * are checked against a list; a column or report name the server has never
 * heard of is kept, because the screens own those vocabularies.
 */
exports.setPermissions = asyncHandler(async (req, res) => {
  const { permissions } = req.body;
  const role = await Role.findOne({ key: req.params.key });
  if (!role) throw ApiError.notFound('Role not found', 'ROLE_NOT_FOUND');

  if (role.key === ROLES.OWNER) {
    throw ApiError.badRequest('The owner role always has every permission', 'OWNER_IMMUTABLE');
  }

  const before = role.permissions.length;
  role.permissions = normalise(permissions);
  await role.save();

  const columns = fieldRules.columnsFrom(role.permissions);

  audit.log(req, {
    action: 'role.permissions',
    entity: 'Role',
    entityCode: role.key,
    summary: `Permissions of ${role.name}: ${before} -> ${role.permissions.length}`,
  });

  const affectedUsers = await User.countDocuments({ role: role.key });
  return ok(res, {
    role: card(role.toObject(), affectedUsers),
    affectedUsers,
    fieldRules: await fieldRules.levelsForRole(role.key),
    /* named rather than swallowed: a column key that matches no field grants
       nothing, and a typo in the grid is otherwise completely silent */
    unmatchedColumns: columns?.unmatched || [],
  }, 'Permissions updated');
});

/**
 * GET /roles/:key/field-rules
 *
 * Read-only, and computed: the role's say in which fields its people see is
 * the `employees:col:…` keys above, so there is nothing separate to store
 * and nothing that can drift out of step with the grid. To change these,
 * send different column keys to `PUT /roles/:key/permissions`.
 */
exports.getFieldRules = asyncHandler(async (req, res) => {
  const role = await Role.findOne({ key: req.params.key }).lean();
  if (!role) throw ApiError.notFound('Role not found', 'ROLE_NOT_FOUND');

  const columns = fieldRules.columnsFrom(role.permissions);
  const levels = await fieldRules.levelsForRole(role.key);

  const holders = await User.find({ role: role.key }).select('code name fieldRules').lean();

  return ok(res, {
    key: role.key,
    /* computed — PUT the column keys to change it */
    fieldRules: levels,
    hidden: fieldRules.hiddenFrom(levels),
    writable: fieldRules.writableBy(levels),
    columns: {
      keys: (role.permissions || []).filter(isColumnKey),
      /* null means no column key at all: the role was never put through the
         grid, so every column stays visible */
      mode: columns === null ? 'ungoverned' : (columns.all ? 'all' : 'listed'),
      matched: columns?.matched || [],
      unmatched: columns?.unmatched || [],
      all: COLUMN_ALL,
      none: COLUMN_NONE,
      prefix: COLUMN_PREFIX,
      aliases: COLUMN_ALIASES,
    },
    fields: USER_FIELDS.map((f) => ({ ...f, level: levels[f.key] })),
    /* the people this role does not fully decide for */
    withOwnFieldRules: holders
      .filter((u) => u.fieldRules && Object.keys(u.fieldRules).length)
      .map((u) => ({ id: u._id, code: u.code, name: u.name, fieldRules: u.fieldRules })),
  });
});

/* ------------------------------------------------------------------ */

/** Deduplicate, drop blanks, and reject only the module actions we can check. */
function normalise(list) {
  const permissions = [...new Set((list || []).map((p) => String(p).trim()).filter(Boolean))];

  const unknown = permissions.filter((p) =>
    p !== '*' && !ALL_PERMISSIONS.includes(p) && !isColumnKey(p) && !isReportKey(p));

  if (unknown.length) {
    throw ApiError.validation(
      'Unknown permissions',
      unknown.map((p) => ({
        field: 'permissions',
        message: `Unknown permission: ${p}. Module actions must be one of the known `
          + `module:action pairs; a column is ${COLUMN_PREFIX}<field> and a report is `
          + 'reports:<name>:view.',
      }))
    );
  }
  return permissions;
}
