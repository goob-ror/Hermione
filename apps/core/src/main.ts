import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { EventBus } from './events.ts';
import { systemKeyring } from './secrets.ts';
import { buildServer } from './server.ts';
import { loadOrCreateToken } from './token.ts';

async function main(): Promise<void> {
  const config = loadConfig();
  const { token, path: tokenPath } = loadOrCreateToken(config.dataDir);
  const db = openDb(config.dataDir);
  const app = await buildServer({ config, token, db, keyring: systemKeyring(), events: new EventBus(5000, Date.now()) });

  const stop = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    db.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void stop('SIGINT'));
  process.once('SIGTERM', () => void stop('SIGTERM'));

  await app.listen({ host: config.host, port: config.port });
  app.log.info({ dataDir: config.dataDir, tokenFile: tokenPath }, 'Hermione core is ready');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
