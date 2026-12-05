const Request = require('../models/Request');
const User = require('../models/User');
const Custody = require('../models/Custody');
const Document = require('../models/Document');
const Leave = require('../models/Leave');

const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, created, paginated } = require('../utils/response');
const { getPage, paginateQuery } = require('../utils/paginate');
const approval = require('../utils/approval');
const time = require('../utils/time');
const {
  REQUEST_TYPE,
  REQUEST_STATUS,
  CUSTODY_STATUS,
  USER_STATUS,
} = require('../config/constants');

/*
 * A clearance IS a request of type `clearance` — the approval engine already
 * gives it a code, ordered approvers and a signature trail, so there is no
 * separate collection to keep in step with it.
 */

/**
 * Everything that has to be settled before a man can leave. The same function
 * answers the preview endpoint and guards the create, so what HR is shown is
 * exactly what is enforced.
 */
async function outstandingFor(userId) {
  const [custody, documents, leaves] = await Promise.all([
    Custody.find({ holder: userId, status: CUSTODY_STATUS.WITH }).select('code item serial value').lean(),
    Document.find({ user: userId, active: true }).select('code type expiryKey').lean(),
    Leave.find({ user: userId, status: 'active' }).select('code type fromKey toKey').lean(),
  ]);

  return {
    custody,
    documents,
    leaves,
    custodyValue: custody.reduce((n, c) => n + (c.value || 0), 0),
    clear: custody.length === 0,
  };
}

/** GET /clearance/check/:userId — run this before raising anything. */
exports.check = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.userId).select('code name accountNumber status').lean();
  if (!user) throw ApiError.notFound('Employee not found', 'USER_NOT_FOUND');

  return ok(res, { user, ...(await outstandingFor(user._id)) });
});

/** GET /clearance */
exports.list = asyncHandler(async (req, res) => {
  const { page } = getPage(req);
  const filter = { type: REQUEST_TYPE.CLEARANCE };
  if (req.query.status) filter.status = req.query.status;

  const result = await paginateQuery(Request, filter, {
    page,
    sort: { createdAt: -1 },
    populate: [
      { path: 'requester', select: 'code name' },
      { path: 'subjects', select: 'code name accountNumber jobTitle' },
    ],
  });
  return paginated(res, result);
});

/**
 * POST /clearance
 * body: { userId, reason, lastDayKey?, force? }
 *
 * Refused while company property is still in his name — that is the whole
 * point of an end-of-service clearance. `force` is there for the case where
 * the item is genuinely written off, and it is recorded on the request.
 */
exports.create = asyncHandler(async (req, res) => {
  const user = await User.findById(req.body.userId).select('code name accountNumber').lean();
  if (!user) throw ApiError.badRequest('That employee does not exist', 'USER_NOT_FOUND');

  const open = await Request.findOne({
    type: REQUEST_TYPE.CLEARANCE,
    status: REQUEST_STATUS.PENDING,
    subjects: user._id,
  });
  if (open) throw ApiError.conflict('A clearance is already running for him', 'CLEARANCE_PENDING');

  const outstanding = await outstandingFor(user._id);
  if (!outstanding.clear && req.body.force !== true) {
    throw ApiError.conflict(
      `${outstanding.custody.length} item(s) are still in his name: ${outstanding.custody.map((c) => c.item).join('، ')}`,
      'CUSTODY_OUTSTANDING'
    );
  }

  const request = await approval.createRequest({
    type: REQUEST_TYPE.CLEARANCE,
    requester: req.account,
    title: 'إخلاء طرف',
    summary: `${user.name} — ${req.body.reason}`,
    payload: {
      userId: String(user._id),
      reason: req.body.reason,
      lastDayKey: req.body.lastDayKey || time.dayKey(),
      forcedWithCustody: !outstanding.clear,
      custodyAtRequest: outstanding.custody.map((c) => `${c.code} ${c.item}`),
    },
    subjects: [user._id],
  });

  return created(res, { request, outstanding }, 'Clearance sent for approval');
});

/** GET /clearance/:id — the request plus what is still outstanding now. */
exports.get = asyncHandler(async (req, res) => {
  const request = await Request.findById(req.params.id)
    .populate('requester', 'code name')
    .populate('subjects', 'code name accountNumber jobTitle status endDate');
  if (!request || request.type !== REQUEST_TYPE.CLEARANCE) {
    throw ApiError.notFound('Clearance not found', 'CLEARANCE_NOT_FOUND');
  }

  const subject = request.subjects[0];
  return ok(res, {
    clearance: request,
    outstanding: subject ? await outstandingFor(subject._id) : null,
    finished: request.status === REQUEST_STATUS.APPROVED
      && subject?.status === USER_STATUS.SUSPENDED,
  });
});

module.exports.outstandingFor = outstandingFor;
