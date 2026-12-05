const router = require('express').Router();
const controller = require('../controllers/role.controller');
const validate = require('../middlewares/validate');
const { authenticate, permit } = require('../middlewares/auth');

router.use(authenticate);

router.get('/', permit('roles:view'), controller.list);
router.get('/:key', permit('roles:view'), controller.get);
router.patch('/:key', permit('roles:update'), controller.update);
router.put(
  '/:key/permissions',
  permit('roles:update'),
  validate({ permissions: { required: true, type: 'array' } }),
  controller.setPermissions
);

module.exports = router;
