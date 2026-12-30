import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/app.js';
import { seedClub } from '../server/club.js';
import { hashPassword } from '../server/auth.js';
import { phone } from './phone.js';

const at = (s) => Date.parse(`${s}:00+05:30`);
const HALL = { lat: 6.8, lon: 79.9, accuracy: 20 };
const FAR = { lat: 6.82, lon: 79.9, accuracy: 20 };
const hash = await hashPassword('password1');
const db = await openDb('memory');
test.after(() => db.close());

/** A server with its own database and a clock the test controls. Practice: Monday 4 Jan 2027, 4 to 6 pm. */
async function setup(t, { squad = 'both' } = {}) {
  const clock = { now: at('2027-01-03T09:00') };
  await db.run('TRUNCATE users, photos, logins, venues, schedules, sessions, attendance, confirmations, audit, failures, absences, passkeys, challenges RESTART IDENTITY');
  const add = async (id, sq, role) => (await db.get('INSERT INTO users (index_no,name,squad,role,pass_hash,must_change,created_at) VALUES (?,?,?,?,?,0,?) RETURNING id',
    id, `Name ${id}`, sq, role, hash, clock.now)).id;
  const ids = { admin: await add('admin', null, 'admin'), mc: await add('mc', 'men', 'captain'), wc: await add('wc', 'women', 'captain'),
    m1: await add('m1', 'men', 'player'), m2: await add('m2', 'men', 'player'), w1: await add('w1', 'women', 'player') };
  const server = createApp({ db, now: () => clock.now });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const phoneOf = new Map(); // every pretend player has one phone, used for all their sign-ins unless a test gives another
  const client = async (id, password = 'password1', dev = '', own) => {
    const device = own ?? phoneOf.get(id) ?? phoneOf.set(id, phone(base)).get(id);
    let cookie = dev;
    const call = async (method, path, body) => {
      const res = await fetch(base + path, { method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
      for (const c of res.headers.getSetCookie()) cookie = [cookie, c.split(';')[0]].filter(Boolean).join('; ');
      const raw = await res.text();
      let data = raw;
      try { data = JSON.parse(raw); } catch { /* CSV */ }
      return { status: res.status, data, cookie: () => cookie };
    };
    let login = await call('POST', '/api/login', { indexNo: id, password });
    const ask = login.data.passkey;
    if (ask) login = await call('POST', '/api/login', { indexNo: id, passkey: ask.set ? device.get(ask.options) : device.create(ask.options) });
    return { device, call, login, ask, dev: () => cookie.split('; ').find((c) => c.startsWith('dev=')) };
  };
  const admin = await client('admin');
  const venue = await admin.call('POST', '/api/venues', { name: 'Hall', lat: HALL.lat, lon: HALL.lon, radius: 100 });
  const slot = { weekday: 1, start: '16:00', end: '18:00', squad, venueId: venue.data.id, grace: 10, openBefore: 0 };
  assert.equal((await admin.call('POST', '/api/schedule', slot)).status, 200);
  await admin.call('GET', '/api/me');
  const sid = (await db.get("SELECT id FROM sessions WHERE date = '2027-01-04'")).id;
  return { clock, db, ids, client, admin, sid, slot, base };
}
const options = async (c) => (await c.call('POST', '/api/passkey/options', {})).data;
async function checkin(c, sid, fix = HALL) {
  let o = await options(c);
  if (!o.set) {
    await c.call('POST', '/api/passkey', { response: c.device.create(o.options) });
    o = await options(c);
  }
  return c.call('POST', `/api/sessions/${sid}/checkin`, { ...fix, proof: c.device.get(o.options) });
}

test('check-in depends on server time and location', async (t) => {
  const { clock, client, sid, db } = await setup(t);
  const m1 = await client('m1');
  const m2 = await client('m2');
  clock.now = at('2027-01-04T15:59');
  assert.equal((await checkin(m1, sid)).data.code, 'too_early');
  clock.now = at('2027-01-04T16:05');
  assert.equal((await checkin(m1, sid, FAR)).data.code, 'too_far');
  assert.equal((await checkin(m1, sid, { ...HALL, accuracy: 900 })).data.code, 'inaccurate');
  assert.equal((await checkin(m1, sid, { lat: 'x' })).status, 400);
  assert.equal((await checkin(m1, sid)).data.status, 'present');
  clock.now = at('2027-01-04T16:30');
  assert.equal((await checkin(m1, sid)).data.status, 'present', 'a second tap keeps the first time');
  assert.equal((await checkin(m2, sid)).data.status, 'late');
  clock.now = at('2027-01-04T18:00');
  const w1 = await client('w1');
  assert.equal((await checkin(w1, sid)).data.code, 'closed');
  assert.equal((await db.get("SELECT COUNT(*) n FROM attendance WHERE status = 'absent'")).n, 3);
});

test('captain corrects, confirms once, and only for their squad', async (t) => {
  const { clock, client, admin, sid, ids } = await setup(t);
  const mc = await client('mc');
  const wc = await client('wc');
  const put = (c, id, status, note = 'why') => c.call('PUT', `/api/sessions/${sid}/attendance/${id}`, { status, note });
  assert.equal((await put(mc, ids.m1, 'present')).status, 409, 'not before practice');
  assert.equal((await put(mc, ids.m2, 'excused')).status, 200);
  clock.now = at('2027-01-04T17:00');
  assert.equal((await mc.call('POST', `/api/sessions/${sid}/confirm`, { squad: 'men' })).status, 409, 'not during practice');
  clock.now = at('2027-01-04T18:30');
  assert.equal((await put(mc, ids.m1, 'present', '')).status, 400, 'reason needed');
  assert.equal((await put(mc, ids.m1, 'present')).status, 200);
  assert.equal((await put(mc, ids.w1, 'present')).status, 403);
  assert.equal((await mc.call('POST', `/api/sessions/${sid}/confirm`, { squad: 'women' })).status, 403);
  assert.equal((await mc.call('POST', `/api/sessions/${sid}/confirm`, { squad: 'men' })).status, 200);
  assert.equal((await put(mc, ids.m1, 'late')).status, 409, 'locked');
  assert.equal((await mc.call('POST', `/api/sessions/${sid}/reopen`, { squad: 'men' })).status, 403);
  assert.equal((await put(wc, ids.w1, 'late')).status, 200, 'women stay open');
  assert.equal((await admin.call('POST', `/api/sessions/${sid}/reopen`, { squad: 'men' })).status, 200);
  assert.equal((await put(mc, ids.m1, 'late')).status, 200);
  clock.now = at('2027-01-05T18:01');
  assert.equal((await put(mc, ids.m1, 'present')).status, 409, '24 hours passed');
  assert.equal((await admin.call('POST', `/api/sessions/${sid}/confirm`, { squad: 'men' })).status, 200);
  const report = (await admin.call('GET', '/api/report?squad=men&from=2027-01-01&to=2027-01-31')).data;
  assert.equal(report.practices, 1);
  assert.equal(report.unconfirmed, 0);
  assert.equal(report.players.find((p) => p.id === ids.m1).percent, 100);
  assert.equal(report.players.find((p) => p.id === ids.m2).percent, null, 'excused is not counted');
  const csv = (await admin.call('GET', '/api/report.csv?squad=men&from=2027-01-01&to=2027-01-31')).data;
  assert.match(csv, /m1,Name m1,0,1,0,0,100/);
});

test('a captain rejection cannot be undone by the player', async (t) => {
  const { clock, client, sid, ids } = await setup(t);
  const [mc, m1] = [await client('mc'), await client('m1')];
  clock.now = at('2027-01-04T16:05');
  await checkin(m1, sid);
  await mc.call('PUT', `/api/sessions/${sid}/attendance/${ids.m1}`, { status: 'absent', note: 'not in the hall' });
  assert.equal((await checkin(m1, sid)).status, 409);
});

test('roster flags a shared phone and a far-away attempt', async (t) => {
  const { clock, client, sid, ids, db } = await setup(t);
  const m1 = await client('m1');
  const m2 = await client('m2');
  const mc = await client('mc');
  clock.now = at('2027-01-04T16:05');
  await checkin(m2, sid, FAR);
  let roster = (await mc.call('GET', `/api/sessions/${sid}/roster`)).data;
  assert.ok(Number(roster.players.find((p) => p.id === ids.m2).refused_m) > 2000);
  assert.equal(roster.players.length, 3, 'men only');
  await checkin(m1, sid);
  await checkin(m2, sid);
  await db.run("UPDATE attendance SET device = 'same'"); // normally stopped at sign-in
  roster = (await mc.call('GET', `/api/sessions/${sid}/roster`)).data;
  assert.deepEqual(roster.players.find((p) => p.id === ids.m1).sharedWith, ['Name m2']);
  assert.ok(!('device' in roster.players[0]));
});

test('squad separation and roles', async (t) => {
  const { clock, client, sid, ids, slot } = await setup(t, { squad: 'women' });
  const [m1, mc] = [await client('m1'), await client('mc')];
  clock.now = at('2027-01-04T16:05');
  assert.equal((await checkin(m1, sid)).status, 403);
  assert.equal((await mc.call('GET', `/api/sessions/${sid}/roster`)).status, 403);
  assert.equal((await m1.call('GET', '/api/players')).status, 403);
  assert.equal((await mc.call('PUT', `/api/players/${ids.m1}`, { role: 'captain' })).status, 403);
  assert.equal((await mc.call('POST', `/api/players/${ids.w1}/reset`, {})).status, 403);
  assert.equal((await mc.call('POST', '/api/schedule', { ...slot, weekday: 2 })).status, 403);
  assert.equal((await mc.call('POST', '/api/schedule', { ...slot, weekday: 2, squad: 'men' })).status, 200);
});

test('schedule: overlaps, cancelling and stopping', async (t) => {
  const { clock, client, admin, sid, slot, db } = await setup(t);
  assert.equal((await admin.call('POST', '/api/schedule', { ...slot, start: '17:00', end: '19:00' })).status, 409);
  assert.equal((await admin.call('POST', '/api/schedule', { ...slot, start: '18:00', end: '17:00' })).status, 400);
  assert.equal((await admin.call('POST', '/api/sessions', { ...slot, date: '2027-01-02' })).status, 400);
  assert.equal((await admin.call('POST', '/api/sessions', { ...slot, date: '2027-01-06' })).status, 200);
  assert.equal((await admin.call('POST', `/api/sessions/${sid}/cancel`, { note: 'Hall closed' })).status, 200);
  clock.now = at('2027-01-04T16:05');
  const m1 = await client('m1');
  assert.equal((await checkin(m1, sid)).data.code, 'cancelled');
  clock.now = at('2027-01-04T19:00');
  await admin.call('GET', '/api/me');
  assert.equal((await db.get('SELECT COUNT(*) n FROM attendance')).n, 0, 'nobody is absent from a cancelled practice');
  await admin.call('POST', `/api/sessions/${sid}/restore`, {});
  await admin.call('GET', '/api/me');
  assert.equal((await db.get('SELECT COUNT(*) n FROM attendance')).n, 5);
  const weekly = (await admin.call('GET', '/api/schedule')).data.weekly[0];
  assert.equal((await admin.call('DELETE', `/api/schedule/${weekly.id}`)).status, 200);
  await admin.call('GET', '/api/me');
  assert.equal((await db.get('SELECT COUNT(*) n FROM sessions WHERE schedule_id = ?', weekly.id)).n, 1, 'past kept, future gone');
});

test('accounts: index-only players, captain passwords, deactivation, throttling', async (t) => {
  const { client, ids, db, base, admin } = await setup(t);
  const mc = await client('mc');
  const add = (players) => mc.call('POST', '/api/players', { squad: 'men', players });
  assert.equal((await add([{ indexNo: 'n1', name: 'New' }, { indexNo: 'M1', name: 'Dup' }])).status, 409);
  assert.equal((await db.get("SELECT COUNT(*) n FROM users WHERE index_no = 'n1'")).n, 0, 'all or nothing');
  assert.equal((await add([{ indexNo: 'n1', name: '<b>New</b>' }])).data.added, 1);
  const player = await client('n1', '');
  assert.equal(player.login.data.mustChange, false, 'players need only the index number');
  assert.equal((await player.call('GET', '/api/home')).status, 200);
  const { id } = await db.get("SELECT id FROM users WHERE index_no = 'n1'");
  assert.equal((await mc.call('PUT', `/api/players/${id}`, { role: 'captain' })).status, 403);
  const created = (await admin.call('PUT', `/api/players/${id}`, { role: 'captain' })).data;
  assert.equal((await player.call('GET', '/api/me')).status, 401, 'passwordless sign-in ends on promotion');
  assert.equal((await client('n1', '')).login.data.code, 'password');
  assert.equal((await client('n1', 'wrong')).login.status, 401);
  const n1 = await client('n1', created.password);
  assert.equal(n1.login.data.mustChange, true);
  assert.equal((await n1.call('GET', '/api/home')).status, 403);
  assert.equal((await n1.call('POST', '/api/password', { current: created.password, next: 'short' })).status, 400);
  assert.equal((await n1.call('POST', '/api/password', { current: created.password, next: 'longenough' })).status, 200);
  assert.equal((await n1.call('GET', '/api/home')).status, 200);
  const m1 = await client('m1');
  await mc.call('PUT', `/api/players/${ids.m1}`, { active: false });
  assert.equal((await m1.call('GET', '/api/me')).status, 401);
  for (let i = 0; i < 8; i++) await client('wc', 'wrong');
  assert.equal((await client('wc')).login.status, 429);
  assert.equal((await fetch(`${base}/api/players`)).status, 401);
  assert.equal((await fetch(`${base}/..%2fserver/app.js`)).status, 404);
  assert.equal((await fetch(`${base}/api/login`, { method: 'POST', body: '{}' })).status, 415);
});

test('sign-up waits for the right captain', async (t) => {
  const { clock, client, db, sid, base } = await setup(t);
  const signup = (b) => fetch(`${base}/api/signup`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ indexNo: 'new1', name: 'New Player', squad: 'men', ...b }) });
  assert.equal((await signup({ name: ' ' })).status, 400);
  assert.equal((await signup({ squad: 'both' })).status, 400);
  assert.equal((await signup({ indexNo: 'M1' })).status, 409);
  assert.equal((await signup({ role: 'admin' })).status, 200);
  assert.equal((await signup({ indexNo: 'NEW1' })).status, 409);
  const row = async () => (await db.get("SELECT * FROM users WHERE index_no = 'new1'"));
  assert.equal((await row()).role, 'player');
  assert.equal((await client('new1', '')).login.status, 403);
  assert.equal((await client('nobody', '')).login.status, 401);
  const [mc, wc] = [await client('mc'), await client('wc')];
  assert.equal((await mc.call('GET', '/api/manage/sessions')).data.waiting, 1);
  assert.equal((await wc.call('GET', '/api/manage/sessions')).data.waiting, 0);
  const id = (await row()).id;
  assert.equal((await wc.call('POST', `/api/players/${id}/approve`, {})).status, 403);
  assert.equal((await mc.call('PUT', `/api/players/${id}`, { active: true })).status, 409);
  clock.now = at('2027-01-04T16:05');
  assert.equal((await mc.call('POST', `/api/players/${id}/approve`, {})).status, 200);
  assert.equal((await mc.call('POST', `/api/players/${id}/decline`, {})).status, 409, 'members cannot be declined');
  const p = await client('new1', '');
  assert.equal(p.login.data.mustChange, false);
  assert.equal((await checkin(p, sid)).data.status, 'present');
  await signup({ indexNo: 'new2' });
  const other = (await db.get("SELECT id FROM users WHERE index_no = 'new2'")).id;
  assert.equal((await mc.call('POST', `/api/players/${other}/decline`, {})).status, 200);
  assert.equal((await client('new2', '')).login.status, 401);
});

