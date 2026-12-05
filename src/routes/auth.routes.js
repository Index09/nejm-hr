const router = require('express').Router();
const controller = require('../controllers/auth.controller');
const validate = require('../middlewares/validate');
const { authenticate } = require('../middlewares/auth');

/* public */
router.post(
  '/login',
  validate({
    identifier: { required: true },
    password: { required: true, minLength: 4 },
  }),
  controller.login
);

router.post('/forgot-password', validate({ identifier: { required: true } }), controller.forgotPassword);

router.post(
  '/reset-password',
  validate({
    identifier: { required: true },
    code: { required: true },
    newPassword: { required: true, minLength: 6 },
  }),
  controller.resetPassword
);

/* authenticated */
router.get('/me', authenticate, controller.me);
router.post('/logout', authenticate, controller.logout);
router.post(
  '/change-password',
  authenticate,
  validate({
    currentPassword: { required: true },
    newPassword: { required: true, minLength: 6 },
  }),
  controller.changePassword
);

module.exports = router;
