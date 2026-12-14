const router = require('express').Router();
const controller = require('../controllers/leave.controller');
const validate = require('../middlewares/validate');
const { authenticate, permit } = require('../middlewares/auth');
const { LEAVE_TYPE } = require('../config/constants');

router.use(authenticate);

router.get('/', permit('leaves:view'), controller.list);
/* everybody's balance at once — the same row shape as the single one */
router.get('/balances', permit('leaves:view'), controller.balances);
router.get('/balance/:userId', permit('leaves:view'), controller.balance);
/* Changing what a man is owed is not a `leaves:view` matter, and it is
   not an `employees:update` one either — it belongs to whoever runs
   leave, which is why it sits here and not on the employee record. */
router.put('/balance/:userId', permit('leaves:update'), controller.setBalance);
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

/* `days` and `toKey` are both optional here and the controller insists on
   at least one — a rule the validator cannot express, and one worth a
   named error rather than a silently ignored call. */
router.post(
  '/:id/extend',
  permit('leaves:update'),
  validate({ days: { type: 'number', min: 1 }, toKey: { dayKey: true } }),
  controller.extend
);

router.post(
  '/:id/return',
  permit('leaves:update'),
  validate({ returnKey: { dayKey: true } }),
  controller.confirmReturn
);

router.get('/:id', permit('leaves:view'), controller.get);

module.exports = router;