test('many players can check in at the same moment', async (t) => {
  const { clock, client, admin, sid } = await setup(t);
  const list = Array.from({ length: 30 }, (_, i) => ({ indexNo: `p${i}`, name: `Player ${i}` }));
  assert.equal((await admin.call('POST', '/api/players', { squad: 'men', players: list })).status, 200);
  clock.now = at('2027-01-04T16:05');
  const clients = await Promise.all(list.map((p) => client(p.indexNo, '')));
  const results = await Promise.all(clients.flatMap((c) => [checkin(c, sid), checkin(c, sid)])); // each taps twice
  assert.ok(results.every((r) => r.status === 200 && r.data.status === 'present'));
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM attendance WHERE source = 'self'")).n, 30);
});

test('visitors see times but no people or coordinates; files are cached', async (t) => {
  const { base } = await setup(t);
  const r = await (await fetch(`${base}/api/public`)).json();
  assert.deepEqual(Object.keys(r.next).sort(), ['ends_at', 'squad', 'starts_at', 'venue']);
  assert.deepEqual(Object.keys(r.weekly[0]).sort(), ['end_min', 'squad', 'start_min', 'venue', 'weekday']);
  const page = await fetch(`${base}/app.js`);
  assert.equal(page.headers.get('content-encoding'), 'gzip');
  assert.equal((await fetch(`${base}/app.js`, { headers: { 'if-none-match': page.headers.get('etag') } })).status, 304);
});

