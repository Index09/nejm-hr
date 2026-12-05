const multer = require('multer');
const { MAX_BYTES } = require('../utils/bunny');

/**
 * Files are kept in memory and streamed straight to BunnyCDN —
 * nothing is ever written to the API server's disk.
 */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 10 },
});

module.exports = {
  single: (field = 'file') => upload.single(field),
  array: (field = 'files', max = 10) => upload.array(field, max),
  any: () => upload.any(),
};
