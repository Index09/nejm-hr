const router = require('express').Router();
const controller = require('../controllers/role.controller');
const validate = require('../middlewares/validate');
const { authenticate, permit } = require('../middlewares/auth');

router.use(authenticate);

router.get('/', permit('roles:view'), controller.list);

router.post(
  '/',
  permit('roles:create'),
  validate({
    key: { required: true, minLength: 2 },
    name: { required: true, minLength: 2 },
    permissions: { type: 'array' },
  }),
  controller.create
);

router.get('/:key', permit('roles:view'), controller.get);
router.patch('/:key', permit('roles:update'), controller.update);
router.delete('/:key', permit('roles:delete'), controller.remove);

/* the "الموظفون" tab */
router.get('/:key/users', permit('roles:view'), controller.users);

router.put(
  '/:key/permissions',
  permit('roles:update'),
  validate({ permissions: { required: true, type: 'array' } }),
  controller.setPermissions
);

/**
 * Read-only on purpose. A role's field access IS its `employees:col:…`
 * permission keys — there is no second thing to store, so there is nothing
 * to PUT here. Change the column keys through `/permissions` above.
 */
router.get('/:key/field-rules', permit('roles:view'), controller.getFieldRules);

module.exports = router;
