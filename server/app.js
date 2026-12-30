import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { hashPassword, checkPassword, tempPassword, newToken, hashToken } from './auth.js';
import {
  localDate, atLocal, weekdayOf, addDays, isDate, parseTime, judgeCheckIn, CONFIRM_WINDOW, MAX_ACCURACY_M, MAX_WAIT,
} from './rules.js';

import { passkeys, siteOf } from './passkeys.js';

const DAY = 86_400_000;
const LOGIN_TTL = 60 * DAY;
const HORIZON_DAYS = 14; // how far ahead weekly slots become real practices
const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2',
  '.png': 'image/png', '.jpg': 'image/jpeg',
};

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}
const fail = (status, message, extra) => { throw new HttpError(status, message, extra); };

const clock = (ms) => new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Colombo', hour: 'numeric', minute: '2-digit' })
  .format(ms).toLowerCase();

const text = (v, label, max = 80) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) fail(400, `${label} is required.`);
  if (s.length > max) fail(400, `${label} can be at most ${max} characters.`);
  return s;
};
const phoneNumber = (v) => {
  if (!v) return null;
  const s = text(v, 'Phone number', 20);
  return /^\+?\d[\d -]{6,}$/.test(s) ? s : fail(400, 'Enter a phone number, such as 071 234 5678.');
};
const int = (v, label, min, max) => {
  if (!Number.isInteger(v) || v < min || v > max) fail(400, `${label} must be between ${min} and ${max}.`);
  return v;
};
const oneOf = (v, options, label) => (options.includes(v) ? v : fail(400, `${label} is not valid.`));

