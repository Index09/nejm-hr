const router = require('express').Router();
const controller = require('../controllers/me.controller');
const requests = require('../controllers/meRequest.controller');
const field = require('../controllers/meField.controller');
const approvals = require('../controllers/meApproval.controller');
const validate = require('../middlewares/validate');
const upload = require('../middlewares/upload');
const { authenticate, loadUser } = require('../middlewares/auth');
const {
  LEAVE_TYPE,
  CORRECTION_TYPE,
  MANUAL_REASON,
  MOVEMENT,
  EXTRA_TYPE,
  STOP_REASON,
} = require('../config/constants');

/* ------------------------------------------------------------------
 * Mobile self-service. Everything here is scoped to the signed-in account,
 * so the rules table is not consulted — the token already says who it is.
 * ------------------------------------------------------------------ */
router.use(authenticate, loadUser);

/* home + profile */
router.get('/home', controller.home);
router.get('/profile', controller.profile);
router.post('/avatar', upload.single('file'), controller.uploadAvatar);
router.get('/projects', controller.projects);
router.get('/schedule', controller.schedule);

/* punch */
router.get('/punch/context', controller.punchContext);
router.post(
  '/punch/in',
  validate({ lat: { required: true, type: 'number' }, lng: { required: true, type: 'number' } }),
  controller.punchIn
);
router.post(
  '/punch/out',
  validate({ lat: { required: true, type: 'number' }, lng: { required: true, type: 'number' } }),
  controller.punchOut
);

/* my attendance record */
router.get('/attendance', controller.attendance);

/* my requests */
router.get('/requests', requests.requests);
router.get('/requests/:id', requests.getRequest);
router.post('/requests/:id/cancel', requests.cancelRequest);

router.post(
  '/requests/leave',
  validate({
    type: { required: true, enum: Object.values(LEAVE_TYPE) },
    fromKey: { required: true, dayKey: true },
    toKey: { required: true, dayKey: true },
    // reason is optional: the form calls it "notes", and the controller
    // falls back to the leave type when it is left blank
  }),
  requests.requestLeave
);

router.post(
  '/requests/correction',
  validate({
    dayKey: { required: true, dayKey: true },
    correctionType: { required: true, enum: Object.values(CORRECTION_TYPE) },
    reason: { required: true },
  }),
  requests.requestCorrection
);

router.post(
  '/requests/other',
  validate({
    category: { required: true },
    title: { required: true },
    details: { required: true },
  }),
  requests.requestOther
);

router.post(
  '/requests/device',
  validate({ deviceId: { required: true }, model: { required: true } }),
  requests.requestDevice
);

router.post(
  '/requests/manual',
  validate({
    users: { required: true, type: 'array', min: 1 },
    dayKey: { required: true, dayKey: true },
    projectId: { required: true },
    movement: { required: true, enum: Object.values(MOVEMENT) },
    reason: { required: true, enum: Object.values(MANUAL_REASON) },
  }),
  requests.requestManualAttendance
);

router.post(
  '/requests/extras',
  validate({
    type: { required: true, enum: Object.values(EXTRA_TYPE) },
    dayKey: { required: true, dayKey: true },
    projectId: { required: true },
    items: { required: true, type: 'array', min: 1 },
  }),
  field.requestExtras
);

router.post(
  '/requests/safety',
  validate({ items: { required: true, type: 'array', min: 1 } }),
  field.requestSafety
);

/* ---- what the engineer signs ---- */
router.get('/approvals', approvals.approvals);
router.get('/approvals/count', approvals.approvalsCount);
router.get('/approvals/:id', approvals.getApproval);
router.post('/approvals/:id/approve', approvals.approve);
router.post('/approvals/:id/reject', approvals.reject);

/* ---- safety stock ---- */
router.get('/safety/catalog', field.safetyCatalog);

/* ---- hired labour ---- */
router.get('/rentals', field.rentals);
router.post(
  '/rentals',
  validate({
    projectId: { required: true },
    name: { required: true, minLength: 2 },
    job: { required: true, minLength: 2 },
    dailyRate: { required: true, type: 'number', min: 1 },
    startKey: { dayKey: true },
  }),
  field.addRental
);
router.post(
  '/rentals/attendance',
  validate({
    projectId: { required: true },
    workers: { required: true, type: 'array', min: 1 },
  }),
  field.rentalAttendance
);
router.post(
  '/rentals/:id/stop',
  validate({ reason: { enum: Object.values(STOP_REASON) } }),
  field.stopRental
);

/* ---- machines ---- */
router.get('/equipment', field.equipment);
router.post('/equipment/assign', validate({ projectId: { required: true } }), field.equipmentAssign);
router.post('/equipment/:id/status', field.equipmentStatus);
router.post('/equipment/:id/release', field.equipmentRelease);

/* team (engineer / supervisor) */
router.get('/team', controller.team);
router.post('/team', approvals.saveTeam);

/* inbox — circulars, warnings, tasks and letters addressed to me */
router.get('/messages', approvals.sentMessages);
/* writing back on something I sent — the other half of the conversation */
router.post(
  '/messages/:id/reply',
  validate({ reply: { required: true, minLength: 1 } }),
  approvals.replyOnSent
);
router.post(
  '/inbox',
  validate({ subject: { required: true, minLength: 2 }, body: { required: true, minLength: 2 } }),
  approvals.composeMessage
);
router.get('/inbox', (req, res, next) =>
  (req.query.box === 'sent' || req.query.type === 'mine'
    ? approvals.sentMessages
    : controller.inbox)(req, res, next));
router.get('/inbox/:id', controller.readInboxMessage);
router.post(
  '/inbox/:id/reply',
  validate({ reply: { required: true, minLength: 2 } }),
  controller.replyToMessage
);

/* my records */
router.get('/custody', controller.myCustody);
router.get('/documents', controller.myDocuments);

/* notifications */
router.get('/notifications', controller.notifications);
router.post('/notifications/read-all', controller.readAllNotifications);
router.post('/notifications/:id/read', controller.readNotification);
router.post(
  '/device/push-token',
  validate({ pushToken: { required: true } }),
  controller.savePushToken
);

module.exports = router;
