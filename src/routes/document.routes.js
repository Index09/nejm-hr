const router = require('express').Router();
const controller = require('../controllers/document.controller');
const validate = require('../middlewares/validate');
const { authenticate, permit } = require('../middlewares/auth');
const { DOCUMENT_TYPE } = require('../config/constants');

router.use(authenticate);

router.get('/', permit('documents:view'), controller.list);
router.get('/expiring', permit('documents:view'), controller.expiring);
router.post('/expiring/notify', permit('documents:update'), controller.notifyExpiring);

router.post(
  '/',
  permit('documents:create'),
  validate({
    type: { required: true, enum: Object.values(DOCUMENT_TYPE) },
    expiryKey: { required: true, dayKey: true },
  }),
  controller.create
);

router.post(
  '/:id/renew',
  permit('documents:update'),
  validate({ expiryKey: { required: true, dayKey: true } }),
  controller.renew
);

router.patch('/:id', permit('documents:update'), controller.update);
router.delete('/:id', permit('documents:delete'), controller.remove);

module.exports = router;
