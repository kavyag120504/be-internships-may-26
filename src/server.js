import Fastify from 'fastify';
import dotenv from 'dotenv';
import { postSignal, getSignals } from './signals.js';

dotenv.config();

const API_KEY = process.env.API_KEY || 'change-me';
const PORT = Number(process.env.PORT || 8080);

export function buildApp(opts = {}) {
  const app = Fastify({ logger: { level: opts.logLevel ?? 'info' }, ...opts });

  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/healthz') return;
    const key = req.headers['x-api-key'];
    if (!key || key !== API_KEY) {
      reply.code(401).send({ error: 'unauthorized' });
    }
  });

  app.get('/healthz', async () => ({ ok: true }));
  app.post('/v1/signals', postSignal);
  app.get('/v1/signals', getSignals);

  return app;
}

// Only start listening when run directly (not imported by tests)
const isMain =
  process.argv[1] &&
  (process.argv[1].endsWith('server.js') ||
    process.argv[1].endsWith('server'));

if (isMain) {
  const app = buildApp();
  app.listen({ host: '0.0.0.0', port: PORT }).catch((e) => {
    app.log.error(e);
    process.exit(1);
  });
}
