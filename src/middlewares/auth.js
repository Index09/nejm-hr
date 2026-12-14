const ApiError = require('../utils/ApiError');
const token = require('../utils/token');
const { roleCan, roleCanReport } = require('../utils/permissions');
const { USER_STATUS } = require('../config/constants');
const User = require('../models/User');

/**
 * Verifies the JWT and puts the caller on `req.user`:
 *   { id, code, name, accountNumber, email, role, projects[] }
 *
 * Nothing is read from the database here — that is the point of a stateless
 * token. Endpoints that need the full document add `loadUser`.
 */
function authenticate(req, _res, next) {
  const raw = token.fromRequest(req);
  if (!raw) return next(ApiError.unauthorized('No token provided', 'NO_TOKEN'));

  try {
    const payload = token.verify(raw);
    req.user = {
      id: payload.id,
      code: payload.code,
      name: payload.name,
      accountNumber: payload.accountNumber,
      email: payload.email,
      role: payload.role,
      projects: payload.projects || [],
    };
    return next();
  } catch (err) {
    return next(err);
  }
}

/**
 * Permission gate. The caller needs at least one of the listed
 * "module:action" strings. The owner role always passes.
 *
 *   router.get('/', authenticate, permit('employees:view'), controller.list)
 */
function permit(...required) {
  return async (req, _res, next) => {
    if (!req.user) return next(ApiError.unauthorized());
    try {
      for (const permission of required) {
        // eslint-disable-next-line no-await-in-loop
        if (await roleCan(req.user.role, permission)) return next();
      }
      return next(
        ApiError.forbidden(
          `This account is not allowed to: ${required.join(' / ')}`,
          'PERMISSION_DENIED'
        )
      );
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Report gate. A report is DATA, and a url anyone can type is not a
 * permission — hiding the menu item on the web page protects nothing.
 *
 *   router.get('/amount', authenticate, permitReport('amount'), controller.amount)
 *
 * The report name is taken from the route when it is given, or from
 * `:report` in the path when it is not, so one line covers a whole family of
 * report routes mounted under a single handler.
 */
function permitReport(name) {
  return async (req, _res, next) => {
    if (!req.user) return next(ApiError.unauthorized());
    const report = name || req.params.report;
    if (!report) {
      return next(ApiError.badRequest('Which report?', 'NO_REPORT'));
    }
    try {
      if (await roleCanReport(req.user.role, report)) return next();
      return next(ApiError.forbidden(
        `This account is not allowed to pull the ${report} report`,
        'REPORT_DENIED'
      ));
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Loads the full user document onto `req.account` and rejects suspended
 * accounts. Used by the /me endpoints.
 */
async function loadUser(req, _res, next) {
  try {
    const user = await User.findById(req.user.id).populate('shift').populate('projects');
    if (!user) return next(ApiError.unauthorized('Account no longer exists', 'ACCOUNT_MISSING'));
    if (user.status === USER_STATUS.SUSPENDED) {
      return next(ApiError.forbidden('This account is suspended', 'ACCOUNT_SUSPENDED'));
    }
    req.account = user;
    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = { authenticate, permit, permitReport, loadUser };
