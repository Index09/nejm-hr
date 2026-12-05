const router = require('express').Router();
const { PAGE_SIZE } = require('../config/constants');

/* ------------------------------------------------------------------
 * Every route file is mounted here under /api/v1.
 *
 *  /auth           shared
 *  /me             mobile self-service (employee / engineer / supervisor)
 *  everything else dashboard resources, guarded by the rules table
 * ------------------------------------------------------------------ */

router.get('/health', (_req, res) =>
  res.json({
    success: true,
    message: 'Najm HR API is running',
    data: { time: new Date().toISOString(), pageSize: PAGE_SIZE },
  })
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

router.use('/me', require('./me.routes'));

module.exports = router;
