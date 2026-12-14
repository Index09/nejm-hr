const app = require('./app');
const env = require('./config/env');
const { connectDB, mongoose } = require('./config/db');

let server;
let shuttingDown = false;

async function start() {
  try {
    await connectDB();
    server = app.listen(env.port, () => {
      console.log(`[api] listening on http://localhost:${env.port}/api/v1  (${env.nodeEnv})`);

      /*
       * Tell pm2 this worker is genuinely up.
       *
       * Without this, `wait_ready` would time out and pm2 would route
       * traffic into a worker the moment the PROCESS existed — before
       * the port was open and before Mongo was connected. During a
       * reload that is a short burst of 500s on every request unlucky
       * enough to land on the new worker. Outside pm2 `process.send` is
       * undefined and this simply does not happen.
       */
      if (process.send) process.send('ready');
    });

    /*
     * A connection kept alive longer than the proxy's own idle timeout
     * is a race: the proxy reuses a socket at the moment Node closes it,
     * and the client sees a 502 nobody can reproduce. Node must be the
     * more patient of the two, so this sits above the usual nginx 60s.
     */
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 70000;
  } catch (err) {
    console.error('[api] failed to start:', err.message);
    process.exit(1);
  }
}

/**
 * Stop taking new work, finish what is in hand, then go.
 *
 * pm2 sends SIGINT on a reload and docker sends SIGTERM on a stop; both
 * end up here. Without it, every request in flight dies on each deploy —
 * which at the wrong moment is a man's attendance not recorded, with
 * nothing to say it was lost.
 */
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[api] ${signal} — finishing open requests`);

  const force = setTimeout(() => {
    console.error('[api] requests did not finish in time; exiting anyway');
    process.exit(1);
  }, 9000);
  force.unref();   // this timer must never be the reason we stay alive

  try {
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    console.log('[api] closed cleanly');
    process.exit(0);
  } catch (err) {
    console.error('[api] unclean shutdown:', err.message);
    process.exit(1);
  }
}

['SIGINT', 'SIGTERM'].forEach((sig) => process.on(sig, () => shutdown(sig)));

process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

/*
 * An uncaught exception leaves the process in an unknown state — pm2 can
 * give us a clean replacement, so hand this one back rather than serving
 * from it.
 */
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  shutdown('uncaughtException');
});

start();
