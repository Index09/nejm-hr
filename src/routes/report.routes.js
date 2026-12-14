const router = require('express').Router();
const controller = require('../controllers/report.controller');
const { authenticate, permit } = require('../middlewares/auth');

router.use(authenticate);

/**
 * The catalogue is behind `reports:view` — being allowed to SEE that a
 * report exists is a different question from being allowed to pull it, and
 * the catalogue already leaves out the ones this account may not have.
 */
router.get('/', permit('reports:view'), controller.catalog);

/**
 * One report. The per-report gate (`reports:<key>:view`) is inside the
 * controller rather than in a `permitReport()` here, because the key has to
 * be checked against the catalogue first: an unknown key is a 404, not a
 * 403, and answering 403 for a report that does not exist tells the caller
 * something that is not true.
 */
router.get('/:key', permit('reports:view'), controller.run);

module.exports = router;
