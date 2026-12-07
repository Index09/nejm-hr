const Notification = require('../models/Notification');

/*
 * In-app notifications only.
 *
 * utils/firebase.js is where push would go — intentionally NOT called from here.
 * To switch push on later, add `firebase.sendToUser(user, payload)` below.
 */

/** One notification for one user. */
async function push(userId, { type, title, body, entity, entityId, entityCode, data }) {
  if (!userId) return null;
  try {
    return await Notification.create({
      user: userId,
      type,
      title,
      body,
      entity,
      entityId,
      entityCode,
      data,
    });
  } catch (err) {
    console.error('[notify] failed:', err.message);
    return null;
  }
}

/** Same notification for many users, in one insert. */
async function pushMany(userIds = [], payload) {
  const ids = [...new Set(userIds.filter(Boolean).map(String))];
  if (!ids.length) return [];
  try {
    return await Notification.insertMany(
      ids.map((user) => ({ user, ...payload })),
      { ordered: false }
    );
  } catch (err) {
    console.error('[notify] bulk failed:', err.message);
    return [];
  }
}

module.exports = { push, pushMany };
