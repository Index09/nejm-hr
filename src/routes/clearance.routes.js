const router = require('express').Router();
const controller = require('../controllers/clearance.controller');
const validate = require('../middlewares/validate');
const { authenticate, loadUser, permit } = require('../middlewares/auth');

/* `loadUser` because raising a clearance goes through the approval engine. */
router.use(authenticate, loadUser);

router.get('/', permit('clearance:view'), controller.list);
router.get('/check/:userId', permit('clearance:view'), controller.check);
router.get('/:id', permit('clearance:view'), controller.get);

router.post(
  '/',
  permit('clearance:create'),
  validate({ userId: { required: true }, reason: { required: true } }),
  controller.create
);

module.exports = router;
