const Role = require('../models/Role');
const User = require('../models/User');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok } = require('../utils/response');
const audit = require('../utils/audit');
const {
  ROLES,
  PERMISSION_MODULES,
  PERMISSION_ACTIONS,
  ALL_PERMISSIONS,
} = require('../config/constants');

/**
 * The rules table.
 *
 * Role keys are a fixed set (the same seven the company works with), so roles
 * are not created or deleted here — only their permission lists change.
 */

/**
 * GET /roles
 * Every role with its live permission list and user count, plus the module and
 * action lists the dashboard needs to draw the permission grid.
 */
exports.list = asyncHandler(async (_req, res) => {
  const roles = await Role.find().sort({ createdAt: 1 }).lean();
  const counts = await User.aggregate([{ $group: { _id: '$role', n: { $sum: 1 } } }]);
  const byRole = Object.fromEntries(counts.map((c) => [c._id, c.n]));

  return ok(res, {
    roles: roles.map((r) => ({ ...r, userCount: byRole[r.key] || 0 })),
    modules: PERMISSION_MODULES,
    actions: PERMISSION_ACTIONS,
  });
});

/** GET /roles/:key */
exports.get = asyncHandler(async (req, res) => {
  const role = await Role.findOne({ key: req.params.key }).lean();
  if (!role) throw ApiError.notFound('Role not found', 'ROLE_NOT_FOUND');
  const userCount = await User.countDocuments({ role: role.key });
  return ok(res, { role: { ...role, userCount }, modules: PERMISSION_MODULES, actions: PERMISSION_ACTIONS });
});

/** PATCH /roles/:key — label, colour, description. */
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

  return ok(res, { role }, 'Role updated');
});

/**
 * PUT /roles/:key/permissions
 * body: { permissions: ["attendance:view", "leaves:approve", ...] }
 *
 * The list is replaced wholesale — which is exactly what the permission grid
 * sends. It applies to everyone holding the role on their very next request.
 */
exports.setPermissions = asyncHandler(async (req, res) => {
  const { permissions } = req.body;
  const role = await Role.findOne({ key: req.params.key });
  if (!role) throw ApiError.notFound('Role not found', 'ROLE_NOT_FOUND');

  if (role.key === ROLES.OWNER) {
    throw ApiError.badRequest('The owner role always has every permission', 'OWNER_IMMUTABLE');
  }

  const unknown = permissions.filter((p) => p !== '*' && !ALL_PERMISSIONS.includes(p));
  if (unknown.length) {
    throw ApiError.validation(
      'Unknown permissions',
      unknown.map((p) => ({ field: 'permissions', message: `Unknown permission: ${p}` }))
    );
  }

  const before = role.permissions.length;
  role.permissions = [...new Set(permissions)];
  await role.save();

  audit.log(req, {
    action: 'role.permissions',
    entity: 'Role',
    entityCode: role.key,
    summary: `Permissions of ${role.name}: ${before} -> ${role.permissions.length}`,
  });

  const affectedUsers = await User.countDocuments({ role: role.key });
  return ok(res, { role, affectedUsers }, 'Permissions updated');
});