test('editing weekly and single practices', async (t) => {
  const { clock, client, admin, sid, slot, ids } = await setup(t);
  const weekly = (await admin.call('GET', '/api/schedule')).data.weekly[0];
  const session = (date) => db.get('SELECT * FROM sessions WHERE date = ?', date);
  const edit = (c, id, b) => c.call('PUT', `/api/sessions/${id}`, { ...slot, ...b });
  assert.equal((await edit(admin, sid, { start: '16:30', end: '19:00', note: 'Bring water' })).status, 200);
  assert.equal((await session('2027-01-04')).ends_at, at('2027-01-04T19:00'));
  // A weekly change moves next week but keeps the date that was changed on its own.
  assert.equal((await admin.call('PUT', `/api/schedule/${weekly.id}`, { ...slot, start: '17:00', end: '20:00' })).status, 200);
  assert.equal((await session('2027-01-04')).starts_at, at('2027-01-04T16:30'));
  assert.equal((await session('2027-01-11')).starts_at, at('2027-01-11T17:00'));
  assert.equal((await admin.call('PUT', `/api/schedule/${weekly.id}`, { ...slot, weekday: 2 })).status, 200);
  await admin.call('GET', '/api/me');
  assert.equal(await session('2027-01-11'), undefined);
  assert.ok(await session('2027-01-12'));
  const m1 = await client('m1');
  assert.equal((await edit(m1, sid, {})).status, 403);
  clock.now = at('2027-01-04T17:00');
  assert.equal((await m1.call('GET', '/api/home')).data.upcoming[0].note, 'Bring water');
  assert.equal((await edit(admin, sid, { start: '17:30', end: '19:00' })).status, 409, 'start is fixed once practice begins');
  assert.equal((await edit(admin, sid, { start: '16:30', end: '16:50' })).status, 400);
  assert.equal((await edit(admin, sid, { start: '16:30', end: '20:00' })).status, 200, 'practice can be extended');
  clock.now = at('2027-01-04T20:01');
  assert.equal((await edit(admin, sid, { start: '16:30', end: '22:00' })).status, 409);
  assert.ok(ids.m1);
});

