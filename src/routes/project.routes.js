const router = require('express').Router();
const controller = require('../controllers/project.controller');
const validate = require('../middlewares/validate');
const { authenticate, permit } = require('../middlewares/auth');

router.use(authenticate);

router.get('/', permit('projects:view'), controller.list);
router.post(
  '/',
  permit('projects:create'),
  validate({ name: { required: true }, radius: { type: 'number', min: 20, max: 5000 } }),
  controller.create
);

router.get('/:id', permit('projects:view'), controller.get);
router.patch('/:id', permit('projects:update'), controller.update);
router.patch(
  '/:id/geofence',
  permit('projects:update'),
  validate({ lat: { required: true, type: 'number' }, lng: { required: true, type: 'number' } }),
  controller.setGeofence
);
router.get('/:id/employees', permit('projects:view'), controller.employees);
router.post('/:id/check-location', controller.checkLocation);
router.delete('/:id', permit('projects:delete'), controller.remove);

module.exports = router;
