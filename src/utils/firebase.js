const env = require('../config/env');

/* ------------------------------------------------------------------
 * Firebase Cloud Messaging.
 *
 * NOT WIRED ON PURPOSE. Nothing calls this — notifications are stored in the
 * Notification collection and read back over the API. To switch push on, call
 * `sendToUser` from utils/notify.js and nothing else has to change.
 * ------------------------------------------------------------------ */

const FCM_ENDPOINT = 'https://fcm.googleapis.com/fcm/send';

/** Sends one notification to a user's registered device. */
async function sendToUser(user, { title, body, data = {} }) {
  const token = user?.device?.pushToken;
  if (!env.firebase.serverKey) return { sent: false, skipped: 'firebase not configured' };
  if (!token) return { sent: false, skipped: 'no device token' };

  try {
    const res = await fetch(FCM_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `key=${env.firebase.serverKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ to: token, notification: { title, body }, data, priority: 'high' }),
    });
    return { sent: res.ok };
  } catch (err) {
    console.error('[firebase] push failed:', err.message);
    return { sent: false, error: err.message };
  }
}

module.exports = { sendToUser };
