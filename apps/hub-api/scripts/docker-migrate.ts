import { createDatabase } from '@omnihub/database';
import { migrate } from 'drizzle-orm/postgres-js/migrator';

const { db, client } = createDatabase(process.env.DATABASE_URL ?? '', 1);
try {
  await migrate(db, { migrationsFolder: '/app/packages/database/drizzle' });
  console.log(JSON.stringify({ event: 'migrations_completed' }));
} catch {
  // Driver exceptions may contain the DSN/SQL; never publish them in container logs.
  console.error(JSON.stringify({ event: 'migrations_failed' }));
  process.exitCode = 1;
} finally { await client.end(); }
