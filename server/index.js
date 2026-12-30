import { openDb } from './db.js';
import { createApp } from './app.js';

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is missing. Copy .env.example to .env and paste in your Neon connection string.\nTo try the app without a database, run: npm run demo');
  process.exit(1);
}
const port = Number(process.env.PORT ?? 3000);
let db;
try {
  db = await openDb(process.env.DATABASE_URL);
} catch (e) {
  console.error(`Could not connect to the database: ${e.message}`);
  process.exit(1);
}
const server = createApp({ db });
server.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') throw e;
  console.error(`Port ${port} is used by another program. Close it, or set PORT to another number.`);
  process.exit(1);
});
server.listen(port, async () => {
  console.log(`Mora TT attendance running at http://localhost:${port}`);
  if (!(await db.get("SELECT 1 AS found FROM users WHERE role = 'admin'"))) {
    console.log('No admin yet. Create one with: npm run create-admin -- <login id> "<name>"');
  }
});
