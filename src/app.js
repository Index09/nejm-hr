const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const env = require('./config/env');
const routes = require('./routes');
const errorHandler = require('./middlewares/error');
const notFound = require('./middlewares/notFound');
const language = require('./middlewares/language');
const storage = require('./utils/storage');

const app = express();

app.use(cors());
app.use(express.json({ limit: '12mb' }));   // base64 selfies arrive in the body
app.use(express.urlencoded({ extended: true }));
if (env.nodeEnv !== 'test') app.use(morgan('dev'));

// Picks the reply language off the request; everything else reads req.lang.
app.use(language);

// Uploaded files, while BunnyCDN is not configured. With Bunny switched on
// nothing new is written here and the folder simply stops growing.
app.use('/uploads', express.static(storage.ROOT, { maxAge: '30d', fallthrough: true }));

app.get('/', (_req, res) =>
  res.json({ success: true, message: 'Najm HR API', data: { docs: '/api/v1/health' } })
);

app.use('/api/v1', routes);

app.use(notFound);
app.use(errorHandler);

module.exports = app;
