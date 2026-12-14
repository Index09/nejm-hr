const Request = require('../models/Request');
const approval = require('./approval');
const strings = require('../config/strings');
const {
  REQUEST_TYPE,
  REQUEST_STATUS,
  DEVICE_STATUS,
} = require('../config/constants');

/**
 * The phone a login came from, however the client spelled it.
 *
 * The mobile app sends flat `device_id` / `device_name`; the dashboard
 * and the older builds send a nested `device` object. Both are the same
 * two facts, and a login must not fail because of which shape arrived.
 */
function readDevice(body = {}) {
  const d = body.device || {};
  return {
    deviceId: body.device_id || body.deviceId || d.deviceId || d.id || null,
    model: body.device_name || body.deviceName || d.model || d.name || null,
    pushToken: body.push_token || body.pushToken || d.pushToken || null,
  };
}

/**
 * Asks the administration to activate a phone for this man, unless he
 * has already asked.
 *
 * Reusing the open request rather than raising a second is the whole
 * point: a man who cannot sign in will try again, and three taps would
 * otherwise put three identical requests in front of the owner, each
 * needing its own signature.
 *
 * Marks the account PENDING with the phone waiting on it. The account
 * is NOT bound here — that happens when the request is approved, which
 * is what the approval is for.
 */
async function ensureDeviceRequest(user, { deviceId, model, lang } = {}) {
  if (!deviceId) return { request: null, reused: false };

  const open = await Request.findOne({
    requester: user._id,
    type: REQUEST_TYPE.DEVICE,
    status: REQUEST_STATUS.PENDING,
  });

  /* the same phone, asked for again — his own request, not a new one */
  if (open && String(open.payload?.deviceId) === String(deviceId)) {
    return { request: open, reused: true };
  }

  /*
   * A pending request for a DIFFERENT phone is cancelled: he is holding
   * the new one now, and leaving both open would have the owner
   * approving a phone nobody is carrying.
   */
  if (open) {
    open.status = REQUEST_STATUS.CANCELLED;
    open.decisionNote = 'طلب جهاز أحدث منه';
    await open.save();
  }

  const was = user.device?.model || user.device?.deviceId;
  user.device = {
    ...(user.device?.toObject?.() || user.device || {}),
    pendingDeviceId: deviceId,
    pendingModel: model,
    status: DEVICE_STATUS.PENDING,
  };
  await user.save();

  const request = await approval.createRequest({
    type: REQUEST_TYPE.DEVICE,
    requester: user,
    title: strings.t(lang, 'requestTitle', 'device'),
    summary: `جهاز جديد: ${model || deviceId}${was ? ` بدل ${was}` : ''}`,
    subjects: [user._id],
    payload: { userId: user._id, deviceId, model },
  });

  return { request, reused: false };
}

module.exports = { readDevice, ensureDeviceRequest };
