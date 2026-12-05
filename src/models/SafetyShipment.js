const { Schema, model } = require('mongoose');
const { SHIPMENT_STATUS } = require('../config/constants');

/**
 * Stock coming IN from a supplier. It is created as `expected` and changes
 * nothing; receiving it is the single moment stock goes up, and it can only
 * happen once (`receivedAt` guards the second attempt).
 */
const safetyShipmentSchema = new Schema(
  {
    code: { type: String, unique: true, index: true },   // IN-0031
    supplier: { type: String, required: true, trim: true },
    expectedKey: String,                                 // YYYY-MM-DD
    invoiceNo: String,

    lines: [
      {
        _id: false,
        item: { type: Schema.Types.ObjectId, ref: 'SafetyItem', required: true },
        itemName: String,                                // frozen for the paper trail
        quantity: { type: Number, required: true, min: 1 },
      },
    ],

    status: {
      type: String,
      enum: Object.values(SHIPMENT_STATUS),
      default: SHIPMENT_STATUS.EXPECTED,
      index: true,
    },
    receivedAt: Date,
    receivedBy: { type: Schema.Types.ObjectId, ref: 'User' },

    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    note: String,
  },
  { timestamps: true, versionKey: false }
);

module.exports = model('SafetyShipment', safetyShipmentSchema);
