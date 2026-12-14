const router = require('express').Router();
const controller = require('../controllers/dashboard.controller');
const { authenticate } = require('../middlewares/auth');

router.use(authenticate);

/**
 * GET /dashboard — the home screen.
 *
 * Deliberately NOT behind `permit('dashboard:view')`. Anyone signed in may
 * read it, which makes this the one route outside `/me` that a plain
 * employee can reach. Left open on purpose, so do not "fix" it back.
 *
 * What that means in practice: the answer carries company-wide figures —
 * headcount by status, every site's attendance, what a day of rental labour
 * costs, and the names on documents about to expire. A token is still
 * required, so this is open to the company, not to the world.
 */
router.get('/', controller.home);

module.exports = router;
