import { loadConfig } from '../config.js';
import { createPool, migrate } from '../db.js';

const db = createPool(loadConfig().databaseUrl);
try {
  await migrate(db);
  console.log('[db] migraciones al día');
} finally {
  await db.end();
}
