/**
 * PM2 — the process supervisor inside the container.
 *
 * Sized for a 6 vCPU / 12 GB box that ALSO runs MongoDB. The instinct is
 * to hand Node every core (`instances: 'max'`), and on a shared box that
 * is a mistake: six workers would fight Mongo for the same six cores, and
 * a database losing a scheduling race shows up as slow queries, which
 * looks like a slow API and invites you to add more workers still.
 *
 * Four workers for the API, the rest left to Mongo and the kernel.
 *
 * At a thousand users, almost nothing here is CPU — it is waiting on
 * Mongo, which one Node process already does thousands of at a time.
 * Four is for resilience and for rolling restarts, not throughput.
 */
module.exports = {
  apps: [
    {
      name: 'najm-hr-api',
      script: 'src/server.js',

      /* cluster, so the four share one listening socket */
      exec_mode: 'cluster',
      instances: Number(process.env.WEB_CONCURRENCY || 4),

      /*
       * 768 MB of heap each. Four of those is 3 GB, and with the overhead
       * of the processes themselves it sits inside the 5 GB the compose
       * file gives this container, leaving Mongo its own.
       */
      /*
       * --max-http-header-size: Node defaults to 16 KB of request headers
       * and answers 431 above it. Cloudflare allows 32 KB, so the ORIGIN
       * was the stricter of the two: a request Cloudflare happily forwards
       * — once it has added CF-Connecting-IP, CF-Ray, CF-Visitor, cdn-loop
       * and the rest — can land here over the limit and be refused.
       *
       * Node rejects it in the HTTP parser, BEFORE Express exists, so no
       * middleware, route or error handler ever sees it. That is why it
       * hit every endpoint at once and why nothing was in the app log.
       *
       * Matching Cloudflare means the edge is now the one that decides.
       */
      node_args: '--max-old-space-size=768 --max-http-header-size=32768',

      /* a worker that climbs past this is leaking; it is replaced, one at
         a time, and the other three carry the traffic meanwhile */
      max_memory_restart: '900M',

      /*
       * A graceful stop, which is the whole point of running pm2 here.
       * The worker gets SIGINT, stops accepting, finishes what it is
       * holding and exits; only after 10s is it killed. `wait_ready`
       * means a replacement counts as up when IT says so — after the
       * port is open and Mongo is connected — not when the process
       * merely exists, so a reload never routes traffic into a worker
       * that cannot yet serve it.
       */
      kill_timeout: 10000,
      wait_ready: true,
      listen_timeout: 10000,

      /* a worker that dies instantly, over and over, is not worth
         restarting forever — back off instead of spinning the CPU */
      exp_backoff_restart_delay: 200,
      max_restarts: 15,
      min_uptime: '20s',

      /* docker collects stdout/stderr; a second copy in the container
         would grow unbounded on a disk nobody is watching */
      out_file: '/dev/stdout',
      error_file: '/dev/stderr',
      merge_logs: true,
      time: false,

      env_production: {
        NODE_ENV: 'production',
      },
    },
  ],
};
