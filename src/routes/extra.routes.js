const router = require('express').Router();
const controller = require('../controllers/extra.controller');
const validate = require('../middlewares/validate');
const { authenticate, loadUser, permit } = require('../middlewares/auth');
const { EXTRA_TYPE, EXTRA_PAY } = require('../config/constants');

router.use(authenticate, loadUser);

router.get('/', permit('extras:view'), controller.list);
router.get('/:id', permit('extras:view'), controller.get);

router.post(
  '/',
  permit('extras:create'),
  validate({
    type: { required: true, enum: Object.values(EXTRA_TYPE) },
    dayKey: { required: true, dayKey: true },
    projectId: { required: true },
    rows: { required: true, type: 'array', min: 1 },
  }),
  controller.create
);

router.patch('/:id', permit('extras:update'), controller.update);
router.post('/:id/submit', permit('extras:create'), controller.submit);

router.patch(
  '/:id/rows/:rowId/pay',
  permit('extras:approve'),
  validate({ pay: { required: true, enum: Object.values(EXTRA_PAY) } }),
  controller.payRow
);

router.delete('/:id', permit('extras:delete'), controller.remove);

module.exports = router;
