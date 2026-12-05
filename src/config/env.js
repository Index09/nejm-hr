require('dotenv').config();

const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT || 5000),

  tzOffsetMinutes: Number(process.env.TZ_OFFSET_MINUTES || 180),

  mongoUri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/najm_hr',

  /* How this server is reached from outside — used to build the url of an
     uploaded file while BunnyCDN is not configured. */
  publicUrl: (process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 5000}`)
    .replace(/\/+$/, ''),

  jwtSecret: process.env.JWT_SECRET || 'change_this_secret',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '30d',

  mail: {
    host: process.env.MAIL_HOST,
    port: Number(process.env.MAIL_PORT || 587),
    secure: String(process.env.MAIL_SECURE) === 'true',
    user: process.env.MAIL_USER,
    pass: process.env.MAIL_PASS,
    from: process.env.MAIL_FROM || 'Najm HR <no-reply@najm.sa>',
  },

  bunny: {
    zone: process.env.BUNNY_STORAGE_ZONE,
    host: process.env.BUNNY_STORAGE_HOST || 'storage.bunnycdn.com',
    accessKey: process.env.BUNNY_ACCESS_KEY,
    pullZone: (process.env.BUNNY_PULL_ZONE || '').replace(/\/$/, ''),
  },

  firebase: {
    serverKey: process.env.FIREBASE_SERVER_KEY,
    projectId: process.env.FIREBASE_PROJECT_ID,
  },

  defaultPassword: process.env.DEFAULT_PASSWORD || 'najm2026',
};

module.exports = env;
