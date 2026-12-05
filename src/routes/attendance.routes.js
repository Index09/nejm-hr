const router = require('express').Router();
const controller = require('../controllers/attendance.controller');
const validate = require('../middlewares/validate');
const { authenticate, permit } = require('../middlewares/auth');
const { MOVEMENT } = require('../config/constants');

router.use(authenticate);

router.get('/', permit('attendance:view'), controller.list);
router.get('/summary', permit('attendance:view'), controller.summary);
router.get('/board', permit('attendance:view'), controller.board);
router.get('/user/:userId', permit('attendance:view'), controller.byUser);

router.post(
  '/manual',
  permit('manual_attendance:create'),
  validate({
    users: { required: true, type: 'array', min: 1 },
    dayKey: { required: true, dayKey: true },
    movement: { enum: Object.values(MOVEMENT) },
  }),
  controller.manualEntry
);

router.post(
  '/correct',
  permit('attendance:update'),
  validate({
    userId: { required: true },
    dayKey: { required: true, dayKey: true },
    reason: { required: true },
  }),
  controller.correct
);

router.post(
  '/prepare',
  permit('attendance:create'),
  validate({
    projectId: { required: true },
    from: { required: true, dayKey: true },
    to: { required: true, dayKey: true },
  }),
  controller.prepareRange
);

router.post('/close-day', permit('attendance:update'), controller.closeDay);

router.get('/:id', permit('attendance:view'), controller.get);

module.exports = router;
