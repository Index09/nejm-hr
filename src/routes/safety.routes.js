const router = require('express').Router();
const controller = require('../controllers/safety.controller');
const validate = require('../middlewares/validate');
const { authenticate, loadUser, permit } = require('../middlewares/auth');

router.use(authenticate, loadUser);

/* stock */
router.get('/items', permit('safety:view'), controller.items);
router.post(
  '/items',
  permit('safety:create'),
  validate({ name: { required: true }, minQuantity: { type: 'number', min: 0 } }),
  controller.createItem
);
router.patch('/items/:id', permit('safety:update'), controller.updateItem);
router.post(
  '/items/:id/adjust',
  permit('safety:update'),
  validate({ quantity: { required: true, type: 'number' } }),
  controller.adjustItem
);

/* incoming */
router.get('/shipments', permit('safety:view'), controller.shipments);
router.post(
  '/shipments',
  permit('safety:create'),
  validate({ supplier: { required: true }, lines: { required: true, type: 'array', min: 1 } }),
  controller.createShipment
);
router.post('/shipments/:id/receive', permit('safety:update'), controller.receiveShipment);

/* issuing */
router.post(
  '/orders',
  permit('safety:create'),
  validate({ rows: { required: true, type: 'array', min: 1 } }),
  controller.createOrder
);
router.get('/orders', permit('safety:view'), controller.orders);
/*
 * «صرف مباشر» — hands kit over now, with no approval chain.
 *
 * Behind 'safety:update', not 'safety:create': raising an ORDER asks somebody
 * else to approve it, which is why an engineer may do it. Issuing moves real
 * stock on one signature, so it sits with the same right that lets a man
 * adjust the shelf count — safety:update. An engineer has view and create
 * only, and still has to raise an order.
 */
router.post(
  '/issues',
  permit('safety:update'),
  validate({ rows: { required: true, type: 'array', min: 1 } }),
  controller.createIssue
);

router.get('/issues', permit('safety:view'), controller.issues);
router.get('/check', permit('safety:view'), controller.check);

module.exports = router;
