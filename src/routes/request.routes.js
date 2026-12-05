const router = require('express').Router();
const controller = require('../controllers/request.controller');
const validate = require('../middlewares/validate');
const { authenticate, permit } = require('../middlewares/auth');

router.use(authenticate);

/* the signed-in person's own queue — the chain already decided who may sign,
   so no extra permission is checked here */
router.get('/inbox', controller.inbox);
router.get('/inbox/count', controller.inboxCount);
router.get('/history', controller.history);
router.post('/:id/approve', controller.approve);
router.post('/:id/reject', validate({ note: { required: true } }), controller.reject);

router.get('/', permit('requests:view'), controller.list);
router.get('/:id', permit('requests:view'), controller.get);

module.exports = router;
