const { Schema, model } = require('mongoose');
const bcrypt = require('bcryptjs');
const {
  ROLES,
  ROLE_VALUES,
  USER_STATUS,
  PAY_TYPE,
  DEVICE_STATUS,
} = require('../config/constants');

/**
 * Everyone in the system is a User with a role — owner, project manager,
 * engineer, supervisor, HR, finance, employee. The role is a plain string;
 * what it is allowed to do lives in the Role collection and can change at
 * any time without touching users or re-issuing tokens.
 *
 * Login accepts either `email` or `accountNumber` (the national id / iqama
 * number printed on the login card).
 */
const userSchema = new Schema(
  {
    code: { type: String, unique: true, index: true },            // EMP-1107
    name: { type: String, required: true, trim: true },           // Arabic name
    nameEn: { type: String, trim: true },

    accountNumber: { type: String, required: true, unique: true, trim: true, index: true },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      index: { unique: true, sparse: true },
    },
    phone: { type: String, trim: true },
    password: { type: String, required: true, select: false, minlength: 6 },

    role: { type: String, enum: ROLE_VALUES, default: ROLES.EMPLOYEE, index: true },

    jobTitle: { type: String, trim: true },
    department: { type: String, trim: true },
    nationality: { type: String, trim: true },

    iqamaNumber: { type: String, trim: true },
    nationalId: { type: String, trim: true },
    hasPassport: { type: Boolean, default: false },

    /** The sites this user may record attendance at. A site IS a project. */
    projects: [{ type: Schema.Types.ObjectId, ref: 'Project', index: true }],
    shift: { type: Schema.Types.ObjectId, ref: 'Shift' },
    directManager: { type: Schema.Types.ObjectId, ref: 'User' },
    /** The men this supervisor looks after, picked out of his sites. */
    team: [{ type: Schema.Types.ObjectId, ref: 'User' }],

    status: { type: String, enum: Object.values(USER_STATUS), default: USER_STATUS.ACTIVE, index: true },
    hireDate: Date,
    endDate: Date,
    /** Agreed date back on the job, set when someone is suspended or on leave. */
    returnDate: Date,

    /**
     * The staff file: why he was stopped, what he promised, what HR agreed.
     * Newest first. Nothing here is generated — every line is somebody typing.
     */
    notes: [
      {
        text: { type: String, required: true, trim: true },
        at: { type: Date, default: Date.now },
        by: { type: Schema.Types.ObjectId, ref: 'User' },
        byName: String,
      },
    ],

    salary: { type: Number, default: 0 },
    payType: { type: String, enum: Object.values(PAY_TYPE), default: PAY_TYPE.BANK },

    avatar: { key: String, url: String },

    /** One account is bound to one phone; a new phone needs an approved device request. */
    device: {
      model: String,
      deviceId: String,
      pushToken: String,
      status: { type: String, enum: Object.values(DEVICE_STATUS), default: DEVICE_STATUS.NONE },
      boundAt: Date,
      pendingModel: String,
      pendingDeviceId: String,
    },

    mustChangePassword: { type: Boolean, default: false },
    lastLoginAt: Date,

    resetCode: { type: String, select: false },
    resetCodeExpiresAt: { type: Date, select: false },
  },
  { timestamps: true, versionKey: false, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

/* ---------------- indexes ---------------- */
userSchema.index({ name: 'text', nameEn: 'text', code: 'text', accountNumber: 'text' });
userSchema.index({ role: 1, status: 1 });

/* ---------------- virtuals ---------------- */
/** The id shown on documents: iqama for non-Saudis, national id otherwise. */
userSchema.virtual('identityNumber').get(function identityNumber() {
  return this.iqamaNumber || this.nationalId || this.accountNumber;
});

/* ---------------- hooks ---------------- */
userSchema.pre('save', async function hashPassword(next) {
  if (!this.isModified('password')) return next();
  this.password = await bcrypt.hash(this.password, 10);
  return next();
});

/* ---------------- methods ---------------- */
userSchema.methods.comparePassword = function comparePassword(plain) {
  return bcrypt.compare(plain, this.password);
};

/** What goes inside the JWT and comes back from /auth/me. */
userSchema.methods.toTokenPayload = function toTokenPayload() {
  return {
    id: String(this._id),
    code: this.code,
    name: this.name,
    accountNumber: this.accountNumber,
    email: this.email || null,
    role: this.role,
    projects: (this.projects || []).map(String),
  };
};

userSchema.methods.toPublic = function toPublic() {
  const obj = this.toObject();
  delete obj.password;
  delete obj.resetCode;
  delete obj.resetCodeExpiresAt;
  return obj;
};

module.exports = model('User', userSchema);
