import express from 'express';
import router from './routes/routes.js';
import { configDotenv } from 'dotenv';
import type { PoolConfig } from 'mariadb';
import { initialiseDbPool } from './data/db.js';
import { initialiseIdempotencyStore } from './data/idempotency.js';
import { startQueueAllocationWorker } from './data/queue.js';
import { startVotingWorker } from './data/voting.js';
import { cleanupExpiredLoginAttempts } from './data/users.js';

const PORT = 3000;

configDotenv();

const host = process.env['DB_HOST'];
const socket = process.env['DB_SOCKET'];
const user = process.env['DB_USER'];
const databaseName = process.env['DB_NAME'];
const password = process.env['DB_PASSWORD'];
if (!user || !databaseName) {
  throw 'Invalid credentials';
}

const config: PoolConfig = {
  multipleStatements: true,
  user: user,
  database: databaseName,
  timezone: 'Z',
  initSql: "SET time_zone = '+00:00'",
};
if (password) {
  config.password = password;
} else {
  console.warn('Please set the password...');
}

if (host) {
  config.host = host;
} else if (socket) {
  config.socketPath = socket;
} else {
  throw 'Invalid host';
}
initialiseDbPool(config);
initialiseIdempotencyStore(process.env['REDIS_URL']);
startQueueAllocationWorker();
startVotingWorker();

const app = express();

// Cross-origin deployments can allow the mobile web app using comma-separated exact origins.
const allowedOrigins = new Set(
  (process.env['CORS_ALLOWED_ORIGINS'] ?? '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean),
);

app.use((request, response, next) => {
  const origin = request.get('origin');
  if (origin && allowedOrigins.has(origin)) {
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.vary('Origin');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key');
  }
  if (request.method === 'OPTIONS') {
    response.sendStatus(204);
    return;
  }
  next();
});

app.use(express.json());
app.use(router);

app.get('/', (req, res) => {
  res.json({
    ok: 'ok',
    path: req.path,
  });
});

app.listen(PORT, () => {
  console.log(`App listening on port ${PORT}`);
});
cleanupExpiredLoginAttempts();
setInterval(
  () => {
    cleanupExpiredLoginAttempts().catch(console.error);
  },
  15 * 60 * 1000,
);
