const Request = require('../models/Request');
const ApprovalChain = require('../models/ApprovalChain');
const User = require('../models/User');
const ApiError = require('./ApiError');
const { nextYearlyCode } = require('./code');
const notify = require('./notify');
const {
  REQUEST_STATUS,
  STEP_STATUS,
  REQUEST_CODE_PREFIX,
  NOTIFICATION_TYPE,
  ROLES,
  USER_STATUS,
} = require('../config/constants');

/* ------------------------------------------------------------------
 * The approval engine. Every request type uses it; only the side effect
 * that runs on final approval differs (see utils/requestHandlers.js).
 * ------------------------------------------------------------------ */

/**
 * Copies the configured chain into the request's own steps.
 * With no chain configured the request goes to the owner, so nothing gets stuck.
 */
async function buildSteps(type) {
  const chain = await ApprovalChain.findOne({ type, active: true }).lean();
  const source = chain?.steps?.length
    ? [...chain.steps].sort((a, b) => a.order - b.order)
    : [{ role: ROLES.OWNER, label: 'مالك النظام' }];

  return source.map((step, i) => ({
    order: i + 1,
    approver: step.approver || null,
    role: step.approver ? null : step.role,
    label: step.label,
    status: i === 0 ? STEP_STATUS.PENDING : STEP_STATUS.WAITING,
  }));
}

/** Creates a request and opens its first step. */
async function createRequest({
  type,
  requester,
  project = null,
  title = null,
  summary = '',
  payload = {},
  subjects = [],
  attachments = [],
}) {
  const request = await Request.create({
    code: await nextYearlyCode(REQUEST_CODE_PREFIX[type] || 'RQ'),
    type,
    requester: requester._id || requester,
    project,
    title,
    summary,
    payload,
    subjects,
    attachments,
    steps: await buildSteps(type),
    status: REQUEST_STATUS.PENDING,
  });

  await notifyApprovers(request, requester.name);
  return request;
}

/** Tells whoever has to sign next that something is waiting. */
async function notifyApprovers(request, requesterName = '') {
  const step = request.steps[request.currentStep];
  if (!step) return;

  let targets = [step.approver];
  if (!step.approver && step.role) {
    const holders = await User.find({ role: step.role, status: USER_STATUS.ACTIVE }).select('_id').lean();
    targets = holders.map((h) => h._id);
  }

  await notify.pushMany(targets, {
    type: NOTIFICATION_TYPE.APPROVAL_WAITING,
    title: `طلب بانتظار اعتمادك — ${request.code}`,
    body: requesterName ? `${requesterName}: ${request.summary}` : request.summary,
    entity: 'Request',
    entityId: request._id,
    entityCode: request.code,
  });
}

/** Marks the open step and refuses anyone whose turn it is not. */
function signStep(request, actor, status, note) {
  if (request.status !== REQUEST_STATUS.PENDING) {
    throw ApiError.badRequest('This request has already been decided', 'REQUEST_CLOSED');
  }
  if (!request.canAct(actor)) {
    throw ApiError.forbidden('It is not your turn to sign this request', 'NOT_YOUR_STEP');
  }

  const step = request.steps[request.currentStep];
  step.status = status;
  step.actedBy = actor.id || actor._id;
  step.actedByName = actor.name;
  step.actedAt = new Date();
  step.note = note;
  return step;
}

/**
 * Signs the open step. The last signature approves the request and runs its
 * type handler, which is where the request actually changes the world.
 */
async function approve(request, actor, note = '') {
  signStep(request, actor, STEP_STATUS.APPROVED, note);

  if (request.currentStep < request.steps.length - 1) {
    request.currentStep += 1;
    request.steps[request.currentStep].status = STEP_STATUS.PENDING;
    await request.save();
    await notifyApprovers(request);
    return { request, finished: false };
  }

  request.status = REQUEST_STATUS.APPROVED;
  request.decidedAt = new Date();
  request.decisionNote = note;
  await request.save();

  // the side effect — this is what makes a request more than a row
  // eslint-disable-next-line global-require
  const result = await require('./requestHandlers').run(request);
  /* A handler that says it did nothing must not leave the request
     claiming otherwise. Handlers that report no verdict are taken at
     their word, as they were before. */
  request.applied = result?.applied !== false;
  request.appliedResult = result;
  await request.save();

  await notify.push(request.requester, {
    type: NOTIFICATION_TYPE.REQUEST_APPROVED,
    title: `تمت الموافقة على طلبك ${request.code}`,
    body: request.summary,
    entity: 'Request',
    entityId: request._id,
    entityCode: request.code,
  });

  return { request, finished: true, result };
}

/** Rejects at the open step. The whole request stops there. */
async function reject(request, actor, note = '') {
  signStep(request, actor, STEP_STATUS.REJECTED, note);

  request.status = REQUEST_STATUS.REJECTED;
  request.decidedAt = new Date();
  request.decisionNote = note;
  await request.save();

  await notify.push(request.requester, {
    type: NOTIFICATION_TYPE.REQUEST_REJECTED,
    title: `تم رفض طلبك ${request.code}`,
    body: note || request.summary,
    entity: 'Request',
    entityId: request._id,
    entityCode: request.code,
  });

  return { request };
}

/** The requester may pull a request back while nobody has signed it. */
async function cancel(request, actor, note = '') {
  if (request.status !== REQUEST_STATUS.PENDING) {
    throw ApiError.badRequest('This request has already been decided', 'REQUEST_CLOSED');
  }
  if (String(request.requester) !== String(actor.id)) {
    throw ApiError.forbidden('Only the person who raised the request can cancel it', 'NOT_REQUESTER');
  }
  if (request.steps.some((s) => s.status === STEP_STATUS.APPROVED)) {
    throw ApiError.badRequest('The request is already being approved', 'ALREADY_SIGNED');
  }

  request.status = REQUEST_STATUS.CANCELLED;
  request.decidedAt = new Date();
  request.decisionNote = note;
  await request.save();
  return { request };
}

module.exports = { createRequest, approve, reject, cancel };
