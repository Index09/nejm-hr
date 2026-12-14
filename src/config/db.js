const mongoose = require('mongoose');
const env = require('./env');

async function connectDB() {
  mongoose.set('strictQuery', true);

  await mongoose.connect(env.mongoUri, {
    /*
     * The pool is PER PROCESS, and in the container there are four of
     * them. Mongoose's default of 100 would therefore open 400 sockets
     * against a Mongo that is happiest well under that — and every one
     * costs it about a megabyte of stack whether or not it is in use.
     *
     * 20 each, so 80 in all, with Mongo's own ceiling far above. These
     * are the connections for a THOUSAND users of an HR system, not a
     * thousand at once: the busy minute is the morning punch-in, and
     * eighty sockets handle that with room to spare.
     */
    maxPoolSize: Number(env.mongo.maxPoolSize),
    minPoolSize: Number(env.mongo.minPoolSize),

    /* a socket nobody has used in ten minutes is given back */
    maxIdleTimeMS: 600000,

    /* fail a query in a reasonable time rather than piling requests up
       behind a Mongo that has gone away */
    serverSelectionTimeoutMS: 8000,
    socketTimeoutMS: 45000,

    /* the driver buffers calls made before the pool is ready; capped so
       a stall surfaces as errors instead of growing memory quietly */
    waitQueueTimeoutMS: 10000,

    /* No wire compression on purpose. The API and Mongo share a host —
       the link between them is never the bottleneck, and compressing a
       loopback hop spends CPU the workers want for real work. zstd would
       also need a native package that is not in the alpine image. */
  });

  console.log(`[db] connected -> ${mongoose.connection.name} (pool ${env.mongo.maxPoolSize})`);
  return mongoose.connection;
}

module.exports = { connectDB, mongoose };
