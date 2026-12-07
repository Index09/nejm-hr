const { Schema, model } = require('mongoose');
const { NOTIFICATION_TYPE } = require('../config/constants');

/**
 * In-app notification feed. The push transport (utils/firebase.js) exists but is
 * deliberately not called — these rows are read back over the API instead.
 */
const notificationSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: { type: String, enum: Object.values(NOTIFICATION_TYPE), required: true },

    title: { type: String, required: true },
    body: String,

    // what to open when the notification is tapped
    entity: String,
    entityId: { type: Schema.Types.ObjectId },
    entityCode: String,
    /** Anything else the app needs to route the tap. Read through the
     *  `data` the list builds, never straight off the row. */
    data: Schema.Types.Mixed,

    readAt: Date,
  },
  { timestamps: true, versionKey: false }
);

notificationSchema.index({ user: 1, readAt: 1, createdAt: -1 });

module.exports = model('Notification', notificationSchema);
