// Creates an admin, or gives an existing admin a new temporary password.
import { openDb } from './db.js';
import { seedClub } from './club.js';
import { hashPassword, tempPassword } from './auth.js';

const [id, name] = process.argv.slice(2);
if (!process.env.DATABASE_URL || !id || !name) {
  console.error(process.env.DATABASE_URL ? 'Usage: npm run create-admin -- <login id> "<name>"' : 'DATABASE_URL is missing. Set it in .env first.');
  process.exit(1);
}
const db = await openDb(process.env.DATABASE_URL);
const password = tempPassword();
const hash = await hashPassword(password);
const existing = await db.get('SELECT id, role FROM users WHERE lower(index_no) = lower(?)', id);
if (existing && existing.role !== 'admin') {
  console.error(`${id} already belongs to a player or captain. Choose another login id.`);
  process.exitCode = 1;
} else {
  if (existing) {
    await db.run('UPDATE users SET pass_hash = ?, must_change = 1 WHERE id = ?', hash, existing.id);
    await db.run('DELETE FROM logins WHERE user_id = ?', existing.id);
  } else {
    await db.run("INSERT INTO users (index_no, name, role, pass_hash, created_at) VALUES (?, ?, 'admin', ?, ?)", id, name, hash, Date.now());
  }
  console.log(`${existing ? 'Admin password reset' : 'Admin created'}.\n  Login id: ${id}\n  Temporary password: ${password}\nYou will choose a new password at first sign-in.`);
}
if (!process.exitCode && await seedClub(db)) console.log('Added the New Gymnasium and the weekly practices.');
await db.close();
