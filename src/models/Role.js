const { Schema, model } = require('mongoose');
const {
  ROLE_VALUES,
  ALL_PERMISSIONS,
  isColumnKey,
  isReportKey,
} = require('../config/constants');

/**
 * The rules table.
 *
 * A user's role is a plain string on the user document — there is no join
 * table for assignment. This collection only answers "what is this role
 * allowed to do right now", and that answer is editable at runtime. Tokens
 * carry the role string only, so changing a permission takes effect on the
 * very next request.
 *
 * The seven keys the company started with are seeded and marked `isSystem`;
 * `key` is no longer an enum, because the rules screen creates roles of its
 * own. A key is a slug so it can live inside a permission string and a url
 * without being escaped.
 */
const KEY = /^[a-z][a-z0-9_-]{1,30}$/;

/**
 * Three shapes are stored, and only the first is checked against a list:
 *
 *   attendance:view        a module action — must be a real one
 *   employees:col:iq       a column of the employee record — any name
 *   reports:amount:view    a report — any name
 *
 * The column and report vocabularies grow with the product, and the rules
 * screen writes them before the server has ever heard of them. Rejecting an
 * unknown name would mean the screen cannot save a grid it can already draw,
 * so the shape is validated and the name is not. See `config/constants.js`.
 */
const legalPermission = (p) =>
  p === '*' || ALL_PERMISSIONS.includes(p) || isColumnKey(p) || isReportKey(p);

const roleSchema = new Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
      lowercase: true,
      validate: {
        validator: (v) => KEY.test(v),
        message: 'A role key is lowercase letters, digits, - and _, 2 to 31 characters',
      },
    },
    name: { type: String, required: true },     // Arabic label shown in the UI
    nameEn: String,
    description: String,
    color: { type: String, default: '#6f7790' },

    permissions: {
      type: [String],
      default: [],
      validate: {
        validator: (list) => list.every(legalPermission),
        message: 'Unknown permission in the list',
      },
    },

    /**
     * The seven the company works with. They cannot be deleted and their key
     * cannot change, because the seed, the approval chains and every token
     * already issued name them.
     */
    isSystem: { type: Boolean, default: false },
  },
  { timestamps: true, versionKey: false }
);

/**
 * Does this role grant `module:action`? `*` means everything.
 *
 * Column and report keys are matched exactly, never by their module: a role
 * holding `employees:*` has every employees ACTION, which is not the same as
 * every employees COLUMN, and `reports:*` is not "every report".
 */
roleSchema.methods.can = function can(permission) {
  if (this.permissions.includes('*')) return true;
  if (this.permissions.includes(permission)) return true;
  if (isColumnKey(permission) || isReportKey(permission)) return false;
  const [module] = permission.split(':');
  return this.permissions.includes(`${module}:*`);
};

/** The keys that were fixed before roles could be created. */
roleSchema.statics.SEEDED = ROLE_VALUES;

module.exports = model('Role', roleSchema);
