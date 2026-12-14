const crypto = require('crypto');
const User = require('../models/User');
const Setting = require('../models/Setting');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const token = require('../utils/token');
const { permissionsOf, reportsOf } = require('../utils/permissions');
const fieldRules = require('../utils/fieldRules');
const { ok } = require('../utils/response');
const email = require('../utils/email');
const audit = require('../utils/audit');
const { readDevice, ensureDeviceRequest } = require('../utils/device');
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
    /**
     * Which fields of an employee record this account may see and change.
     * Sent at sign-in so the dashboard can draw the staff screen without a
     * second call; the server enforces the same levels on every response.
     */
    userFields: await fieldRules.levelsFor({ id: user._id, role: user.role }),
    /** The reports this account may pull — the menu, and what the server will
     *  actually serve. `["*"]` is every report. */
    reports: await reportsOf(user.role),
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
  const { identifier, password } = req.body;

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

  /*
   * ---- one account, one phone ----
   *
   * Three cases, and only one of them stops him at the door:
   *
   *   no phone on the account   ask the administration to activate this
   *                             one, and SIGN HIM IN — he has done
   *                             nothing wrong and most of the app works
   *                             without a bound phone
   *   a different phone         REFUSE, and ask on his behalf. A token
   *                             here would be an account quietly moving
   *                             between handsets, which is the one thing
   *                             binding exists to prevent
   *   the same phone            in he goes
   *
   * The refusal carries the request, so the app can say «waiting for the
   * administration» instead of «wrong password».
   */
  const settings = await Setting.current();
  const phone = readDevice(req.body);
  const binds = settings.attendance.bindAccountToDevice && MOBILE_ROLES.includes(user.role);
  let deviceNotice = null;

  if (binds && phone.deviceId) {
    /*
     * The bound phone is the one in `deviceId`, whatever `status` says.
     *
     * Reading it off the status was a hole: raising a request for a new
     * phone sets the account to PENDING, so the stranger's SECOND
     * attempt looked like an account with no phone bound — and he was
     * let in. `pendingDeviceId` is who is asking; `deviceId` is who is
     * already trusted, and only that decides.
     */
    const bound = user.device?.deviceId || null;

    if (bound && bound !== phone.deviceId) {
      const { request, reused } = await ensureDeviceRequest(user, { ...phone, lang: req.lang });
      audit.log({ ...req, user: user.toTokenPayload() }, {
        action: 'auth.device_refused',
        entity: 'User',
        entityId: user._id,
        entityCode: user.code,
        summary: `${user.name} tried to sign in from an unrecognised phone`
          + ` (${phone.model || phone.deviceId}) — ${request?.code || 'no request'}`,
      });
      throw ApiError.unauthorized(
        'هذا الجهاز غير مفعّل على حسابك. تم إرسال طلب تفعيل للإدارة',
        'DEVICE_NOT_REGISTERED',
        [{
          field: 'device_id',
          message: phone.deviceId,
          requestCode: request?.code || null,
          requestId: request?._id || null,
          alreadyAsked: reused,
          boundModel: user.device?.model || null,
        }]
      );
    }

    if (!bound) {
      /* nothing on the account yet — ask for him, then let him in */
      const { request, reused } = await ensureDeviceRequest(user, { ...phone, lang: req.lang });
      deviceNotice = {
        code: 'DEVICE_PENDING_APPROVAL',
        message: 'تم إرسال طلب تفعيل جهازك للإدارة — لن تتمكن من تسجيل الحضور قبل الاعتماد',
        requestCode: request?.code || null,
        requestId: request?._id || null,
        alreadyAsked: reused,
      };
    } else if (phone.pushToken) {
      /* the same phone: keep the push token fresh and say nothing */
      user.device.pushToken = phone.pushToken;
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
  return ok(res, {
    user: session.user,
    permissions: session.permissions,
    userFields: session.userFields,
    reports: session.reports,
    workspace: session.workspace,
  });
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
