const router = require('express').Router();
const controller = require('../controllers/equipment.controller');
const validate = require('../middlewares/validate');
const { authenticate, permit } = require('../middlewares/auth');
const { EQUIPMENT_TYPE } = require('../config/constants');

router.use(authenticate);

router.get('/', permit('equipment:view'), controller.list);
router.get('/movements', permit('equipment:view'), controller.movements);
router.get('/:id', permit('equipment:view'), controller.get);

router.post(
  '/',
  permit('equipment:create'),
  validate({
    name: { required: true },
    type: { required: true, enum: Object.values(EQUIPMENT_TYPE) },
    dailyRate: { required: true, type: 'number', min: 0 },
  }),
  controller.create
);

router.patch('/:id', permit('equipment:update'), controller.update);

router.post(
  '/:id/assign',
  permit('equipment:update'),
  validate({ projectId: { required: true } }),
  controller.assign
);
router.post('/:id/release', permit('equipment:update'), controller.release);

router.delete('/:id', permit('equipment:delete'), controller.remove);

module.exports = router;
