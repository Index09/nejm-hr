const router = require('express').Router();
const controller = require('../controllers/custody.controller');
const validate = require('../middlewares/validate');
const { authenticate, permit } = require('../middlewares/auth');

router.use(authenticate);

router.get('/', permit('custody:view'), controller.list);
router.get('/by-user/:userId', permit('custody:view'), controller.byUser);
router.get('/:id', permit('custody:view'), controller.get);

router.post(
  '/',
  permit('custody:create'),
  validate({ item: { required: true }, value: { type: 'number', min: 0 } }),
  controller.create
);

router.post(
  '/:id/transfer',
  permit('custody:update'),
  validate({ toId: { required: true } }),
  controller.transfer
);
router.post('/:id/return', permit('custody:update'), controller.returnItem);

router.delete('/:id', permit('custody:delete'), controller.remove);

module.exports = router;
