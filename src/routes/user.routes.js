const router = require('express').Router();
const controller = require('../controllers/user.controller');
const validate = require('../middlewares/validate');
const upload = require('../middlewares/upload');
const { authenticate, permit } = require('../middlewares/auth');
const { USER_STATUS } = require('../config/constants');

router.use(authenticate);

router.get('/', permit('employees:view'), controller.list);
router.get('/options', permit('employees:view'), controller.options);
/* before `/:id`, or "field-rules" is read as an id */
router.get('/field-rules', permit('employees:view'), controller.fieldCatalog);

router.post(
  '/',
  permit('employees:create'),
  validate({
    name: { required: true },
    accountNumber: { required: true, minLength: 4 },
    /*
     * Optional. Left out, the man gets `env.defaultPassword` and is made
     * to change it at first sign-in; set here, he is trusted with it and
     * is not. That difference is the whole reason the field exists, so it
     * is checked HERE rather than left to the schema — a 6-character rule
     * enforced by Mongoose answers with "Path `password` is shorter than
     * the minimum allowed length (6)", which is the database talking to
     * the person filling in a form.
     */
    password: { minLength: 6 },
    /* no enum: the controller checks the key against the Role collection,
       so a role created on the rules screen is assignable straight away */
    projects: { type: 'array' },
  }),
  controller.create
);

router.post(
  '/assign-projects',
  permit('employees:update', 'projects:update'),
  validate({
    users: { required: true, type: 'array', min: 1 },
    projects: { required: true, type: 'array' },
    mode: { enum: ['replace', 'add', 'remove'] },
  }),
  controller.bulkAssignProjects
);

router.post(
  '/assign-shift',
  permit('employees:update', 'shifts:update'),
  validate({ users: { required: true, type: 'array', min: 1 } }),
  controller.bulkAssignShift
);

router.get('/:id', permit('employees:view'), controller.get);
router.patch('/:id', permit('employees:update'), controller.update);

router.patch(
  '/:id/status',
  permit('employees:update'),
  validate({ status: { required: true, enum: Object.values(USER_STATUS) } }),
  controller.setStatus
);

router.put(
  '/:id/projects',
  permit('employees:update'),
  validate({ projects: { required: true, type: 'array' } }),
  controller.setProjects
);

router.post(
  '/:id/notes',
  permit('employees:update'),
  validate({ text: { required: true, minLength: 2 } }),
  controller.addNote
);
router.delete('/:id/notes/:noteId', permit('employees:update'), controller.removeNote);

/* `roles:update`, not `employees:update` — see the controller for why */
router.put(
  '/:id/field-rules',
  permit('roles:update'),
  validate({ fieldRules: { required: true } }),
  controller.setFieldRules
);

router.post('/:id/reset-password', permit('employees:update'), controller.resetPassword);
router.post('/:id/avatar', permit('employees:update'), upload.single('file'), controller.uploadAvatar);
router.post(
  '/:id/device',
  permit('employees:update'),
  validate({ action: { required: true, enum: ['approve', 'reject', 'unbind'] } }),
  controller.manageDevice
);

router.delete('/:id', permit('employees:delete'), controller.remove);

module.exports = router;
