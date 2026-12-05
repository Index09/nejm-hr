const { Schema, model } = require('mongoose');

/** Sequence holder for human-readable codes. One document per key. */
const counterSchema = new Schema(
  {
    key: { type: String, required: true, unique: true, index: true },
    value: { type: Number, default: 0 },
  },
  { timestamps: true, versionKey: false }
);

module.exports = model('Counter', counterSchema);
