const router = require('express').Router();
const storage = require('../utils/storage');
const asyncHandler = require('../utils/asyncHandler');
const { created } = require('../utils/response');
const upload = require('../middlewares/upload');
const { authenticate } = require('../middlewares/auth');

router.use(authenticate);

/**
 * POST /uploads   (multipart, field name `file`)
 * The alternative to posting a base64 image inside a request body: upload
 * once, then send the url back with the request. Any signed-in person may
 * use it — the file is only useful to whoever is told its url.
 */
router.post(
  '/',
  upload.single('file'),
  asyncHandler(async (req, res) => {
    const saved = await storage.saveUpload(req.file, req.body.folder || 'files');
    return created(res, {
      url: saved.url,
      key: saved.key,
      size: saved.size,
      contentType: saved.contentType,
    }, 'Uploaded');
  })
);

module.exports = router;
