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
    /* EMP-1107. Indexed so lookups stay fast, deliberately NOT unique:
       the code is typed in by hand here and the same one may be reused. */
    code: { type: String, index: true },
    name: { type: String, required: true, trim: true },           // Arabic name
    nameEn: { type: String, trim: true },

    accountNumber: { type: String, required: true, unique: true, trim: true, index: true },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      /* not unique — two people may share an address (a shared family
         inbox, a site office one). accountNumber is the login id that
         still has to be one of a kind. */
      index: true,
    },
    phone: { type: String, trim: true },
    password: { type: String, required: true, select: false, minlength: 6 },

    /**
     * The role key. Not an enum any more: the rules screen creates roles, and
     * a role nobody can be assigned to would be a card with no purpose. The
     * key is checked against the Role collection where it is set — see
     * `user.controller.js` — rather than against a list frozen at boot.
     */
    role: { type: String, default: ROLES.EMPLOYEE, index: true, trim: true, lowercase: true },

    jobTitle: { type: String, trim: true },
    department: { type: String, trim: true },
    nationality: { type: String, trim: true },

    iqamaNumber: { type: String, trim: true },
    nationalId: { type: String, trim: true },
    hasPassport: { type: Boolean, default: false },

    /** The sites this user may record attendance at. A site IS a project. */
    projects: [{ type: Schema.Types.ObjectId, ref: 'Project', index: true }],

    /**
     * The free-punch exception: this man has no fixed place of work.
     *
     * A driver on the road, somebody travelling, a man living in company
     * housing — the geofence has nothing to measure him against, so the
     * normal gates would refuse him every single day.
     *
     * `anywhere` drops the site check, `anytime` drops the punch window.
     * They are separate on purpose: a driver still keeps office hours,
     * while a watchman on call keeps a site but not a clock.
     *
     * The punch is NOT unrecorded — it is recorded differently. The app
     * still sends coordinates and a place name, and they are written onto
     * the attendance row (`place`), so the exception produces MORE of a
     * trail than an ordinary punch, not less. Absent means absent either
     * way; this only changes what the gate measures.
     *
     * Undefined is the normal case: everybody is geofenced until somebody
     * deliberately says otherwise, and that decision is an audited one.
     */
    freePunch: {
      type: new Schema(
        {
          anywhere: { type: Boolean, default: true },
          anytime: { type: Boolean, default: true },
          /** Why this man was excepted, in somebody's own words. */
          reason: String,
          since: String,
          by: { type: Schema.Types.ObjectId, ref: 'User' },
        },
        { _id: false }
      ),
      default: undefined,
    },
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
     * This man's annual leave allowance, in days.
     *
     * Undefined means the company default (`settings.leave.annualDays`),
     * which is what almost everybody is on. It is set here only for the
     * people whose contract says something else — a manager on 35, a new
     * starter on a pro-rata figure — so the common case stays in one place
     * and a change to the policy still reaches everybody who never had a
     * special number.
     *
     * Null is NOT the same as undefined elsewhere in this file, so the
     * default is left off deliberately: `0` has to be a usable value, and
     * `|| default` would quietly turn a man with no leave into a man with
     * thirty days.
     */
    leaveEntitlement: { type: Number, min: 0 },

    /**
     * An allowance agreed for ONE year, keyed `"2026"`.
     *
     * Separate from `leaveEntitlement` because the two answer different
     * questions. The entitlement above is the standing contract and
     * applies to every year, including years already gone; an entry here
     * applies to its year alone.
     *
     * That distinction is the whole reason this exists. A single number
     * edited in December would silently restate what the man had left
     * last January, and the balance screen for a closed year would stop
     * agreeing with the leave that was actually granted in it. A year
     * that has been settled should stay settled.
     */
    leaveEntitlementByYear: { type: Map, of: Number, default: undefined },

    /**
     * Days carried over from last year, added on top of the entitlement.
     * Kept apart from it because it is a different kind of fact: the
     * entitlement is the contract, the carry-over is the arithmetic of one
     * particular year, and HR adjusts them on different occasions.
     */
    leaveCarryOver: { type: Number, min: 0, default: 0 },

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
    /**
     * How he is paid. A FREE STRING on purpose — do not put an enum here.
     *
     * `PAY_TYPE` supplies the default and the two the system has always
     * known, but a company that pays by شيك, by محفظة or through a
     * particular exchange house must be able to say so without a code
     * change. `/settings/enums` reports `payTypes`: the values actually
     * in use, as suggestions for a free-text box, not as a closed list.
     */
    payType: { type: String, trim: true, default: PAY_TYPE.BANK },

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

    /**
     * This person's own exceptions to what the role's columns allow:
     * `{ salary: 'hidden' }` on an HR man who handles files but not pay, or
     * `{ salary: 'read' }` on one who may see pay but not change it.
     *
     * The ROLE's side of this is not here and not a map — it is the
     * `employees:col:*` keys in `role.permissions`, which the rules grid
     * writes. This is the per-person exception on top, and it is the only
     * way two people on one role differ. See `utils/fieldRules.js`.
     */
    fieldRules: { type: Map, of: String, default: undefined },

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
