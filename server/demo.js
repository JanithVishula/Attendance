// Sample data for trying the app. It lives in memory and disappears when the demo stops.
import { openDb } from './db.js';
import { createApp } from './app.js';
import { hashPassword } from './auth.js';
import { seedClub, LATE_AFTER } from './club.js';
import { localDate } from './rules.js';

const db = await openDb('memory');
const MIN = 60_000, DAY = 86_400_000, now = Date.now();
const hash = await hashPassword('practice');
const addUser = async (indexNo, name, squad, role, pending = 0) => (await db.get(`INSERT INTO users
  (index_no, name, squad, role, pass_hash, must_change, active, pending, created_at) VALUES (?,?,?,?,?,0,?,?,?) RETURNING id`,
indexNo, name, squad, role, role === 'player' ? '' : hash, 1 - pending, pending, now - 60 * DAY)).id;
await addUser('admin', 'Demo Admin', null, 'admin');
const men = ['Nimal Perera', 'Kasun Silva', 'Tharindu Jayasinghe', 'Ravindu Fernando', 'Aravind Kumar', 'Shehan de Mel', 'Imran Farook'];
const women = ['Sanduni Wickrama', 'Dilini Herath', 'Kavya Nadarajah', 'Amaya Gunasekara', 'Fathima Rizna'];
const players = [];
for (const [letter, squad, list] of [['M', 'men', men], ['W', 'women', women]]) {
  for (const [n, name] of list.entries()) {
    players.push({ id: await addUser(`${letter}${n + 1}`, name, squad, n ? 'player' : 'captain'), squad, i: players.length });
  }
}
await addUser('M8', 'Ashan Wijeratne', 'men', 'player', 1);

await db.run("UPDATE users SET post = 'vice_captain' WHERE index_no IN ('M2', 'W2')");
await db.run("UPDATE users SET post = 'manager' WHERE index_no = 'M3'");
await db.run("UPDATE users SET phone = '070 000 0000', batch = 'Engineering, batch 22' WHERE role = 'captain' OR post IS NOT NULL");

await seedClub(db);
const venue = (await db.get('SELECT id FROM venues')).id;
const LENGTH = 240; // minutes
const session = async (start, closed) => (await db.get(`INSERT INTO sessions (date, opens_at, starts_at, late_at, ends_at, squad, venue_id, closed)
  VALUES (?,?,?,?,?,'both',?,?) RETURNING id`, localDate(start), start, start, start + LATE_AFTER * MIN, start + LENGTH * MIN, venue, closed)).id;
const mark = (...v) => db.run(`INSERT INTO attendance (session_id, user_id, status, source, marked_at, distance, accuracy, device)
  VALUES (?,?,?,?,?,?,?,?)`, ...v);

const base = Math.floor(now / (5 * MIN)) * 5 * MIN;
for (const [n, ago] of [21, 16, 14, 9, 7, 2].entries()) {
  const start = base - ago * DAY, id = await session(start, 1);
  for (const p of players) {
    const roll = (p.i * 7 + n * 5) % 11;
    const status = roll < 7 ? 'present' : roll < 9 ? 'late' : 'absent';
    if (status === 'absent') await mark(id, p.id, status, 'auto', start + LENGTH * MIN, null, null, null);
    else await mark(id, p.id, status, 'self', start + (status === 'late' ? 165 : 4) * MIN, 12 + p.i, 15, `demo-${p.i}`);
  }
  for (const squad of ['men', 'women']) {
    await db.run('INSERT INTO confirmations VALUES (?,?,?,?)', id, squad, players.find((p) => p.squad === squad).id, start + (LENGTH + 10) * MIN);
  }
}
const ended = await session(base - 5 * 60 * MIN, 0); // ended about an hour ago, waiting for a captain
const live = await session(base - 5 * MIN, 0);
for (const p of players.filter((_, i) => i % 3 !== 0)) {
  await mark(ended, p.id, 'present', 'self', base - 296 * MIN, 14, 18, `demo-${p.i}`);
  if (p.i % 2) await mark(live, p.id, 'present', 'self', base - 2 * MIN, 20, 12, 'demo-shared');
}
for (const [n, reason] of [['M7', 'Exam tomorrow morning'], ['W4', 'Ill']]) {
  await db.run('INSERT INTO absences SELECT ?::int, id, ?, ?::bigint FROM users WHERE index_no = ?', live, reason, now, n);
}
const first = Number(process.env.PORT ?? 3000);
const server = createApp({ db });
let port = first;
server.on('error', (e) => {
  if (e.code !== 'EADDRINUSE' || port >= first + 20) throw e;
  server.listen(++port, '127.0.0.1'); // another program has this port, so try the next one
});
server.on('listening', () => console.log(`${port === first ? '' : `Port ${first} is used by another program, so the demo is on ${port}.\n`}Demo at http://localhost:${port}
  Player: M2 (index number only)
  With the password "practice": men's captain M1, women's captain W1, admin admin`));
server.listen(port, '127.0.0.1');
