const router = require('express').Router();
const pkg = require('../../package.json');
const env = require('../config/env');
const storage = require('../utils/storage');
const routeTable = require('../utils/routeTable');
const { authenticate } = require('../middlewares/auth');
const { PAGE_SIZE } = require('../config/constants');

const STARTED_AT = new Date().toISOString();

/* ------------------------------------------------------------------
 * Every route file is mounted here under /api/v1.
 *
 *  /auth           shared
 *  /me             mobile self-service (employee / engineer / supervisor)
 *  everything else dashboard resources, guarded by the rules table
 * ------------------------------------------------------------------ */

/**
 * GET /health — public, and the one call that says what this build is.
 *
 * It answers the two things nobody could check from outside: whether the
 * routes they are coding against are actually deployed, and whether file
 * storage will work. `?has=POST /me/messages/:id/reply` asks about one route
 * directly. `GET /health/routes` lists them all, with a token.
 */
router.get('/health', (req, res) => {
  const table = routeTable.table();
  const data = {
    name: pkg.name,
    version: pkg.version,
    time: new Date().toISOString(),
    startedAt: STARTED_AT,
    uptimeSeconds: Math.round(process.uptime()),
    pageSize: PAGE_SIZE,
    env: env.nodeEnv,
    storage: {
      driver: storage.usingBunny() ? 'bunny' : 'local',
      /* false means every attachment url will come back pointing at
         localhost — PUBLIC_URL has to be set on a deployed server */
      publicUrlSet: Boolean(process.env.PUBLIC_URL),
      publicUrl: env.publicUrl,
      maxBytes: storage.MAX_BYTES,
      accepts: storage.FILE_TYPES,
    },
    routes: { total: table.total, groups: table.groups },
  };

  if (req.query.has) {
    const [method, ...rest] = String(req.query.has).trim().split(/\s+/);
    const wanted = rest.join(' ');
    data.has = { route: `${method.toUpperCase()} ${wanted}`, served: routeTable.has(method, wanted) };
  }

  return res.json({ success: true, message: 'Najm HR API is running', data });
});

/** GET /health/routes — the whole list, for comparing a deployment against the collection. */
router.get('/health/routes', authenticate, (_req, res) =>
  res.json({ success: true, message: 'OK', data: routeTable.table() })
);

router.use('/auth', require('./auth.routes'));
router.use('/roles', require('./role.routes'));
router.use('/users', require('./user.routes'));
router.use('/projects', require('./project.routes'));
router.use('/shifts', require('./shift.routes'));
router.use('/settings', require('./setting.routes'));
router.use('/audit', require('./audit.routes'));
router.use('/uploads', require('./upload.routes'));
router.use('/attendance', require('./attendance.routes'));
router.use('/approval-chains', require('./approvalChain.routes'));
router.use('/requests', require('./request.routes'));
router.use('/leaves', require('./leave.routes'));

/* field operations */
router.use('/rental-workers', require('./rentalWorker.routes'));
router.use('/rental-attendance', require('./rentalSheet.routes'));
router.use('/extras', require('./extra.routes'));
router.use('/safety', require('./safety.routes'));
router.use('/equipment', require('./equipment.routes'));

/* HR records & communication */
router.use('/documents', require('./document.routes'));
router.use('/custody', require('./custody.routes'));
router.use('/clearance', require('./clearance.routes'));
router.use('/messages', require('./message.routes'));

/* payroll */
router.use('/payroll', require('./payroll.routes'));

/* the home screen, and the reports it links to */
router.use('/free-punch', require('./freePunch.routes'));
router.use('/dashboard', require('./dashboard.routes'));
router.use('/reports', require('./report.routes'));

router.use('/me', require('./me.routes'));

module.exports = router;