test('one phone, one player', async (t) => {
  const { clock, client, sid, ids, admin, base } = await setup(t);
  clock.now = at('2027-01-04T16:02');
  const get = async (id) => (await (await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ indexNo: id }) })).json()).passkey;
  const status = async (...args) => (await client(...args)).login.status;
  assert.equal(await status('m1', '', '', phone(base, { unlocked: false })), 400, 'needs a fingerprint, face or lock');
  assert.equal(await status('m1', '', '', phone('https://evil.example')), 400);
  const m1 = await client('m1');
  assert.equal(m1.login.status, 200);
  assert.equal((await m1.call('GET', '/api/me')).status, 200);
  assert.equal(await status('m1'), 200, 'any browser on the same phone');

  // Someone else's phone
  assert.equal(await status('m1', '', '', phone(base)), 401);
  const id = (await get('m1')).options.allowCredentials[0].id;
  const thief = phone(base);
  assert.equal(await status('m1', '', '', { get: (o) => ({ ...thief.get(o), id, rawId: id }) }), 401, 'a phone claiming to be mine');
  assert.equal((await fetch(`${base}/api/me`)).status, 401);

  // Another player on my phone
  const other = await client('m2', '', m1.dev());
  assert.equal(other.login.status, 403);
  assert.equal(other.ask, undefined);
  assert.ok((await get('m2')).options.excludeCredentials.some((c) => c.id === id), 'the phone itself refuses too');
  assert.equal(await status('admin', 'password1', m1.dev()), 200, 'staff use a password, on any device');

  // Each answer from the phone works once, for a few minutes
  const send = async (response) => (await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ indexNo: 'm1', passkey: response }) })).status;
  const answer = m1.device.get((await get('m1')).options);
  assert.equal(await send(answer), 200);
  assert.equal(await send(answer), 401);
  const old = m1.device.get((await get('m1')).options);
  clock.now += 4 * 60_000;
  assert.equal(await send(old), 401);

  // Checking in asks the phone again
  assert.equal((await m1.call('POST', `/api/sessions/${sid}/checkin`, HALL)).status, 403);
  assert.equal((await checkin(m1, sid)).data.status, 'present');
  const [mc, wc] = [await client('mc'), await client('wc')];
  const roster = await mc.call('GET', `/api/sessions/${sid}/roster?squad=men`);
  assert.equal(roster.data.players.find((p) => p.id === ids.m1).new_phone, true);

  // A new phone, once the captain allows it
  assert.equal((await wc.call('DELETE', `/api/players/${ids.m1}/passkey`)).status, 403);
  assert.equal((await mc.call('DELETE', `/api/players/${ids.mc}/passkey`)).status, 403);
  assert.equal((await mc.call('DELETE', `/api/players/${ids.m1}/passkey`)).status, 200);
  assert.equal((await m1.call('GET', '/api/me')).status, 401, 'the old phone is signed out');
  assert.equal(await status('m1', '', '', phone(base)), 200);
  assert.equal(await status('m1'), 401, 'the old phone no longer works');
  assert.equal(await status('m2', '', m1.dev()), 200, 'the old phone is free for someone else');
  assert.equal((await admin.call('DELETE', `/api/players/${ids.mc}/passkey`)).status, 200);
});