export function createApp({ db, now = Date.now }) {
  const { get, all, run } = db;
  const phones = passkeys({ db, now });
  const audit = (actor, action, { session = null, user = null, detail = null } = {}) =>
    run('INSERT INTO audit (at, actor, action, session_id, user_id, detail) VALUES (?,?,?,?,?,?)',
      now(), actor, action, session, user, detail);

  // ---- Keeping practices up to date ----

  const timesFor = (date, s) => {
    const starts = atLocal(date, s.start_min);
    return { opens: starts - s.open_before * 60_000, starts, late: starts + s.grace_min * 60_000, ends: atLocal(date, s.end_min) };
  };
  const insertSession = async (scheduleId, date, s) => {
    const t = timesFor(date, s);
    return (await get(`INSERT INTO sessions (schedule_id, date, opens_at, starts_at, late_at, ends_at, squad, venue_id)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING id`, scheduleId, date, t.opens, t.starts, t.late, t.ends, s.squad, s.venue_id))?.id;
  };
  const upcomingDates = (weekday) => {
    const today = localDate(now());
    return Array.from({ length: HORIZON_DAYS + 1 }, (_, i) => addDays(today, i)).filter((d) => weekdayOf(d) === weekday);
  };

  let due = 0; // when tick next has something to do, so ordinary requests skip it and an idle database can sleep

  /** Create upcoming practices, and write absentees for practices that have ended. */
  async function tick() {
    await db.transaction(async () => {
      await run('SELECT pg_advisory_xact_lock(1)');
      for (const s of await all('SELECT * FROM schedules WHERE active = 1')) {
        for (const d of upcomingDates(s.weekday)) if (timesFor(d, s).ends > now()) await insertSession(s.id, d, s);
      }
      for (const s of await all('SELECT * FROM sessions WHERE closed = 0 AND cancelled = 0 AND ends_at <= ?', now())) {
        await run(`INSERT INTO attendance (session_id, user_id, status, source, marked_at)
          SELECT ?::int, id, 'absent', 'auto', ?::bigint FROM users
          WHERE active = 1 AND role <> 'admin' AND created_at <= ? AND (? = 'both' OR squad = ?)
          ON CONFLICT DO NOTHING`, s.id, s.ends_at, s.ends_at, s.squad, s.squad);
        await run('UPDATE sessions SET closed = 1 WHERE id = ?', s.id);
      }
      const end = (await get('SELECT MIN(ends_at) AS at FROM sessions WHERE closed = 0 AND cancelled = 0')).at;
      // At most 5 minutes, because another copy of the server may have changed the practices.
      due = Math.min(end ?? Infinity, atLocal(addDays(localDate(now()), 1), 0), now() + 5 * 60_000);
    });
  }

  // ---- Permissions ----

  const squadsOf = (user) => (user.role === 'admin' ? ['men', 'women'] : [user.squad]);
  const coversSquad = (user, squad) => squad === 'both' || squadsOf(user).includes(squad);
  const findSession = async (id) => await get(`SELECT s.*, v.name AS venue, v.lat, v.lon, v.radius
    FROM sessions s JOIN venues v ON v.id = s.venue_id WHERE s.id = ?`, id) ?? fail(404, 'That practice no longer exists.');
  const managedSession = async (user, id) => {
    const s = await findSession(id);
    if (!coversSquad(user, s.squad)) fail(403, 'That practice belongs to the other team.');
    return s;
  };
  const managedSquad = (user, session, squad) => {
    const wanted = squad ?? (session.squad === 'both' ? squadsOf(user)[0] : session.squad);
    if (!squadsOf(user).includes(wanted) || (session.squad !== 'both' && session.squad !== wanted)) {
      fail(403, 'You can only manage your own team.');
    }
    return wanted;
  };
  const confirmation = (sessionId, squad) => get(`SELECT c.at, u.name AS by FROM confirmations c JOIN users u ON u.id = c.by_user
    WHERE c.session_id = ? AND c.squad = ?`, sessionId, squad);
  /** Why this register cannot be edited, or null when it can. */
  const lockReason = async (user, session, squad) => {
    if (session.cancelled) return 'This practice was cancelled.';
    if (await confirmation(session.id, squad)) return 'This register is confirmed. An admin can reopen it.';
    if (user.role !== 'admin' && now() > session.ends_at + CONFIRM_WINDOW) {
      return 'The 24 hours for confirming this register have passed. Ask an admin to finish it.';
    }
    return null;
  };
  const assertOpen = async (user, session, squad) => {
    const reason = await lockReason(user, session, squad);
    if (reason) fail(409, reason);
  };
  const managedPlayer = async (user, id, pending = 0) => {
    const p = await get("SELECT * FROM users WHERE id = ? AND role <> 'admin'", id) ?? fail(404, 'Player not found.');
    if (user.role !== 'admin' && (p.squad !== user.squad || (p.role !== 'player' && p.id !== user.id))) {
      fail(403, 'You can only manage players in your own team.');
    }
    if (p.pending !== pending) fail(409, pending ? 'Someone has already dealt with this sign-up.' : 'Approve this player first.');
    return p;
  };

  // ---- Shared validation ----

  const practiceInput = async (user, b) => {
    const squad = oneOf(b.squad, ['men', 'women', 'both'], 'Team');
    if (!coversSquad(user, squad)) fail(403, 'You can only schedule practices for your own team.');
    const start_min = parseTime(b.start) ?? fail(400, 'Choose a start time.');
    const end_min = parseTime(b.end) ?? fail(400, 'Choose an end time.');
    if (end_min <= start_min) fail(400, 'The end time must be after the start time.');
    const grace_min = int(b.grace, 'Minutes before a player counts as late', 0, 600);
    if (grace_min >= end_min - start_min) fail(400, 'The late cut-off must fall before practice ends.');
    const venue = await get('SELECT id FROM venues WHERE id = ?', int(b.venueId, 'Venue', 1, 1e9)) ?? fail(400, 'Choose a venue.');
    return { squad, start_min, end_min, grace_min, open_before: int(b.openBefore, 'Early check-in minutes', 0, 60), venue_id: venue.id };
  };
  const assertNoClash = async (date, s, { session = 0, schedule = 0 } = {}) => {
    const t = timesFor(date, s);
    const clash = await get(`SELECT starts_at, ends_at FROM sessions WHERE cancelled = 0 AND starts_at < ? AND ends_at > ?
      AND (squad = 'both' OR ? = 'both' OR squad = ?) AND id <> ? AND COALESCE(schedule_id, 0) <> ?`,
    t.ends, t.starts, s.squad, s.squad, session, schedule);
    if (clash) fail(409, `This overlaps a practice on ${date}, ${clock(clash.starts_at)} to ${clock(clash.ends_at)}.`);
  };
  const venueInput = (b) => {
    const { lat, lon } = b;
    if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180) {
      fail(400, 'Set the venue location first.');
    }
    return [text(b.name, 'Venue name'), lat, lon, int(b.radius, 'Allowed distance', 20, 500)];
  };

  const reportRows = async (user, q) => {
    const from = isDate(q.get('from')) ? q.get('from') : addDays(localDate(now()), -30);
    const to = isDate(q.get('to')) ? q.get('to') : localDate(now());
    const squad = oneOf(q.get('squad') ?? squadsOf(user)[0], squadsOf(user), 'Team');
    const players = (await all(`SELECT u.id, u.name, u.index_no,
        COUNT(*) FILTER (WHERE a.status = 'present') AS present, COUNT(*) FILTER (WHERE a.status = 'late') AS late,
        COUNT(*) FILTER (WHERE a.status = 'absent') AS absent, COUNT(*) FILTER (WHERE a.status = 'excused') AS excused
      FROM users u LEFT JOIN (
        SELECT a.* FROM attendance a JOIN sessions s ON s.id = a.session_id
        WHERE s.closed = 1 AND s.cancelled = 0 AND s.date BETWEEN ? AND ?
      ) a ON a.user_id = u.id
      WHERE u.role <> 'admin' AND u.squad = ? AND (u.active = 1 OR a.user_id IS NOT NULL)
      GROUP BY u.id ORDER BY lower(u.name)`, from, to, squad))
      .map((p) => {
        const counted = p.present + p.late + p.absent;
        return { ...p, percent: counted ? Math.round(((p.present + p.late) / counted) * 100) : null };
      });
    const held = await get(`SELECT COUNT(*) AS n, COUNT(*) FILTER (WHERE c.session_id IS NULL) AS unconfirmed FROM sessions s
      LEFT JOIN confirmations c ON c.session_id = s.id AND c.squad = ?
      WHERE s.closed = 1 AND s.cancelled = 0 AND s.date BETWEEN ? AND ? AND s.squad IN (?, 'both')`, squad, from, to, squad);
    return { from, to, squad, practices: held.n, unconfirmed: held.unconfirmed, players };
  };

  // ---- Routes: [method, path, who, handler] ----

  const ANY = ['player', 'captain', 'admin'];
  const STAFF = ['captain', 'admin'];

  const publicUser = (u) => ({ id: u.id, name: u.name, indexNo: u.index_no, squad: u.squad, role: u.role,
    batch: u.batch, hand: u.hand, post: u.post, phone: u.phone, photo_at: u.photo_at ?? null, mustChange: u.role !== 'player' && !!u.must_change });

  const routes = [
    // What visitors see before signing in: times and places only, never people or coordinates.
    ['GET', '/api/public', null, async () => ({
      now: now(),
      next: await get(`SELECT s.starts_at, s.ends_at, s.squad, v.name AS venue FROM sessions s JOIN venues v ON v.id = s.venue_id
        WHERE s.cancelled = 0 AND s.ends_at > ? ORDER BY s.starts_at LIMIT 1`, now()) ?? null,
      weekly: await all(`SELECT s.weekday, s.start_min, s.end_min, s.squad, v.name AS venue FROM schedules s JOIN venues v ON v.id = s.venue_id
        WHERE s.active = 1 ORDER BY (s.weekday + 6) % 7, s.start_min`),
    })],
    ['POST', '/api/login', null, async ({ body, req, setCookie, device }) => {
      const indexNo = text(body.indexNo, 'Index number', 40);
      const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
      const ip = process.env.TRUST_PROXY === '1' || process.env.VERCEL
        ? (req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim() : req.socket.remoteAddress;
      const key = `${indexNo.toLowerCase()}|${ip}`;
      const f = await get('SELECT n FROM failures WHERE key = ? AND until > ?', key, now());
      if (f?.n >= 8) fail(429, 'Too many wrong attempts. Try again in 15 minutes.');
      const wrong = async (message, extra) => {
        await run(`INSERT INTO failures (key, n, until) VALUES (?,1,?) ON CONFLICT (key) DO UPDATE
          SET n = CASE WHEN failures.until > ? THEN failures.n + 1 ELSE 1 END, until = excluded.until`, key, now() + 15 * 60_000, now());
        fail(401, message, extra);
      };
      const u = await get(`SELECT u.*, p.at AS photo_at FROM users u LEFT JOIN photos p ON p.user_id = u.id
        WHERE lower(u.index_no) = lower(?) AND (u.active = 1 OR u.pending = 1)`, indexNo);
      if (!u) await wrong('No account has that index number. Check it, or create an account.');
      if (u.pending) fail(403, 'Your account is waiting for approval. Ask the admin or your captain to approve it.');
      // Staff sign in with a password, on any device. Players sign in only on their own phone, set up the first time.
      if (u.role !== 'player') {
        if (!password) fail(401, 'Captains and admins also need a password.', { code: 'password' });
        if (!(await checkPassword(password, u.pass_hash))) await wrong('That password is wrong.', { code: 'password' });
      }
      const browser = device ?? newToken();
      if (u.role === 'player') {
        const site = siteOf(req);
        if (!site.right) fail(409, `Open ${site.origin} to sign in.`);
        const taken = 'This phone belongs to another player. Sign in on your own phone.';
        if (await phones.taken(u.id, device)) fail(403, taken);
        const mine = await phones.find(u.id);
        if (!body.passkey) return { passkey: { set: !!mine, options: mine ? await phones.proofOptions(mine, site) : await phones.setupOptions(u, site) } };
        if (mine && !(await phones.prove(mine, body.passkey, site))) await wrong('This is not the phone set up for that index number. Use your own phone, or ask your captain to allow a new one.');
        if (!mine) {
          if (!(await phones.setup(u, body.passkey, site, browser))) fail(400, 'Your phone could not be set up. Try again.');
          await audit(u.id, 'set_phone', { user: u.id });
        }
      }
      await run('DELETE FROM failures WHERE key = ? OR until < ?', key, now());
      const token = newToken();
      await run('DELETE FROM logins WHERE expires_at < ?', now());
      await run('INSERT INTO logins VALUES (?,?,?)', hashToken(token), u.id, now() + LOGIN_TTL);
      setCookie('sid', token, LOGIN_TTL);
      setCookie('dev', browser, 365 * DAY);
      return publicUser(u);
    }],
    ['POST', '/api/signup', null, async ({ body }) => {
      const indexNo = text(body.indexNo, 'Index number', 20);
      const name = text(body.name, 'Name');
      const squad = oneOf(body.squad, ['men', 'women'], 'Team');
      if (await get('SELECT 1 FROM users WHERE lower(index_no) = lower(?)', indexNo)) fail(409, 'That index number already has an account. Go back and sign in with it.');
      if ((await get('SELECT COUNT(*) AS n FROM users WHERE pending = 1')).n >= 200) fail(429, 'Too many sign-ups are waiting for approval. Tell your captain.');
      await run(`INSERT INTO users (index_no, name, squad, role, pass_hash, must_change, active, pending, created_at)
        VALUES (?,?,?,'player','',0,0,1,?)`, indexNo, name, squad, now());
      return {};
    }],
    ['POST', '/api/logout', ANY, async ({ token, setCookie }) => {
      await run('DELETE FROM logins WHERE token_hash = ?', hashToken(token));
      setCookie('sid', '', 0);
      return {};
    }],
    ['GET', '/api/me', ANY, async ({ user }) => publicUser(user)],
    ['POST', '/api/password', STAFF, async ({ user, body, token }) => {
      if (typeof body.next !== 'string' || body.next.length < 8 || body.next.length > 200) fail(400, 'Use at least 8 characters.');
      if (!(await checkPassword(String(body.current ?? '').slice(0, 200), user.pass_hash))) fail(400, 'Your current password is wrong.');
      if (body.next === body.current) fail(400, 'Choose a password different from the current one.');
      await run('UPDATE users SET pass_hash = ?, must_change = 0 WHERE id = ?', await hashPassword(body.next), user.id);
      await run('DELETE FROM logins WHERE user_id = ? AND token_hash <> ?', user.id, hashToken(token));
      return publicUser({ ...user, must_change: 0 });
    }],

    // Own profile
    ['PUT', '/api/profile', ANY, async ({ user, body }) => {
      const batch = body.batch ? text(body.batch, 'Faculty and batch', 60) : null;
      const hand = body.hand ? oneOf(body.hand, ['right', 'left'], 'Playing hand') : null;
      const phone = body.phone === undefined ? user.phone : phoneNumber(body.phone);
      await run('UPDATE users SET batch = ?, hand = ?, phone = ? WHERE id = ?', batch, hand, phone, user.id);
      return publicUser({ ...user, batch, hand, phone });
    }],
    ['POST', '/api/photo', ANY, async ({ user, body }) => {
      const data = Buffer.from(typeof body.data === 'string' ? body.data : '', 'base64');
      if (data.length < 100 || data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) fail(400, 'That is not a usable photo. Choose a JPG or PNG.');
      const at = now();
      await run('INSERT INTO photos (user_id, data, at) VALUES (?,?,?) ON CONFLICT (user_id) DO UPDATE SET data = excluded.data, at = excluded.at', user.id, data, at);
      return publicUser({ ...user, photo_at: at });
    }],
    ['DELETE', '/api/photo', ANY, async ({ user }) => {
      await run('DELETE FROM photos WHERE user_id = ?', user.id);
      return publicUser({ ...user, photo_at: null });
    }],
    ['GET', '/api/photos/:id', ANY, async ({ user, id, res }) => {
      const p = await get(`SELECT p.data, u.squad, u.active = 1 AND (u.role = 'captain' OR u.post IS NOT NULL) AS leader FROM photos p JOIN users u ON u.id = p.user_id WHERE p.user_id = ?`, id);
      const allowed = p && (p.leader || id === user.id || user.role === 'admin' || (user.role === 'captain' && p.squad === user.squad));
      if (!allowed) fail(404, 'No photo.');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=604800' }); // the address changes with each new photo
      res.end(Buffer.from(p.data));
    }],
    ['DELETE', '/api/players/:id/photo', STAFF, async ({ user, id }) => {
      const p = await managedPlayer(user, id);
      await run('DELETE FROM photos WHERE user_id = ?', p.id);
      await audit(user.id, 'remove_photo', { user: p.id });
      return {};
    }],

    // Who runs the team, for everyone signed in. Index numbers stay out: for players they are all it takes to sign in.
    ['GET', '/api/team', ANY, () => all(`SELECT u.id, u.name, u.squad, u.role, u.post, u.batch, u.phone, p.at AS photo_at
      FROM users u LEFT JOIN photos p ON p.user_id = u.id
      WHERE u.active = 1 AND u.role <> 'admin' AND (u.role = 'captain' OR u.post IS NOT NULL) ORDER BY (u.role = 'captain' OR u.post = 'captain') DESC, lower(u.name)`)],

    // Players
    ['GET', '/api/home', ['player', 'captain'], async ({ user }) => ({
      now: now(),
      phoneSet: !!(await phones.find(user.id)),
      upcoming: await all(`SELECT s.id, s.opens_at, s.starts_at, s.late_at, s.ends_at, s.squad, s.cancelled, s.cancel_note, s.note,
          v.name AS venue, v.lat, v.lon, a.status, a.source, a.marked_at, ab.reason
        FROM sessions s JOIN venues v ON v.id = s.venue_id
        LEFT JOIN attendance a ON a.session_id = s.id AND a.user_id = ?
        LEFT JOIN absences ab ON ab.session_id = s.id AND ab.user_id = ?
        WHERE s.ends_at > ? AND s.squad IN (?, 'both') ORDER BY s.starts_at LIMIT 60`, user.id, user.id, now(), user.squad),
      history: await all(`SELECT s.id, s.starts_at, a.status, a.source, a.marked_at, a.note, ab.reason, c.at AS confirmed_at
        FROM attendance a JOIN sessions s ON s.id = a.session_id
        LEFT JOIN confirmations c ON c.session_id = s.id AND c.squad = ?
        LEFT JOIN absences ab ON ab.session_id = s.id AND ab.user_id = a.user_id
        WHERE a.user_id = ? AND s.closed = 1 AND s.cancelled = 0 ORDER BY s.starts_at DESC LIMIT 60`, user.squad, user.id),
    })],
    // The phone is proved again at every check-in. Players set theirs up at sign-in, and captains here.
    ['POST', '/api/passkey/options', ['player', 'captain'], async ({ user, req, device }) => {
      const site = siteOf(req);
      if (!site.right) fail(409, `Open ${site.origin} to check in.`);
      const key = await phones.find(user.id);
      if (!key && await phones.taken(user.id, device)) fail(403, 'This phone belongs to another player. Use your own phone.');
      return { set: !!key, options: key ? await phones.proofOptions(key, site) : await phones.setupOptions(user, site) };
    }],
    ['POST', '/api/passkey', ['player', 'captain'], async ({ user, req, body, device }) => {
      if (await phones.find(user.id)) fail(409, 'Your account already has a phone. If you have a new one, ask your captain to allow it.');
      if (!(await phones.setup(user, body.response, siteOf(req), device))) fail(400, 'Your phone could not be set up. Try again.');
      await audit(user.id, 'set_phone', { user: user.id });
      return {};
    }],
    ['DELETE', '/api/players/:id/passkey', STAFF, async ({ user, id }) => {
      const p = await managedPlayer(user, id);
      if (p.id === user.id) fail(403, 'Ask an admin to allow your new phone.');
      await run('DELETE FROM passkeys WHERE user_id = ?', p.id);
      if (p.role === 'player') await run('DELETE FROM logins WHERE user_id = ?', p.id); // signs the old phone out
      await audit(user.id, 'allow_new_phone', { user: p.id });
      return {};
    }],
    ['POST', '/api/sessions/:id/checkin', ['player', 'captain'], async ({ user, id, body, device, req }) => {
      const s = await findSession(id);
      if (s.squad !== 'both' && s.squad !== user.squad) fail(403, 'This practice is for the other team.');
      const { lat, lon, accuracy } = body;
      if (![lat, lon, accuracy].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || accuracy < 0) {
        fail(400, 'Your phone did not send a usable location. Try again.');
      }
      const existing = await get('SELECT * FROM attendance WHERE session_id = ? AND user_id = ?', s.id, user.id);
      if (existing && ['present', 'late'].includes(existing.status)) return { status: existing.status, markedAt: existing.marked_at };
      // The phone says how long it waited, never what time it is. The limit keeps a false answer worth very little.
      const waited = Number.isFinite(body.waited) ? Math.min(Math.max(body.waited, 0), MAX_WAIT) : 0;
      const at = Math.max(Math.round(now() - waited), Math.min(now(), s.opens_at));
      const verdict = judgeCheckIn({ session: s, venue: s, fix: { lat, lon, accuracy }, now: at });
      if (!verdict.ok) {
        const { code, distance } = verdict;
        if (code === 'too_far' || code === 'inaccurate') {
          await audit(user.id, `refused_${code}`, { session: s.id, user: user.id, detail: String(distance ?? Math.round(accuracy)) });
        }
        const far = distance >= 1000 ? `${(distance / 1000).toFixed(1)} km` : `${distance} m`;
        fail(code === 'inaccurate' ? 422 : 403, {
          cancelled: 'This practice was cancelled.',
          too_early: `Check-in opens at ${clock(s.opens_at)}.`,
          closed: `Practice ended at ${clock(s.ends_at)}, so check-in is closed.`,
          inaccurate: `Your phone's location is only accurate to ${Math.round(accuracy)} m, and ${MAX_ACCURACY_M} m or better is needed. Turn on precise location, step near a door or window, and try again.`,
          too_far: `You are about ${far} from ${s.venue}, and check-in works within ${s.radius} m. Your location was accurate to ${Math.round(accuracy)} m.`,
        }[code], { code, keep: true }); // keep: save the refusal for the captain to see
      }
      if (existing?.status === 'absent' && existing.source !== 'auto') fail(409, 'Your captain marked you absent. Speak to them to change it.');
      const key = await phones.find(user.id);
      if (!key) fail(403, 'Set up your phone first, then check in.', { code: 'phone' });
      if (!(await phones.prove(key, body.proof, siteOf(req)))) fail(403, 'Your phone could not confirm it is you. Tap Check in to try again.', { code: 'phone' });
      await run(`INSERT INTO attendance (session_id, user_id, status, source, marked_at, distance, accuracy, device)
        VALUES (?,?,?,'self',?,?,?,?)
        ON CONFLICT (session_id, user_id) DO UPDATE SET status = excluded.status, source = 'self', marked_at = excluded.marked_at,
          distance = excluded.distance, accuracy = excluded.accuracy, device = excluded.device, note = NULL, updated_by = NULL
        WHERE attendance.status = 'excused' OR attendance.source = 'auto'`, s.id, user.id, verdict.status, at, verdict.distance, Math.round(accuracy), device);
      await run('DELETE FROM absences WHERE session_id = ? AND user_id = ?', s.id, user.id); // they came after all
      await audit(user.id, 'check_in', { session: s.id, user: user.id, detail: verdict.status });
      return { status: verdict.status, markedAt: at };
    }],

    // A player says why they cannot come. This alone does not excuse them: the captain sees the reason and decides.
    ['POST', '/api/sessions/:id/absence', ['player', 'captain'], async ({ user, id, body }) => {
      const s = await findSession(id);
      if (s.squad !== 'both' && s.squad !== user.squad) fail(403, 'This practice is for the other team.');
      if (s.cancelled) fail(409, 'This practice was cancelled.');
      if (now() >= s.ends_at) fail(409, 'This practice is over. Speak to your captain.');
      const mark = await get('SELECT status FROM attendance WHERE session_id = ? AND user_id = ?', s.id, user.id);
      if (['present', 'late'].includes(mark?.status)) fail(409, 'You are already checked in to this practice.');
      await run(`INSERT INTO absences (session_id, user_id, reason, at) VALUES (?,?,?,?)
        ON CONFLICT (session_id, user_id) DO UPDATE SET reason = excluded.reason, at = excluded.at`, s.id, user.id, text(body.reason, 'A reason', 200), now());
      return {};
    }],
    ['DELETE', '/api/sessions/:id/absence', ['player', 'captain'], async ({ user, id }) => {
      const s = await findSession(id);
      if (now() >= s.ends_at) fail(409, 'This practice is over. Speak to your captain.');
      await run('DELETE FROM absences WHERE session_id = ? AND user_id = ?', s.id, user.id);
      return {};
    }],

    // Captains and admins: registers
    ['GET', '/api/manage/sessions', STAFF, async ({ user }) => {
      const rows = await all(`SELECT s.id, s.squad AS for_squad, s.starts_at, s.ends_at, s.cancelled, s.cancel_note, s.note, v.name AS venue,
          q.squad, c.at AS confirmed_at, cu.name AS confirmed_by,
          (SELECT COUNT(*) FROM absences ab JOIN users au ON au.id = ab.user_id AND au.squad = q.squad AND au.active = 1
            LEFT JOIN attendance aa ON aa.session_id = ab.session_id AND aa.user_id = ab.user_id
            WHERE ab.session_id = s.id AND (aa.status IS NULL OR aa.source = 'auto')) AS away,
          COUNT(*) FILTER (WHERE a.status = 'present') AS present, COUNT(*) FILTER (WHERE a.status = 'late') AS late,
          COUNT(*) FILTER (WHERE a.status = 'absent') AS absent, COUNT(*) FILTER (WHERE a.status = 'excused') AS excused
        FROM sessions s JOIN venues v ON v.id = s.venue_id
        JOIN (VALUES ('men'), ('women')) AS q(squad) ON s.squad IN (q.squad, 'both')
        LEFT JOIN confirmations c ON c.session_id = s.id AND c.squad = q.squad
        LEFT JOIN users cu ON cu.id = c.by_user
        LEFT JOIN (attendance a JOIN users u ON u.id = a.user_id) ON a.session_id = s.id AND u.squad = q.squad
        WHERE s.ends_at > ? GROUP BY s.id, v.name, q.squad, c.at, cu.name ORDER BY s.starts_at, q.squad`, now() - 30 * DAY);
      const items = rows.filter((s) => squadsOf(user).includes(s.squad)).map((s) => ({
        id: s.id, squad: s.squad, shared: s.for_squad === 'both', starts_at: s.starts_at, ends_at: s.ends_at, venue: s.venue,
        cancelled: s.cancelled, cancel_note: s.cancel_note, note: s.note,
        counts: { present: s.present, late: s.late, absent: s.absent, excused: s.excused }, away: s.away,
        confirmed: s.confirmed_at ? { at: s.confirmed_at, by: s.confirmed_by } : null,
      }));
      const waiting = (await all('SELECT squad FROM users WHERE pending = 1')).filter((p) => squadsOf(user).includes(p.squad)).length;
      return { now: now(), items, waiting };
    }],
    ['POST', '/api/sessions', STAFF, async ({ user, body }) => {
      const s = await practiceInput(user, body);
      if (!isDate(body.date)) fail(400, 'Choose a date.');
      if (timesFor(body.date, s).starts <= now()) fail(400, 'Choose a start time in the future.');
      await assertNoClash(body.date, s);
      const id = await insertSession(null, body.date, s);
      await audit(user.id, 'add_practice', { session: id });
      return { id };
    }],
    // Change one practice only. Later edits to the weekly times leave it alone.
    ['PUT', '/api/sessions/:id', STAFF, async ({ user, id, body }) => {
      const old = await managedSession(user, id);
      if (old.cancelled) fail(409, 'Restore this practice before changing it.');
      if (now() >= old.ends_at) fail(409, 'This practice is over, so its times can no longer change.');
      const s = await practiceInput(user, { ...body, squad: old.squad });
      const t = timesFor(old.date, s);
      if (now() >= old.starts_at && t.starts !== old.starts_at) fail(409, 'Practice has started, so the start time can no longer change.');
      if (now() < old.starts_at && t.starts <= now()) fail(400, 'Choose a start time in the future.');
      if (t.ends <= now()) fail(400, 'Choose an end time in the future.');
      await assertNoClash(old.date, s, { session: id });
      const note = body.note ? text(body.note, 'The message', 200) : null;
      await run(`UPDATE sessions SET opens_at = ?, starts_at = ?, late_at = ?, ends_at = ?, venue_id = ?, note = ?, custom = 1 WHERE id = ?`,
        t.opens, t.starts, t.late, t.ends, s.venue_id, note, id);
      await audit(user.id, 'edit_practice', { session: id, detail: `${body.start} to ${body.end}` });
      return {};
    }],
    ['GET', '/api/sessions/:id/roster', STAFF, async ({ user, id, query }) => {
      const s = await managedSession(user, id);
      const squad = managedSquad(user, s, query.get('squad') ?? undefined);
      const rows = await all(`SELECT u.id, u.name, u.index_no, a.status, a.source, a.marked_at, a.distance, a.accuracy, a.note, a.device, ab.reason, ph.at AS photo_at,
          a.source = 'self' AND pk.user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM attendance o WHERE o.user_id = u.id AND o.source = 'self'
            AND o.session_id <> a.session_id AND o.marked_at >= pk.created_at AND o.marked_at < a.marked_at) AS new_phone,
          (SELECT detail FROM audit WHERE session_id = $1 AND user_id = u.id AND action = 'refused_too_far' ORDER BY id DESC LIMIT 1) AS refused_m
        FROM users u LEFT JOIN attendance a ON a.session_id = $1 AND a.user_id = u.id LEFT JOIN photos ph ON ph.user_id = u.id
          LEFT JOIN absences ab ON ab.session_id = $1 AND ab.user_id = u.id LEFT JOIN passkeys pk ON pk.user_id = u.id
        WHERE u.role <> 'admin' AND u.squad = $2
          AND (a.user_id IS NOT NULL OR ($3 = 0 AND u.active = 1 AND u.created_at <= $4))
        ORDER BY lower(u.name)`, s.id, squad, s.closed, s.ends_at);
      // Same phone used by two people is the usual sign of checking in for a friend.
      const devices = await all(`SELECT a.user_id, a.device, u.name FROM attendance a JOIN users u ON u.id = a.user_id
        WHERE a.session_id = ? AND a.source = 'self' AND a.device IS NOT NULL`, s.id);
      return {
        now: now(), squad,
        session: { id: s.id, squad: s.squad, venue: s.venue, opens_at: s.opens_at, starts_at: s.starts_at, late_at: s.late_at,
          ends_at: s.ends_at, cancelled: s.cancelled, cancel_note: s.cancel_note, note: s.note, venue_id: s.venue_id, radius: s.radius },
        confirmed: await confirmation(s.id, squad) ?? null,
        locked: await lockReason(user, s, squad),
        players: rows.map(({ device, ...r }) => ({
          ...r, sharedWith: device && r.source === 'self' ? devices.filter((d) => d.device === device && d.user_id !== r.id).map((d) => d.name) : [],
        })),
      };
    }],
    ['PUT', '/api/sessions/:id/attendance/:other', STAFF, async ({ user, id, other, body }) => {
      const s = await managedSession(user, id);
      const player = await get("SELECT * FROM users WHERE id = ? AND role <> 'admin'", other) ?? fail(404, 'Player not found.');
      const squad = managedSquad(user, s, player.squad);
      await assertOpen(user, s, squad);
      const status = oneOf(body.status, ['present', 'late', 'absent', 'excused'], 'Status');
      if (now() < s.starts_at && status !== 'excused') fail(409, 'Before practice starts you can only mark a player excused.');
      const old = await get('SELECT * FROM attendance WHERE session_id = ? AND user_id = ?', s.id, player.id);
      if (!old && (s.closed || !player.active)) fail(409, `${player.name} was not on the list for this practice.`);
      if (old?.status === status) return {};
      const note = text(body.note, 'A reason', 200);
      await run(`INSERT INTO attendance (session_id, user_id, status, source, marked_at, note, updated_by) VALUES (?,?,?,'captain',?,?,?)
        ON CONFLICT (session_id, user_id) DO UPDATE SET status = excluded.status, source = 'captain', marked_at = excluded.marked_at,
          note = excluded.note, updated_by = excluded.updated_by`, s.id, player.id, status, now(), note, user.id);
      await audit(user.id, 'change_status', { session: s.id, user: player.id, detail: `${old?.status ?? 'none'} to ${status}: ${note}` });
      return {};
    }],
    ['POST', '/api/sessions/:id/confirm', STAFF, async ({ user, id, body }) => {
      const s = await managedSession(user, id);
      const squad = managedSquad(user, s, body.squad);
      if (now() < s.ends_at) fail(409, `You can confirm after practice ends at ${clock(s.ends_at)}.`);
      await assertOpen(user, s, squad);
      await run('INSERT INTO confirmations VALUES (?,?,?,?)', s.id, squad, user.id, now());
      await audit(user.id, 'confirm', { session: s.id, detail: squad });
      return {};
    }],
    ['POST', '/api/sessions/:id/reopen', ['admin'], async ({ user, id, body }) => {
      const s = await findSession(id);
      const squad = managedSquad(user, s, body.squad);
      await run('DELETE FROM confirmations WHERE session_id = ? AND squad = ?', s.id, squad);
      await audit(user.id, 'reopen', { session: s.id, detail: squad });
      return {};
    }],
    ['POST', '/api/sessions/:id/cancel', STAFF, async ({ user, id, body }) => {
      const s = await managedSession(user, id);
      for (const squad of s.squad === 'both' ? ['men', 'women'] : [s.squad]) await assertOpen(user, s, squad);
      const note = text(body.note, 'A reason', 200);
      await run('UPDATE sessions SET cancelled = 1, cancel_note = ? WHERE id = ?', note, s.id);
      await audit(user.id, 'cancel', { session: s.id, detail: note });
      return {};
    }],
    ['POST', '/api/sessions/:id/restore', STAFF, async ({ user, id }) => {
      const s = await managedSession(user, id);
      if (!s.cancelled) return {};
      if (user.role !== 'admin' && now() > s.ends_at + CONFIRM_WINDOW) fail(409, 'Ask an admin to restore a practice this old.');
      const clash = await get(`SELECT 1 FROM sessions WHERE cancelled = 0 AND id <> ? AND starts_at < ? AND ends_at > ?
        AND (squad = 'both' OR ? = 'both' OR squad = ?)`, s.id, s.ends_at, s.starts_at, s.squad, s.squad);
      if (clash) fail(409, 'Another practice now overlaps this one.');
      await run('UPDATE sessions SET cancelled = 0, cancel_note = NULL WHERE id = ?', s.id);
      await audit(user.id, 'restore', { session: s.id });
      return {};
    }],

    // Captains and admins: schedule and venues
    ['GET', '/api/schedule', STAFF, async () => ({
      weekly: await all(`SELECT s.*, v.name AS venue FROM schedules s JOIN venues v ON v.id = s.venue_id
        WHERE s.active = 1 ORDER BY (s.weekday + 6) % 7, s.start_min`),
      venues: await all('SELECT * FROM venues ORDER BY name'),
    })],
    ['POST', '/api/schedule', STAFF, async ({ user, body }) => {
      const s = await practiceInput(user, body);
      const weekday = int(body.weekday, 'Day', 0, 6);
      for (const d of upcomingDates(weekday)) if (timesFor(d, s).ends > now()) await assertNoClash(d, s);
      const { id } = await get(`INSERT INTO schedules (weekday, start_min, end_min, squad, venue_id, grace_min, open_before)
        VALUES (?,?,?,?,?,?,?) RETURNING id`, weekday, s.start_min, s.end_min, s.squad, s.venue_id, s.grace_min, s.open_before);
      await audit(user.id, 'add_weekly', { detail: String(id) });
      return { id };
    }],
    ['PUT', '/api/schedule/:id', STAFF, async ({ user, id, body }) => {
      const old = await get('SELECT * FROM schedules WHERE id = ? AND active = 1', id) ?? fail(404, 'That weekly practice was removed.');
      if (!coversSquad(user, old.squad)) fail(403, 'That practice belongs to the other team.');
      const s = await practiceInput(user, body);
      const weekday = int(body.weekday, 'Day', 0, 6);
      for (const d of upcomingDates(weekday)) if (timesFor(d, s).ends > now()) await assertNoClash(d, s, { schedule: id });
      await run(`UPDATE schedules SET weekday = ?, start_min = ?, end_min = ?, squad = ?, venue_id = ?, grace_min = ?, open_before = ? WHERE id = ?`,
        weekday, s.start_min, s.end_min, s.squad, s.venue_id, s.grace_min, s.open_before, id);
      // Move the practices already created. Ones edited on their own, under way or finished stay as they are.
      for (const x of await all('SELECT id, date FROM sessions WHERE schedule_id = ? AND opens_at > ? AND custom = 0', id, now())) {
        const t = timesFor(x.date, s);
        if (weekday !== old.weekday || t.ends <= now()) { await run('DELETE FROM sessions WHERE id = ?', x.id); continue; }
        await run('UPDATE sessions SET opens_at = ?, starts_at = ?, late_at = ?, ends_at = ?, squad = ?, venue_id = ? WHERE id = ?',
          t.opens, t.starts, t.late, t.ends, s.squad, s.venue_id, x.id);
        if (s.squad !== 'both') await run('DELETE FROM attendance WHERE session_id = ? AND user_id IN (SELECT id FROM users WHERE squad <> ?)', x.id, s.squad);
      }
      await audit(user.id, 'edit_weekly', { detail: String(id) });
      return {};
    }],
    ['DELETE', '/api/schedule/:id', STAFF, async ({ user, id }) => {
      const s = await get('SELECT * FROM schedules WHERE id = ? AND active = 1', id) ?? fail(404, 'That weekly practice was already removed.');
      if (!coversSquad(user, s.squad)) fail(403, 'That practice belongs to the other team.');
      await run('UPDATE schedules SET active = 0 WHERE id = ?', id);
      await run('DELETE FROM sessions WHERE schedule_id = ? AND opens_at > ?', id, now());
      await audit(user.id, 'remove_weekly', { detail: String(id) });
      return {};
    }],
    ['POST', '/api/venues', STAFF, async ({ user, body }) => {
      const { id } = await get('INSERT INTO venues (name, lat, lon, radius) VALUES (?,?,?,?) RETURNING id', ...venueInput(body));
      await audit(user.id, 'add_venue', { detail: String(id) });
      return { id };
    }],
    ['PUT', '/api/venues/:id', STAFF, async ({ user, id, body }) => {
      const v = venueInput(body);
      if (!(await run('UPDATE venues SET name = ?, lat = ?, lon = ?, radius = ? WHERE id = ?', ...v, id))) fail(404, 'Venue not found.');
      await audit(user.id, 'change_venue', { detail: `${id}: ${v.join(', ')}` });
      return {};
    }],

    // Captains and admins: players
    ['GET', '/api/players', STAFF, async ({ user }) => (await all(`SELECT users.id, index_no, name, squad, role, active, pending, batch, hand, post, phone, p.at AS photo_at,
        EXISTS (SELECT 1 FROM passkeys k WHERE k.user_id = users.id) AS phone_set
      FROM users LEFT JOIN photos p ON p.user_id = users.id
      WHERE role <> 'admin' ORDER BY active DESC, lower(name)`)).filter((p) => squadsOf(user).includes(p.squad))],
    ['POST', '/api/players', STAFF, async ({ user, body }) => {
      const squad = oneOf(body.squad, squadsOf(user), 'Team');
      if (!Array.isArray(body.players) || !body.players.length || body.players.length > 60) fail(400, 'Add between 1 and 60 players at a time.');
      const list = body.players.map((p) => ({ indexNo: text(p?.indexNo, 'Index number', 20), name: text(p?.name, 'Name') }));
        for (const p of list) {
          if (await get('SELECT 1 FROM users WHERE lower(index_no) = lower(?)', p.indexNo)) fail(409, `${p.indexNo} already has an account or is listed twice. No one was added.`);
          await run("INSERT INTO users (index_no, name, squad, role, pass_hash, must_change, created_at) VALUES (?,?,?,'player','',0,?)",
            p.indexNo, p.name, squad, now());
        }
        await audit(user.id, 'add_players', { detail: list.map((p) => p.indexNo).join(', ') });
      return { added: list.length };
    }],
    ['PUT', '/api/players/:id', STAFF, async ({ user, id, body }) => {
      const p = await managedPlayer(user, id);
      if (body.role !== undefined && body.role !== p.role && user.role !== 'admin') fail(403, 'Only an admin can choose captains.');
      if ((body.post !== undefined || body.phone !== undefined) && user.role !== 'admin') fail(403, 'Only an admin can change team positions.');
      if (body.active === false && p.id === user.id) fail(400, 'You cannot deactivate yourself.');
      const role = body.role === undefined ? p.role : oneOf(body.role, ['player', 'captain'], 'Role');
      const active = body.active === undefined ? p.active : body.active ? 1 : 0;
      const name = body.name === undefined ? p.name : text(body.name, 'Name');
      let post = body.post === undefined ? p.post : body.post ? oneOf(body.post, ['captain', 'vice_captain', 'manager'], 'Team position') : null;
      if (role === 'captain' && ['captain', 'vice_captain'].includes(post)) post = body.post ? fail(400, 'This player is already a captain.') : null;
      const phone = body.phone === undefined ? p.phone : phoneNumber(body.phone);
      const password = role === 'captain' && p.role === 'player' ? tempPassword() : null;
      const hash = password && (await hashPassword(password));
      await run('UPDATE users SET role = ?, active = ?, name = ?, post = ?, phone = ? WHERE id = ?', role, active, name, post, phone, p.id);
      if (password) await run('UPDATE users SET pass_hash = ?, must_change = 1 WHERE id = ?', hash, p.id);
      // A new captain must sign in again: their old sign-in never needed a password.
      if (!active || role !== p.role) await run('DELETE FROM logins WHERE user_id = ?', p.id);
      await audit(user.id, 'change_player', { user: p.id, detail: `role ${role}, active ${active}, post ${post}` });
      return password ? { name, indexNo: p.index_no, password } : {};
    }],
    ['POST', '/api/players/:id/approve', STAFF, async ({ user, id }) => {
      const p = await managedPlayer(user, id, 1);
      // Membership starts now, so practices before approval never count as absences.
      await run('UPDATE users SET pending = 0, active = 1, created_at = ? WHERE id = ?', now(), p.id);
      await audit(user.id, 'approve_player', { user: p.id });
      return {};
    }],
    ['POST', '/api/players/:id/decline', STAFF, async ({ user, id }) => {
      const p = await managedPlayer(user, id, 1);
      await run('DELETE FROM users WHERE id = ?', p.id);
      await audit(user.id, 'decline_player', { detail: `${p.index_no}, ${p.name}` });
      return {};
    }],
    ['POST', '/api/players/:id/reset', ['admin'], async ({ user, id }) => {
      const p = await managedPlayer(user, id);
      if (p.role !== 'captain') fail(400, 'Players do not have a password.');
      const password = tempPassword();
      await run('UPDATE users SET pass_hash = ?, must_change = 1 WHERE id = ?', await hashPassword(password), p.id);
      await run('DELETE FROM logins WHERE user_id = ?', p.id);
      await audit(user.id, 'reset_password', { user: p.id });
      return { name: p.name, indexNo: p.index_no, password };
    }],

    // Reports
    ['GET', '/api/report', STAFF, async ({ user, query }) => await reportRows(user, query)],
    ['GET', '/api/report.csv', STAFF, async ({ user, query, res }) => {
      const r = await reportRows(user, query);
      const cell = (v) => {
        let s = String(v ?? '');
        if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheets running it as a formula
        return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
      };
      const lines = [['Index number', 'Name', 'Present', 'Late', 'Absent', 'Excused', 'Attendance %'],
        ...r.players.map((p) => [p.index_no, p.name, p.present, p.late, p.absent, p.excused, p.percent])];
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="mora-tt-${r.squad}-${r.from}-to-${r.to}.csv"` });
      res.end(`\uFEFF${lines.map((l) => l.map(cell).join(',')).join('\r\n')}`);
    }],
  ].map(([method, path, who, handler]) => ({
    method, who, handler, pattern: new RegExp(`^${path.replace('.', '\\.').replace(/:(\w+)/g, '(?<$1>\\d{1,9})')}$`),
  }));

  // ---- HTTP ----

  const listFiles = () => new Set(readdirSync(PUBLIC, { recursive: true }).map((f) => f.replaceAll('\\', '/')));
  let files = new Set(); // read on first use. On Vercel, public/ is served separately and is not here

  const built = new Map(); // file name -> { data, tag, gz }, rebuilt when the file changes

  async function serveFile(path, req, res) {
    let name = path.slice(1) || 'index.html';
    if (extname(name) && !files.has(name)) files = listFiles(); // a file added since the server started
    if (!files.has(name) || !extname(name)) name = extname(name) ? null : 'index.html';
    if (!name) fail(404, 'Not found.');
    const data = await readFile(join(PUBLIC, name));
    let file = built.get(name);
    if (!file?.data.equals(data)) {
      file = { data, tag: `"${createHash('sha256').update(data).digest('base64url').slice(0, 20)}"`, gz: ['.woff2', '.png', '.jpg'].includes(extname(name)) ? null : gzipSync(data) };
      built.set(name, file);
    }
    const headers = { ETag: file.tag, Vary: 'Accept-Encoding',
      'Cache-Control': name.startsWith('fonts/') ? 'public, max-age=31536000, immutable' : 'no-cache' };
    if (req.headers['if-none-match'] === file.tag) return res.writeHead(304, headers).end();
    const zip = file.gz && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
    res.writeHead(200, { ...headers, 'Content-Type': TYPES[extname(name)] ?? 'application/octet-stream', ...(zip && { 'Content-Encoding': 'gzip' }) });
    res.end(zip ? file.gz : data);
  }

  async function readJson(req, limit) {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) fail(415, 'Send JSON.');
    if (req.readableEnded && req.body && typeof req.body === 'object') return req.body; // a host that has already read it
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 5_000_000) fail(413, 'That request is too large.');
      if (size <= limit) chunks.push(c); // past the limit, read on without keeping it, so the sender still gets the answer below
    }
    if (size > limit) fail(413, 'That request is too large.');
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { fail(400, 'That request was not valid JSON.'); }
    return body && typeof body === 'object' ? body : fail(400, 'That request was not valid JSON.');
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(self)');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') fail(405, 'Method not allowed.');
      return serveFile(url.pathname, req, res);
    }
    res.setHeader('Cache-Control', 'no-store');

    let match;
    const route = routes.find((r) => r.method === req.method && (match = r.pattern.exec(url.pathname))) ?? fail(404, 'Not found.');
    const cookies = Object.fromEntries((req.headers.cookie ?? '').split(';').map((c) => {
      const i = c.indexOf('=');
      return [c.slice(0, i).trim(), c.slice(i + 1).trim()];
    }));
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    const setCookie = (k, v, ttl) =>
      res.appendHeader('Set-Cookie', `${k}=${v}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(ttl / 1000)}${secure}`);
    const body = req.method === 'POST' || req.method === 'PUT' ? await readJson(req, url.pathname === '/api/photo' ? 300_000 : 50_000) : {};

    if (now() >= due) await tick();
    const ids = Object.fromEntries(Object.entries(match.groups ?? {}).map(([k, v]) => [k, Number(v)]));
    const answer = async () => {
      let user = null;
      if (route.who) {
        user = cookies.sid && await get(`SELECT u.*, p.at AS photo_at FROM logins l JOIN users u ON u.id = l.user_id LEFT JOIN photos p ON p.user_id = u.id
          WHERE l.token_hash = ? AND l.expires_at > ? AND u.active = 1
            AND (u.role <> 'player' OR EXISTS (SELECT 1 FROM passkeys k WHERE k.user_id = u.id))`, hashToken(cookies.sid), now());
        if (!user) fail(401, 'Sign in to continue.');
        if (user.role !== 'player' && user.must_change && !['/api/me', '/api/password', '/api/logout'].includes(url.pathname)) fail(403, 'Choose a new password first.');
        if (!route.who.includes(user.role)) fail(403, 'You do not have access to that.');
      }
      return route.handler({ ...ids, req, res, user, body, query: url.searchParams, setCookie, token: cookies.sid,
        device: cookies.dev?.slice(0, 64) || null });
    };
    let result;
    if (req.method === 'GET' || url.pathname === '/api/login') {
      result = await answer();
    } else {
      // Each change is one transaction. Check-ins may run side by side, but never during a captain's or admin's change.
      const lock = /\/checkin$|^\/api\/passkey/.test(url.pathname) ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock';
      let refused;
      result = await db.transaction(async () => {
        await run(`SELECT ${lock}(1)`);
        try { return await answer(); } catch (e) {
          if (!e.extra?.keep) throw e;
          refused = e;
        }
      });
      if (refused) throw refused;
      if (lock === 'pg_advisory_xact_lock') due = 0;
    }
    if (!res.headersSent) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      const known = e instanceof HttpError;
      if (!known) console.error(e);
      if (res.headersSent) return res.destroy();
      res.writeHead(known ? e.status : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: known ? e.message : 'Something went wrong on the server. Try again.', ...(e.extra?.code && { code: e.extra.code }) }));
    });
  });
  return server;
}
