const { Schema, model } = require('mongoose');
const {
  REQUEST_TYPE_VALUES,
  REQUEST_STATUS,
  STEP_STATUS,
} = require('../config/constants');

/** One signature slot, copied from the chain when the request is created. */
const stepSchema = new Schema(
  {
    order: { type: Number, required: true },
    /** Either a named person... */
    approver: { type: Schema.Types.ObjectId, ref: 'User' },
    /** ...or whoever holds this role. */
    role: String,
    label: String,

    status: { type: String, enum: Object.values(STEP_STATUS), default: STEP_STATUS.WAITING },
    actedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    actedByName: String,
    actedAt: Date,
    note: String,
  },
  { _id: false }
);

/**
 * Every approval flow in the system is a Request: manual attendance, punch
 * correction, leave, extras, safety gear, rental attendance, stopping or
 * appointing a rental worker, binding a new device, clearance, and anything
 * else. The type-specific data lives in `payload`, and the side effect that
 * runs on final approval lives in utils/requestHandlers.js.
 */
const requestSchema = new Schema(
  {
    code: { type: String, unique: true, index: true },   // LV-2026-0219
    type: { type: String, enum: REQUEST_TYPE_VALUES, required: true, index: true },

    requester: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project' },

    title: String,
    summary: String,                 // the one-line description shown in lists
    payload: Schema.Types.Mixed,     // type-specific body

    /** Everyone this request is about — used for "requests about me" filters. */
    subjects: [{ type: Schema.Types.ObjectId, ref: 'User', index: true }],

    attachments: [{ key: String, url: String, name: String }],

    steps: { type: [stepSchema], default: [] },
    currentStep: { type: Number, default: 0 },

    status: {
      type: String,
      enum: Object.values(REQUEST_STATUS),
      default: REQUEST_STATUS.PENDING,
      index: true,
    },
    decidedAt: Date,
    decisionNote: String,

    /** What the type handler did, once the last signature ran it. */
    applied: { type: Boolean, default: false },
    appliedResult: Schema.Types.Mixed,
  },
  { timestamps: true, versionKey: false, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

requestSchema.index({ status: 1, type: 1, createdAt: -1 });
requestSchema.index({ 'steps.approver': 1, status: 1 });

/** The step waiting for a signature right now. */
requestSchema.virtual('pendingStep').get(function pendingStep() {
  if (this.status !== REQUEST_STATUS.PENDING) return null;
  return this.steps[this.currentStep] || null;
});

/**
 * How it ended, in one place.
 *
 * The reason a request was refused used to be readable from three different
 * fields depending on who wrote it; `decisionNote` is the one scalar that is
 * always set, and this is the whole story around it — status, when, who, why.
 * Null while the request is still moving.
 */
requestSchema.virtual('decision').get(function decision() {
  if (this.status === REQUEST_STATUS.PENDING) return null;
  const signed = [...this.steps].reverse().find((s) => s.actedAt);
  return {
    status: this.status,
    note: this.decisionNote || signed?.note || null,
    at: this.decidedAt || signed?.actedAt || null,
    by: signed?.actedByName || null,
    step: signed?.label || signed?.role || null,
  };
});

/** Can this user sign the step that is currently open? */
requestSchema.methods.canAct = function canAct(user) {
  if (this.status !== REQUEST_STATUS.PENDING) return false;
  const step = this.steps[this.currentStep];
  if (!step) return false;
  if (step.approver) {
    // the approval screen populates the approver, so this may be a document
    const id = step.approver._id || step.approver;
    return String(id) === String(user.id || user._id);
  }
  return Boolean(step.role) && step.role === user.role;
};

/** Mongo filter for everything waiting on one person's signature. */
requestSchema.statics.waitingFor = (user) => ({
  status: REQUEST_STATUS.PENDING,
  steps: {
    $elemMatch: {
      status: STEP_STATUS.PENDING,
      $or: [{ approver: user.id || user._id }, { role: user.role }],
    },
  },
});

module.exports = model('Request', requestSchema);