test('a check-in counts from the tap, within limits', async (t) => {
  const { clock, client, sid, db, ids } = await setup(t);
  const [m1, m2, w1] = [await client('m1'), await client('m2'), await client('w1')];
  clock.now = at('2027-01-04T16:10') + 12_000; // the cut-off is 16:10
  assert.equal((await checkin(m1, sid, { ...HALL, waited: 15_000 })).data.status, 'present');
  clock.now = at('2027-01-04T16:11');
  assert.equal((await checkin(m2, sid, { ...HALL, waited: 3_600_000 })).data.status, 'late', 'a false wait gains 30 seconds at most');
  clock.now = at('2027-01-04T18:00') + 5000;
  await w1.call('GET', '/api/home'); // this marks everyone else absent
  assert.equal((await db.get('SELECT status FROM attendance WHERE session_id = ? AND user_id = ?', sid, ids.w1)).status, 'absent');
  assert.equal((await checkin(w1, sid)).data.code, 'closed');
  assert.equal((await checkin(w1, sid, { ...HALL, waited: 10_000 })).data.status, 'late', 'tapped just before the end');
});

test('a player gives a reason and the captain decides', async (t) => {
  const { clock, client, sid, ids } = await setup(t);
  const [m1, m2, mc, wc] = [await client('m1'), await client('m2'), await client('mc'), await client('wc')];
  const say = (c, reason) => c.call('POST', `/api/sessions/${sid}/absence`, { reason });
  const seen = async () => (await mc.call('GET', `/api/sessions/${sid}/roster?squad=men`)).data.players.find((p) => p.id === ids.m1);
  assert.equal((await say(m1, ' ')).status, 400);
  assert.equal((await say(m1, 'Exam')).status, 200);
  assert.equal((await say(m2, 'Travelling')).status, 200);
  assert.equal((await seen()).reason, 'Exam');
  assert.equal((await seen()).status, null, 'a reason alone changes nothing');
  assert.equal((await m1.call('GET', '/api/home')).data.upcoming.find((s) => s.id === sid).reason, 'Exam');
  const away = async (c, squad) => (await c.call('GET', '/api/manage/sessions')).data.items.find((s) => s.id === sid && s.squad === squad).away;
  assert.deepEqual([await away(mc, 'men'), await away(wc, 'women')], [2, 0]);
  assert.equal((await mc.call('PUT', `/api/sessions/${sid}/attendance/${ids.m1}`, { status: 'excused', note: 'Exam' })).status, 200);
  assert.equal(await away(mc, 'men'), 1);
  clock.now = at('2027-01-04T16:05');
  assert.equal((await checkin(m2, sid)).data.status, 'present', 'they can still come');
  assert.equal((await say(m2, 'x')).status, 409);
  assert.equal(await away(mc, 'men'), 0);
  assert.equal((await m1.call('DELETE', `/api/sessions/${sid}/absence`)).status, 200);
  assert.equal((await seen()).reason, null);
  clock.now = at('2027-01-04T18:00');
  assert.equal((await say(m1, 'late excuse')).status, 409);
});

