const router = require('express').Router();
const controller = require('../controllers/document.controller');
const validate = require('../middlewares/validate');
const upload = require('../middlewares/upload');
const { authenticate, permit } = require('../middlewares/auth');
const { DOCUMENT_TYPE } = require('../config/constants');

router.use(authenticate);

router.get('/', permit('documents:view'), controller.list);
router.get('/expiring', permit('documents:view'), controller.expiring);
router.post('/expiring/notify', permit('documents:update'), controller.notifyExpiring);

router.post(
  '/',
  permit('documents:create'),
  /* Takes the scan as multipart `file`, and still takes a JSON body
     with an already-uploaded { url, name }. multer passes a request
     that is not multipart straight through, so one route serves both. */
  upload.single('file'),
  validate({
    type: { required: true, enum: Object.values(DOCUMENT_TYPE) },
    expiryKey: { required: true, dayKey: true },
  }),
  controller.create
);

router.post(
  '/:id/renew',
  permit('documents:update'),
  upload.single('file'),
  validate({ expiryKey: { required: true, dayKey: true } }),
  controller.renew
);

router.get('/:id', permit('documents:view'), controller.get);
router.patch('/:id', permit('documents:update'), upload.single('file'), controller.update);
router.delete('/:id', permit('documents:delete'), controller.remove);

module.exports = router;
