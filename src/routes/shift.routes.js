const router = require('express').Router();
const controller = require('../controllers/shift.controller');
const validate = require('../middlewares/validate');
const { authenticate, permit } = require('../middlewares/auth');

router.use(authenticate);

router.get('/', permit('shifts:view'), controller.list);
router.post(
  '/',
  permit('shifts:create'),
  validate({ name: { required: true }, days: { required: true, type: 'array' } }),
  controller.create
);
router.get('/:id', permit('shifts:view'), controller.get);
router.patch('/:id', permit('shifts:update'), controller.update);
router.get('/:id/employees', permit('shifts:view'), controller.employees);
router.delete('/:id', permit('shifts:delete'), controller.remove);

module.exports = router;
