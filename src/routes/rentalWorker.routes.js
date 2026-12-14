const router = require('express').Router();
const controller = require('../controllers/rentalWorker.controller');
const validate = require('../middlewares/validate');
const { authenticate, loadUser, permit } = require('../middlewares/auth');
const { LEDGER_KIND } = require('../config/constants');

/* `loadUser` is needed because appointing and stopping raise requests, and the
   approval engine wants the full account, not just the token. */
router.use(authenticate, loadUser);

router.get('/', permit('rental_workers:view'), controller.list);
/* BEFORE '/:id', or 'statements' is read as a worker id and every
   request 404s on a CastError */
router.get('/statements', permit('rental_workers:view'), controller.statements);
router.get('/:id', permit('rental_workers:view'), controller.get);

router.post(
  '/',
  permit('rental_workers:create'),
  validate({
    name: { required: true },
    job: { required: true },
    dailyRate: { required: true, type: 'number', min: 0 },
    projectId: { required: true },
  }),
  controller.create
);

router.patch('/:id', permit('rental_workers:update'), controller.update);

router.post(
  '/:id/stop',
  permit('rental_workers:update'),
  validate({ reason: { required: true } }),
  controller.stop
);

router.get('/:id/ledger', permit('rental_workers:view'), controller.ledger);
router.post(
  '/:id/ledger',
  permit('rental_workers:update'),
  validate({
    kind: { required: true, enum: Object.values(LEDGER_KIND) },
    description: { required: true },
    amount: { required: true, type: 'number', min: 0 },
  }),
  controller.addLedgerLine
);

/* one line off a statement. `rental_workers:update`, not `:delete` —
   `:delete` is for striking a man off, and the two are not the same
   authority */
router.delete(
  '/:id/ledger/:lineId',
  permit('rental_workers:update'),
  controller.removeLedgerLine
);

router.delete('/:id', permit('rental_workers:delete'), controller.remove);

module.exports = router;
