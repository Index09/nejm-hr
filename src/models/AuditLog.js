const { Schema, model } = require('mongoose');

/**
 * Append-only trail of anything that changes state.
 * Written through utils/audit.js so controllers stay short.
 */
const auditLogSchema = new Schema(
  {
    actor: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    actorName: String,
    actorRole: String,

    action: { type: String, required: true, index: true }, // 'attendance.correct'
    entity: { type: String, index: true },                 // 'Attendance'
    entityId: { type: Schema.Types.ObjectId, index: true },
    entityCode: String,                                    // 'EMP-0204', 'LV-0219'

    summary: String,
    before: Schema.Types.Mixed,
    after: Schema.Types.Mixed,

    ip: String,
    userAgent: String,
  },
  { timestamps: true, versionKey: false }
);

auditLogSchema.index({ createdAt: -1 });

module.exports = model('AuditLog', auditLogSchema);
