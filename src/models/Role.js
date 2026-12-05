const { Schema, model } = require('mongoose');
const { ROLE_VALUES, ALL_PERMISSIONS } = require('../config/constants');

/**
 * The rules table.
 *
 * A user's role is a plain string on the user document — there is no join table
 * for assignment. This collection only answers "what is this role allowed to do
 * right now", and that answer is editable at runtime. Tokens carry the role
 * string only, so changing a permission takes effect on the very next request.
 */
const roleSchema = new Schema(
  {
    key: { type: String, required: true, unique: true, enum: ROLE_VALUES, index: true },
    name: { type: String, required: true },     // Arabic label shown in the UI
    nameEn: String,
    description: String,
    color: { type: String, default: '#6f7790' },

    /** "module:action" strings, e.g. "attendance:view". */
    permissions: {
      type: [String],
      default: [],
      validate: {
        validator: (list) => list.every((p) => p === '*' || ALL_PERMISSIONS.includes(p)),
        message: 'Unknown permission in the list',
      },
    },

    /** The owner role always resolves to full access and cannot be deleted. */
    isSystem: { type: Boolean, default: false },
  },
  { timestamps: true, versionKey: false }
);

/** Does this role grant `module:action`? `*` means everything. */
roleSchema.methods.can = function can(permission) {
  if (this.permissions.includes('*')) return true;
  if (this.permissions.includes(permission)) return true;
  const [module] = permission.split(':');
  return this.permissions.includes(`${module}:*`);
};

module.exports = model('Role', roleSchema);
