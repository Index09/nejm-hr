const { Schema, model } = require('mongoose');
const { REQUEST_TYPE_VALUES } = require('../config/constants');

/**
 * Who signs what, in order. One chain per request type.
 *
 * A step points either at a named person (`approver`) or at a role — "whoever
 * is the owner", "whoever is the project manager".
 */
const stepSchema = new Schema(
  {
    order: { type: Number, required: true },
    approver: { type: Schema.Types.ObjectId, ref: 'User' },
    role: String,
    label: String,
  },
  { _id: false }
);

const approvalChainSchema = new Schema(
  {
    type: { type: String, enum: REQUEST_TYPE_VALUES, required: true, unique: true, index: true },
    name: { type: String, required: true },
    description: String,
    steps: { type: [stepSchema], default: [] },
    active: { type: Boolean, default: true },
  },
  { timestamps: true, versionKey: false }
);

module.exports = model('ApprovalChain', approvalChainSchema);
