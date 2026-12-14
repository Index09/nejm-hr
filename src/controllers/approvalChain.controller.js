const ApprovalChain = require('../models/ApprovalChain');
const User = require('../models/User');
const Request = require('../models/Request');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok } = require('../utils/response');
const audit = require('../utils/audit');
const {
  REQUEST_TYPE_VALUES, REQUEST_STATUS, ROLE_VALUES, REQUEST_TYPE_LABEL,
} = require('../config/constants');

/**
 * GET /approval-chains
 * One chain per request type. Not paginated — there are fourteen, and
 * every one is listed whether or not anybody has configured it, because
 * the unconfigured ones are the point of the screen.
 */
exports.list = asyncHandler(async (_req, res) => {
  const chains = await ApprovalChain.find()
    .populate('steps.approver', 'code name nameEn role jobTitle')
    .lean();
  const byType = Object.fromEntries(chains.map((c) => [c.type, c]));

  const pending = await Request.aggregate([
    { $match: { status: REQUEST_STATUS.PENDING } },
    { $group: { _id: '$type', n: { $sum: 1 } } },
  ]);
  const pendingByType = Object.fromEntries(pending.map((p) => [p._id, p.n]));

  return ok(res, {
    chains: REQUEST_TYPE_VALUES.map((type) => ({
      type,
      configured: Boolean(byType[type]),
      pendingRequests: pendingByType[type] || 0,
      /* a name before anyone has configured one, so an unconfigured row
         reads as «إيقاف موظف شركة» rather than `stop_employee` */
      name: REQUEST_TYPE_LABEL[type] || type,
      label: REQUEST_TYPE_LABEL[type] || type,
      ...(byType[type] || { steps: [] }),
    })),
    roles: ROLE_VALUES,
  });
});

/** GET /approval-chains/:type */
exports.get = asyncHandler(async (req, res) => {
  const chain = await ApprovalChain.findOne({ type: req.params.type })
    .populate('steps.approver', 'code name nameEn role jobTitle');
  if (!chain) throw ApiError.notFound('No chain configured for this type', 'CHAIN_NOT_FOUND');
  return ok(res, { chain });
});

/**
 * PUT /approval-chains/:type
 * body: { name, steps: [{ approver? | role?, label? }] }
 *
 * Requests that are already open keep the steps they were created with — only
 * new requests see the new chain.
 */
exports.upsert = asyncHandler(async (req, res) => {
  const { type } = req.params;
  if (!REQUEST_TYPE_VALUES.includes(type)) {
    throw ApiError.badRequest('Unknown request type', 'BAD_REQUEST_TYPE');
  }

  const steps = [];
  for (const [i, step] of (req.body.steps || []).entries()) {
    if (!step.approver && !step.role) {
      throw ApiError.badRequest(`Step ${i + 1} needs an approver or a role`, 'BAD_STEP');
    }
    if (step.approver && !(await User.exists({ _id: step.approver }))) {
      throw ApiError.badRequest(`Step ${i + 1} points at an unknown employee`, 'BAD_APPROVER');
    }
    if (!step.approver && !ROLE_VALUES.includes(step.role)) {
      throw ApiError.badRequest(`Step ${i + 1} points at an unknown role`, 'BAD_ROLE');
    }
    steps.push({
      order: i + 1,
      approver: step.approver || null,
      role: step.approver ? null : step.role,
      label: step.label || null,
    });
  }

  const chain = await ApprovalChain.findOneAndUpdate(
    { type },
    { type, name: req.body.name || type, description: req.body.description, steps, active: req.body.active !== false },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  ).populate('steps.approver', 'code name nameEn role');

  audit.log(req, {
    action: 'chain.update',
    entity: 'ApprovalChain',
    entityCode: type,
    summary: `Approval chain for ${type} set to ${steps.length} step(s)`,
  });

  const stillOpen = await Request.countDocuments({ type, status: REQUEST_STATUS.PENDING });
  return ok(res, { chain, requestsKeepingTheOldChain: stillOpen }, 'Chain saved');
});