test('team page shows captains, vice-captains and the manager', async (t) => {
  const { client, ids, admin } = await setup(t);
  const [mc, m1, w1] = [await client('mc'), await client('m1'), await client('w1')];
  const put = (c, id, body) => c.call('PUT', `/api/players/${id}`, body);
  assert.equal((await put(mc, ids.m1, { post: 'manager' })).status, 403);
  assert.equal((await put(mc, ids.m1, { phone: '0712345678' })).status, 403);
  assert.equal((await put(admin, ids.m1, { post: 'boss' })).status, 400);
  assert.equal((await put(admin, ids.mc, { post: 'vice_captain' })).status, 400);
  assert.equal((await put(admin, ids.m1, { post: 'manager', phone: 'javascript:1' })).status, 400);
  assert.equal((await put(admin, ids.m1, { post: 'manager', phone: '071 234 5678' })).status, 200);
  assert.equal((await put(admin, ids.m2, { post: 'vice_captain' })).status, 200);
  await put(admin, ids.mc, { phone: '071 000 0000' });
  assert.equal((await client('mc')).login.data.role, 'captain', 'a phone number does not get in the way of signing in');
  const team = async () => (await w1.call('GET', '/api/team')).data;
  assert.deepEqual((await team()).map((p) => [p.name, p.role, p.post]).sort(),
    [['Name m1', 'player', 'manager'], ['Name m2', 'player', 'vice_captain'], ['Name mc', 'captain', null], ['Name wc', 'captain', null]]);
  assert.ok(!JSON.stringify(await team()).includes('index_no'));
  assert.equal((await m1.call('GET', '/api/players')).status, 403, 'a manager is still an ordinary player');
  assert.equal((await m1.call('PUT', '/api/profile', { hand: 'left' })).data.phone, '071 234 5678', 'kept when not sent');
  await put(admin, ids.m2, { role: 'captain' });
  assert.equal((await team()).find((p) => p.name === 'Name m2').post, null);
  await put(admin, ids.m1, { active: false });
  assert.equal((await team()).length, 3);
});

