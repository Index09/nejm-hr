const router = require('express').Router();
const controller = require('../controllers/setting.controller');
const { authenticate, permit } = require('../middlewares/auth');

router.use(authenticate);

/** Any signed-in account may read the enum catalogue — both clients need it. */
router.get('/enums', controller.enums);

router.get('/', permit('settings:view'), controller.get);
router.patch('/', permit('settings:update'), controller.update);

module.exports = router;
