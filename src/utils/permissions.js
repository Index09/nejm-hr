const Role = require('../models/Role');
const { ROLES, PERMISSION_ALIASES } = require('../config/constants');

/** The old name of a module, if it has one. `extras` -> `overtime`. */
const OLD_NAME = Object.fromEntries(
  Object.entries(PERMISSION_ALIASES).map(([was, now]) => [now, was])
);

/**
 * The list a client reads, with the old spellings alongside the real ones, so
 * an app drawing its tiles from `permissions.includes('overtime:create')`
 * keeps working. Only ever added on the way out — nothing is renamed, and the
 * role in the database still holds the one true name.
 */
function withAliases(permissions) {
  const extra = [];
  for (const permission of permissions) {
    const [module, action] = permission.split(':');
    if (OLD_NAME[module]) extra.push(`${OLD_NAME[module]}:${action}`);
  }
  return extra.length ? [...permissions, ...extra] : permissions;
}

/** `overtime:create` -> `extras:create`. Anything else comes back untouched. */
function resolve(permission) {
  const [module, action] = permission.split(':');
  return PERMISSION_ALIASES[module] ? `${PERMISSION_ALIASES[module]}:${action}` : permission;
}

/**
 * The role's permission list is read from the database on each protected
 * request (one indexed lookup on a seven-row collection). That is what makes
 * the rules editable at runtime: change a role and the next request already
 * sees it, with no cache to invalidate and no token to re-issue.
 */
async function permissionsOf(roleKey) {
  if (roleKey === ROLES.OWNER) return ['*'];
  const role = await Role.findOne({ key: roleKey }).select('permissions').lean();
  return withAliases(role?.permissions || []);
}

/** Can this role do `module:action`? */
async function roleCan(roleKey, permission) {
  if (roleKey === ROLES.OWNER) return true;
  const wanted = resolve(permission);
  const permissions = await permissionsOf(roleKey);
  const [module] = wanted.split(':');
  return permissions.some((p) => p === '*' || p === wanted || p === `${module}:*`);
}

module.exports = { roleCan, permissionsOf, resolve, withAliases };
