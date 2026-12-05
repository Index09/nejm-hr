const AuditLog = require('../models/AuditLog');

/**
 * Writes one audit row. Fire-and-forget: a failed log must never break the
 * request that produced it.
 *
 * log(req, { action, entity, entityId, entityCode, summary, before, after })
 */
function log(req, payload) {
  const actor = req?.user;
  return AuditLog.create({
    actor: actor?.id || actor?._id || null,
    actorName: actor?.name || null,
    actorRole: actor?.role || null,
    ip: req?.ip,
    userAgent: req?.headers?.['user-agent'],
    ...payload,
  }).catch((err) => console.error('[audit] failed:', err.message));
}

module.exports = { log };
