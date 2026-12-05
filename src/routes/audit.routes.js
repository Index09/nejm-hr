const router = require('express').Router();
const controller = require('../controllers/audit.controller');
const { authenticate, permit } = require('../middlewares/auth');

router.use(authenticate);

// The trail sits with the admin screens, so it rides on the settings
// permission rather than adding a module to every role card.
router.get('/', permit('settings:view'), controller.list);
router.get('/:id', permit('settings:view'), controller.get);

module.exports = router;
