const router = require('express').Router();
const controller = require('../controllers/message.controller');
const validate = require('../middlewares/validate');
const { authenticate, permit } = require('../middlewares/auth');
const { MESSAGE_TYPE, MESSAGE_TARGET } = require('../config/constants');

router.use(authenticate);

router.get('/', permit('messages:view'), controller.list);
/* BEFORE '/:id', or 'incoming' is read as a message id */
router.get('/incoming', permit('messages:view'), controller.incoming);
router.get('/:id', permit('messages:view'), controller.get);
router.get('/:id/receipts', permit('messages:view'), controller.receipts);

router.post(
  '/',
  permit('messages:create'),
  validate({
    type: { required: true, enum: Object.values(MESSAGE_TYPE) },
    subject: { required: true, minLength: 3 },
    body: { required: true, minLength: 3 },
    target: { required: true, enum: Object.values(MESSAGE_TARGET) },
  }),
  controller.create
);

/* the desk writing back into a recipient's conversation — a message is
   a conversation, not one line each way */
router.post(
  '/:id/reply',
  permit('messages:create'),
  validate({ reply: { minLength: 1 } }),
  controller.replyTo
);

router.delete('/:id', permit('messages:delete'), controller.remove);

module.exports = router;
