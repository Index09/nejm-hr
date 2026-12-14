const router = require('express').Router();
const controller = require('../controllers/freePunch.controller');
const validate = require('../middlewares/validate');
const { authenticate, permit } = require('../middlewares/auth');

router.use(authenticate);

/*
 * Gated on attendance, not employees. Granting free punch does not change
 * a man's pay, job or file — it changes what the punch gate measures him
 * against, so it belongs to whoever runs attendance.
 */
router.get('/exceptions', permit('attendance:view'), controller.list);
router.put(
  '/exceptions',
  permit('attendance:update'),
  validate({ userIds: { required: true, type: 'array' } }),
  controller.replace
);

module.exports = router;
