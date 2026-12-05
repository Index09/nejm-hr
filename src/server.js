const app = require('./app');
const env = require('./config/env');
const { connectDB } = require('./config/db');

async function start() {
  try {
    await connectDB();
    app.listen(env.port, () => {
      console.log(`[api] listening on http://localhost:${env.port}/api/v1  (${env.nodeEnv})`);
    });
  } catch (err) {
    console.error('[api] failed to start:', err.message);
    process.exit(1);
  }
}

process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

start();
