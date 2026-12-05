const router = require('express').Router();
const controller = require('../controllers/approvalChain.controller');
const validate = require('../middlewares/validate');
const { authenticate, permit } = require('../middlewares/auth');

router.use(authenticate);

router.get('/', permit('approval_chains:view'), controller.list);
router.get('/:type', permit('approval_chains:view'), controller.get);
router.put(
  '/:type',
  permit('approval_chains:update'),
  validate({ steps: { required: true, type: 'array', min: 1 } }),
  controller.upsert
);

module.exports = router;
