const User = require('../models/User');
const ApiError = require('./ApiError');
const { roleCan, permissionsOf } = require('./permissions');
const {
  ROLES,
  COLUMN_PREFIX,
  COLUMN_ALL,
  COLUMN_NONE,
  COLUMN_ALIASES,
  isColumnKey,
} = require('../config/constants');
const {
  FIELD_LEVEL,
  FIELD_LEVEL_ORDER,
  USER_FIELDS,
  USER_FIELD_KEYS,
  LOCKED_USER_FIELDS,
  fieldForColumn,
} = require('../config/userFields');

/* ------------------------------------------------------------------
 * Field-level access on the employee record.
 *
 * Three levels per field — hidden, read, write — resolved in this order,
 * each step only able to take away what the one before it gave:
 *
 *   1. the module permission     employees:update or :create -> write
 *                                employees:view              -> read
 *                                neither                     -> hidden
 *
 *   2. the ROLE's columns        the `employees:col:*` keys the rules grid
 *                                writes into role.permissions. This is the
 *                                role's whole say in the matter — there is
 *                                no second map on the role to disagree with
 *                                it. No column key at all means the role was
 *                                never put through the grid, and every
 *                                column stays visible.
 *
 *   3. the PERSON's exceptions   the map on their own user document, which
 *                                is the only way two people on one role
 *                                differ. It can give a field back that the
 *                                role's columns leave out, but never past
 *                                the ceiling step 1 set, so no field rule
 *                                turns a reader into a writer.
 *
 * The owner is outside all of it: `*` means `*`.
 * ------------------------------------------------------------------ */

const rank = (level) => FIELD_LEVEL_ORDER.indexOf(level);

/** The weaker of two levels. An unknown value is treated as the ceiling. */
function weaker(a, b) {
  if (rank(b) < 0) return a;
  if (rank(a) < 0) return b;
  return rank(a) <= rank(b) ? a : b;
}

/** A stored rule map (Mongoose Map, plain object or missing) as a plain object. */
function asObject(rules) {
  if (!rules) return {};
  if (typeof rules.toObject === 'function') return rules.toObject();
  if (rules instanceof Map) return Object.fromEntries(rules);
  return { ...rules };
}

/**
 * The `employees:col:…` keys in a permission list, read as a decision about
 * every field:
 *
 *   (no column key)        -> null, meaning "this role was never put through
 *                             the grid" — leave every column alone
 *   employees:col:*        -> every column
 *   employees:col:none     -> no column but the locked ones
 *   employees:col:iq, …    -> those columns, plus the locked ones
 *
 * `none` with other keys listed is read as the other keys: a grid that sends
 * both is a grid mid-edit, and showing a column too many is recoverable
 * where showing an empty screen is not.
 */
function columnsFrom(permissions = []) {
  const keys = permissions.filter(isColumnKey)
    .map((p) => p.slice(COLUMN_PREFIX.length).trim())
    .filter(Boolean);
  if (!keys.length) return null;

  /* Every named key is classified even when `*` is present. `*` decides what
     is shown; `unmatched` is how a typo in the grid gets said out loud
     instead of sitting there granting nothing. */
  const all = keys.includes('*');
  const matched = [];
  const unmatched = [];
  for (const key of keys) {
    if (key === '*' || key === 'none') continue;
    const field = fieldForColumn(key, COLUMN_ALIASES);
    if (field) matched.push(field);
    else unmatched.push(key);
  }
  return { all, matched: [...new Set(matched)], unmatched };
}

/** What the rules grid decided, with the keys that matched nothing named. */
async function columnsOf(roleKey) {
  if (roleKey === ROLES.OWNER) return { all: true, matched: [], unmatched: [] };
  return columnsFrom(await permissionsOf(roleKey));
}

/**
 * Checks a rule map before it is stored on a PERSON: known fields, known
 * levels, and nothing trying to hide a field the list cannot be drawn
 * without. Returns the cleaned map.
 */
function validateRules(raw) {
  const rules = asObject(raw);
  const errors = [];
  const clean = {};

  for (const [field, level] of Object.entries(rules)) {
    if (!USER_FIELD_KEYS.includes(field)) {
      errors.push({ field, message: `${field} is not a field of the employee record` });
      continue;
    }
    if (!FIELD_LEVEL_ORDER.includes(level)) {
      errors.push({ field, message: `${level} is not one of: ${FIELD_LEVEL_ORDER.join(', ')}` });
      continue;
    }
    if (level === FIELD_LEVEL.HIDDEN && LOCKED_USER_FIELDS.includes(field)) {
      errors.push({ field, message: `${field} cannot be hidden — the list cannot be drawn without it` });
      continue;
    }
    clean[field] = level;
  }

  if (errors.length) throw ApiError.validation('Some field rules are invalid', errors);
  return clean;
}

/**
 * Every governed field with the level this actor has on it.
 *
 * `actor` is `req.user` (the token). Two indexed reads, the same live lookup
 * the permission gate already does — so a change to the grid or to one
 * person's exceptions takes effect on the next request, with no cache to
 * clear and no token to re-issue.
 */
