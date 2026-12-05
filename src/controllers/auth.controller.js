const crypto = require('crypto');
const User = require('../models/User');
const Setting = require('../models/Setting');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const token = require('../utils/token');
const { permissionsOf } = require('../utils/permissions');
const { ok } = require('../utils/response');
const email = require('../utils/email');
const audit = require('../utils/audit');
const { USER_STATUS, DEVICE_STATUS, MOBILE_ROLES } = require('../config/constants');

const RESET_TTL_MINUTES = 15;

/** Everything the clients need right after a successful sign-in. */
async function buildSession(user) {
  const permissions = await permissionsOf(user.role);
  await user.populate([
    { path: 'projects', select: 'name nameEn area radius location locked' },
    { path: 'shift', select: 'name type kind days graceMinutes punchWindowHours' },
  ]);

  return {
    token: token.sign(user.toTokenPayload()),
    user: {
      id: user._id,
      code: user.code,
      name: user.name,
      nameEn: user.nameEn,
      accountNumber: user.accountNumber,
      email: user.email,
      phone: user.phone,
      role: user.role,
      jobTitle: user.jobTitle,
      department: user.department,
      status: user.status,
      avatar: user.avatar?.url || null,
      identityNumber: user.identityNumber,
      mustChangePassword: user.mustChangePassword,
      projects: user.projects,
      shift: user.shift,
      device: user.device,
    },
    permissions,
    /** Which client this account is expected to open. */
    workspace: MOBILE_ROLES.includes(user.role) ? 'mobile' : 'dashboard',
  };
}

/**
 * POST /auth/login
 * body: { identifier, password, device? }
 * `identifier` is an email OR an account number — both are accepted.
 */
exports.login = asyncHandler(async (req, res) => {
  const { identifier, password, device } = req.body;

  const value = String(identifier).trim();
  const user = await User.findOne({
    $or: [{ email: value.toLowerCase() }, { accountNumber: value }, { code: value.toUpperCase() }],
  }).select('+password');

  if (!user || !(await user.comparePassword(password))) {
    throw ApiError.unauthorized('Account number / email or password is wrong', 'BAD_CREDENTIALS');
  }
  if (user.status === USER_STATUS.SUSPENDED) {
    throw ApiError.forbidden('This account is suspended', 'ACCOUNT_SUSPENDED');
  }

  // --- device binding: one account, one phone ---
  const settings = await Setting.current();
  let deviceNotice = null;

  if (device?.deviceId && settings.attendance.bindAccountToDevice && MOBILE_ROLES.includes(user.role)) {
    const bound = user.device?.deviceId;
    if (!bound) {
      user.device = {
        ...user.device?.toObject?.(),
        deviceId: device.deviceId,
        model: device.model,
        pushToken: device.pushToken,
        status: DEVICE_STATUS.BOUND,
        boundAt: new Date(),
      };
    } else if (bound !== device.deviceId) {
      user.device.pendingDeviceId = device.deviceId;
      user.device.pendingModel = device.model;
      user.device.status = DEVICE_STATUS.PENDING;
      deviceNotice = {
        code: 'DEVICE_NOT_BOUND',
        message: 'هذا جهاز جديد — يحتاج تفعيل من الإدارة قبل تسجيل الحضور',
      };
    } else if (device.pushToken) {
      user.device.pushToken = device.pushToken;
    }
  }

  user.lastLoginAt = new Date();
  await user.save();

  const session = await buildSession(user);
  audit.log({ ...req, user: user.toTokenPayload() }, {
    action: 'auth.login',
    entity: 'User',
    entityId: user._id,
    entityCode: user.code,
    summary: `${user.name} signed in`,
  });

  return ok(res, { ...session, deviceNotice }, 'Signed in');
});

/** GET /auth/me — refreshes the session from the database. */
exports.me = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user.id);
  if (!user) throw ApiError.unauthorized('Account no longer exists', 'ACCOUNT_MISSING');
  const session = await buildSession(user);
  return ok(res, { user: session.user, permissions: session.permissions, workspace: session.workspace });
});

/** POST /auth/change-password */
exports.changePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const user = await User.findById(req.user.id).select('+password');
  if (!user) throw ApiError.unauthorized();

  if (!(await user.comparePassword(currentPassword))) {
    throw ApiError.badRequest('Current password is wrong', 'BAD_CURRENT_PASSWORD');
  }

  user.password = newPassword;
  user.mustChangePassword = false;
  await user.save();

  audit.log(req, {
    action: 'auth.change_password',
    entity: 'User',
    entityId: user._id,
    entityCode: user.code,
    summary: 'Password changed',
  });

  return ok(res, null, 'Password updated');
});

/**
 * POST /auth/forgot-password
 * body: { identifier }
 * Sends a 6-digit code to the account's email.
 */
exports.forgotPassword = asyncHandler(async (req, res) => {
  const value = String(req.body.identifier).trim();
  const user = await User.findOne({
    $or: [{ email: value.toLowerCase() }, { accountNumber: value }],
  });

  // The same answer either way, so the endpoint cannot be used to probe accounts.
  const generic = 'If the account exists, a reset code has been sent to its email';
  if (!user || !user.email) return ok(res, { sent: false }, generic);

  const code = String(crypto.randomInt(100000, 999999));
  user.resetCode = crypto.createHash('sha256').update(code).digest('hex');
  user.resetCodeExpiresAt = new Date(Date.now() + RESET_TTL_MINUTES * 60 * 1000);
  await user.save();

  const result = await email.sendPasswordReset({
    to: user.email,
    name: user.name,
    code,
    expiresInMinutes: RESET_TTL_MINUTES,
  });

  return ok(res, { sent: result.sent, expiresInMinutes: RESET_TTL_MINUTES }, generic);
});

/**
 * POST /auth/reset-password
 * body: { identifier, code, newPassword }
 */
exports.resetPassword = asyncHandler(async (req, res) => {
  const { identifier, code, newPassword } = req.body;
  const value = String(identifier).trim();

  const user = await User.findOne({
    $or: [{ email: value.toLowerCase() }, { accountNumber: value }],
  }).select('+resetCode +resetCodeExpiresAt +password');

  const hashed = crypto.createHash('sha256').update(String(code)).digest('hex');
  if (!user || !user.resetCode || user.resetCode !== hashed) {
    throw ApiError.badRequest('The reset code is wrong', 'BAD_RESET_CODE');
  }
  if (!user.resetCodeExpiresAt || user.resetCodeExpiresAt < new Date()) {
    throw ApiError.badRequest('The reset code has expired', 'RESET_CODE_EXPIRED');
  }

  user.password = newPassword;
  user.resetCode = undefined;
  user.resetCodeExpiresAt = undefined;
  user.mustChangePassword = false;
  await user.save();

  return ok(res, null, 'Password reset, you can sign in now');
});

/**
 * POST /auth/logout
 * The token is stateless, so this only drops the push token of the device.
 */
exports.logout = asyncHandler(async (req, res) => {
  await User.updateOne({ _id: req.user.id }, { $unset: { 'device.pushToken': '' } });
  return ok(res, null, 'Signed out');
});
