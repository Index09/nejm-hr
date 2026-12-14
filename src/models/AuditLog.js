const { Schema, model } = require('mongoose');
const env = require('../config/env');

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

/*
 * Newest first — every screen that reads this reads it that way.
 *
 * It is also the expiry. MongoDB will not hold two indexes on the same
 * field with different options, so the TTL has to ride on this one
 * rather than sit beside it; a TTL index is an ordinary index as well,
 * so nothing is lost by combining them.
 *
 * MongoDB then deletes rows older than the retention on its own, about
 * once a minute, with no job to schedule and nothing to go wrong while
 * nobody is looking.
 *
 * AUDIT_RETENTION_DAYS=0 keeps everything for ever. Think before
 * shortening it: this trail is what answers "who changed that man's
 * salary", sometimes long after the fact, and once a row expires it is
 * gone with no copy anywhere.
 */
const retentionDays = Number(env.auditRetentionDays);
auditLogSchema.index(
  { createdAt: -1 },
  retentionDays > 0 ? { expireAfterSeconds: Math.round(retentionDays * 86400) } : {}
);

module.exports = model('AuditLog', auditLogSchema);
