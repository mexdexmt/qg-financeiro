import { createApp } from './app';
import { loadEnv } from './config/env';
import { closePool } from './db/pool';

const env = loadEnv();
const app = createApp({ env });

const server = app.listen(env.PORT, env.HOST, () => {
  console.log(`[qg-financeiro] listening on http://${env.HOST}:${env.PORT} (${env.NODE_ENV})`);
});

// Harden HTTP server socket timeouts against slow-loris / stalled keep-alive sockets (QG-SEC-010)
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 30_000;

let isShuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  console.log(`[qg-financeiro] received ${signal}, shutting down...`);

  const forceExitTimer = setTimeout(() => {
    console.error('[qg-financeiro] graceful shutdown timed out; forcing exit');
    process.exit(1);
  }, 10_000);
  forceExitTimer.unref();

  server.close((closeErr) => {
    void (async () => {
      try {
        await closePool();
        clearTimeout(forceExitTimer);
        if (closeErr) {
          console.error('[qg-financeiro] error closing HTTP server');
          process.exit(1);
        }
        process.exit(0);
      } catch {
        clearTimeout(forceExitTimer);
        process.exit(1);
      }
    })();
  });
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
