const router = require('express').Router();
const controller = require('../controllers/payroll.controller');
const validate = require('../middlewares/validate');
const { authenticate, permit } = require('../middlewares/auth');
const { PAYROLL_KIND, PAYROLL_DECISION } = require('../config/constants');

router.use(authenticate);

router.get('/', permit('payroll:view'), controller.list);
router.get('/:id', permit('payroll:view'), controller.get);
router.get('/:id/payslip/:userId', permit('payroll:view'), controller.payslip);

router.post(
  '/',
  permit('payroll:create'),
  validate({
    month: { required: true, minLength: 7 },
    kind: { enum: Object.values(PAYROLL_KIND) },
  }),
  controller.generate
);

router.patch(
  '/:id/rows/:rowId',
  permit('payroll:update'),
  validate({ decision: { enum: Object.values(PAYROLL_DECISION) } }),
  controller.decideRow
);

/* approving is what locks the days and settles the money */
router.post('/:id/approve', permit('payroll:approve'), controller.approve);

router.delete('/:id', permit('payroll:delete'), controller.remove);

module.exports = router;