async function levelsFor(actor) {
  if (!actor) return Object.fromEntries(USER_FIELD_KEYS.map((k) => [k, FIELD_LEVEL.HIDDEN]));
  if (actor.role === ROLES.OWNER) {
    return Object.fromEntries(USER_FIELD_KEYS.map((k) => [k, FIELD_LEVEL.WRITE]));
  }

  /* creating counts as writing: a man who may add an employee must be able
     to fill the form in, even if he may not edit one afterwards */
  const canWrite = (await roleCan(actor.role, 'employees:update'))
    || (await roleCan(actor.role, 'employees:create'));
  const canView = canWrite || (await roleCan(actor.role, 'employees:view'));
  const ceiling = canWrite
    ? FIELD_LEVEL.WRITE
    : (canView ? FIELD_LEVEL.READ : FIELD_LEVEL.HIDDEN);

  const [columns, person] = await Promise.all([
    columnsOf(actor.role),
    User.findById(actor.id).select('fieldRules').lean(),
  ]);
  const mine = asObject(person?.fieldRules);

  const levels = {};
  for (const key of USER_FIELD_KEYS) {
    /* the role's say: every column, or only the ones the grid listed */
    const fromRole = !columns || columns.all || columns.matched.includes(key)
      ? ceiling
      : FIELD_LEVEL.HIDDEN;

    /* the person's say, when they have one, capped by the ceiling */
    const level = mine[key] ? weaker(ceiling, mine[key]) : fromRole;

    levels[key] = level === FIELD_LEVEL.HIDDEN && LOCKED_USER_FIELDS.includes(key)
      ? weaker(ceiling, FIELD_LEVEL.READ)
      : level;
  }
  return levels;
}

/** The levels a ROLE gives, before anybody's personal exceptions. */
async function levelsForRole(roleKey) {
  if (roleKey === ROLES.OWNER) {
    return Object.fromEntries(USER_FIELD_KEYS.map((k) => [k, FIELD_LEVEL.WRITE]));
  }
  const canWrite = (await roleCan(roleKey, 'employees:update'))
    || (await roleCan(roleKey, 'employees:create'));
  const canView = canWrite || (await roleCan(roleKey, 'employees:view'));
  const ceiling = canWrite
    ? FIELD_LEVEL.WRITE
    : (canView ? FIELD_LEVEL.READ : FIELD_LEVEL.HIDDEN);

  const columns = await columnsOf(roleKey);
  const levels = {};
  for (const key of USER_FIELD_KEYS) {
    const level = !columns || columns.all || columns.matched.includes(key)
      ? ceiling
      : FIELD_LEVEL.HIDDEN;
    levels[key] = level === FIELD_LEVEL.HIDDEN && LOCKED_USER_FIELDS.includes(key)
      ? weaker(ceiling, FIELD_LEVEL.READ)
      : level;
  }
  return levels;
}

const hiddenFrom = (levels) =>
  Object.entries(levels).filter(([, l]) => l === FIELD_LEVEL.HIDDEN).map(([k]) => k);

const writableBy = (levels) =>
  Object.entries(levels).filter(([, l]) => l === FIELD_LEVEL.WRITE).map(([k]) => k);

/**
 * Takes the hidden fields out of one employee object. The rules are per
 * caller, so the query cannot be built around them without a round trip per
 * request — the columns come off here instead of in the `select`.
 */
function redact(doc, levels) {
  if (!doc) return doc;
  const plain = typeof doc.toObject === 'function' ? doc.toObject({ virtuals: true }) : { ...doc };
  for (const key of hiddenFrom(levels)) delete plain[key];
  /* the virtual reads three id fields — drop it when any of them is hidden */
  if (levels.iqamaNumber === FIELD_LEVEL.HIDDEN
    || levels.nationalId === FIELD_LEVEL.HIDDEN
    || levels.accountNumber === FIELD_LEVEL.HIDDEN) {
    delete plain.identityNumber;
  }
  delete plain.password;
  delete plain.resetCode;
  delete plain.resetCodeExpiresAt;
  return plain;
}

const redactList = (docs, levels) => (docs || []).map((d) => redact(d, levels));

/**
 * Refuses a write that touches a field the caller may not write, naming
 * every one of them rather than the first — a form should light up at once.
 */
function assertWritable(body, levels, { ignore = [] } = {}) {
  const refused = [];
  for (const key of Object.keys(body || {})) {
    if (ignore.includes(key)) continue;
    if (!USER_FIELD_KEYS.includes(key)) continue;
    if (levels[key] !== FIELD_LEVEL.WRITE) {
      refused.push({ field: key, level: levels[key] || FIELD_LEVEL.HIDDEN });
    }
  }
  if (refused.length) {
    throw ApiError.forbidden(
      `Not allowed to change: ${refused.map((r) => r.field).join(', ')}`,
      'FIELD_FORBIDDEN',
      refused
    );
  }
}

/** The catalogue plus this actor's own levels — what the dashboard draws from. */
async function catalogFor(actor) {
  const levels = await levelsFor(actor);
  return {
    fields: USER_FIELDS.map((f) => ({ ...f, level: levels[f.key] })),
    levels,
    hidden: hiddenFrom(levels),
    writable: writableBy(levels),
  };
}

module.exports = {
  FIELD_LEVEL,
  levelsFor,
  levelsForRole,
  columnsFrom,
  columnsOf,
  catalogFor,
  redact,
  redactList,
  assertWritable,
  validateRules,
  hiddenFrom,
  writableBy,
  COLUMN_PREFIX,
  COLUMN_ALL,
  COLUMN_NONE,
};
