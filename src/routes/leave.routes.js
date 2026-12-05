const router = require('express').Router();
const controller = require('../controllers/leave.controller');
const validate = require('../middlewares/validate');
const { authenticate, permit } = require('../middlewares/auth');
const { LEAVE_TYPE } = require('../config/constants');

router.use(authenticate);

router.get('/', permit('leaves:view'), controller.list);
router.get('/balance/:userId', permit('leaves:view'), controller.balance);
router.post('/refresh-statuses', permit('leaves:update'), controller.refreshStatuses);

router.post(
  '/',
  permit('leaves:create'),
  validate({
    userId: { required: true },
    type: { required: true, enum: Object.values(LEAVE_TYPE) },
    fromKey: { required: true, dayKey: true },
    toKey: { required: true, dayKey: true },
  }),
  controller.create
);

router.post('/:id/cancel', permit('leaves:update'), controller.cancel);
router.get('/:id', permit('leaves:view'), controller.get);

module.exports = router;