test('profile details and photos', async (t) => {
  const { client, admin, ids, base } = await setup(t);
  const [m1, m2, mc, wc] = [await client('m1'), await client('m2'), await client('mc'), await client('wc')];
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7)]).toString('base64');
  assert.equal((await m1.call('PUT', '/api/profile', { batch: 'Engineering 21', hand: 'left', role: 'admin' })).data.role, 'player');
  assert.equal((await m1.call('PUT', '/api/profile', { hand: 'both' })).status, 400);
  assert.equal((await m1.call('POST', '/api/photo', { data: Buffer.from('<svg onload=alert(1)>'.repeat(20)).toString('base64') })).status, 400);
  assert.equal((await m1.call('POST', '/api/photo', { data: 'A'.repeat(400_000) })).status, 413);
  assert.ok((await m1.call('POST', '/api/photo', { data: jpeg })).data.photo_at);
  const see = async (c) => (await c.call('GET', `/api/photos/${ids.m1}`)).status;
  assert.deepEqual([await see(m1), await see(mc), await see(admin), await see(m2), await see(wc)], [200, 200, 200, 404, 404]);
  assert.equal((await fetch(`${base}/api/photos/${ids.m1}`)).status, 401);
  assert.equal((await wc.call('DELETE', `/api/players/${ids.m1}/photo`)).status, 403);
  assert.equal((await mc.call('DELETE', `/api/players/${ids.m1}/photo`)).status, 200);
  assert.equal(await see(m1), 404);
});

test('a new club database gets the real timetable once', async (t) => {
  const { admin } = await setup(t);
  assert.equal(await seedClub(db), false, 'never added on top of existing data');
  await db.run('TRUNCATE venues CASCADE');
  assert.equal(await seedClub(db), true);
  const { weekly } = (await admin.call('GET', '/api/schedule')).data;
  assert.deepEqual(weekly.map((w) => [w.weekday, w.start_min, w.end_min, w.squad, w.grace_min]),
    [[1, 990, 1320, 'both', 150], [3, 990, 1320, 'both', 150], [5, 1080, 1320, 'both', 150], [6, 540, 720, 'both', 150]]);
});
