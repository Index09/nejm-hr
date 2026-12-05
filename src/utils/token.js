const jwt = require('jsonwebtoken');
const env = require('../config/env');

/**
 * Stateless JWT. The token carries the role string and enough user info that
 * most endpoints never have to re-read the user document. Permissions are NOT
 * in the token — they are looked up live from the Role collection so that
 * editing a role takes effect immediately.
 */
function sign(payload, expiresIn = env.jwtExpiresIn) {
  return jwt.sign(payload, env.jwtSecret, { expiresIn });
}

function verify(token) {
  return jwt.verify(token, env.jwtSecret);
}

/** Pulls the raw token out of `Authorization: Bearer <token>`. */
function fromRequest(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  return null;
}

module.exports = { sign, verify, fromRequest };
