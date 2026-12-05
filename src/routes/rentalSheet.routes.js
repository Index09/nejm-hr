const router = require('express').Router();
const controller = require('../controllers/rentalSheet.controller');
const validate = require('../middlewares/validate');
const { authenticate, loadUser, permit } = require('../middlewares/auth');

router.use(authenticate, loadUser);

router.get('/', permit('rental_attendance:view'), controller.list);
router.get('/:id', permit('rental_attendance:view'), controller.get);

router.post(
  '/',
  permit('rental_attendance:create'),
  validate({
    projectId: { required: true },
    fromKey: { required: true, dayKey: true },
    toKey: { required: true, dayKey: true },
  }),
  controller.create
);

router.patch('/:id', permit('rental_attendance:update'), controller.update);
router.post('/:id/submit', permit('rental_attendance:create'), controller.submit);
router.delete('/:id', permit('rental_attendance:delete'), controller.remove);

module.exports = router;
