import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { openDatabase } from './db.ts';

const config = loadConfig();
const db = openDatabase(config.dataDir);
const { app, notifier, oauth } = createApp(config, db);

notifier.start();
const purge = setInterval(() => {
  void oauth.purge();
  notifier.purge();
}, 60 * 60_000);

const server = serve({ fetch: app.fetch, port: config.port }, ({ port }) => {
  console.log(`${config.serviceName} on http://localhost:${port} (public ${config.publicUrl}, MCP ${config.publicUrl}/mcp)`);
});

function shutdown() {
  notifier.stop();
  clearInterval(purge);
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
