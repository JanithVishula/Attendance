// Pure attendance rules: time windows, distance, and who may edit what.

// Sri Lanka is UTC+5:30 all year, so a fixed offset is safe.
const OFFSET = 330 * 60_000;
const DAY = 86_400_000;

export const MAX_ACCURACY_M = 100; // reject GPS fixes vaguer than this
export const MAX_WAIT = 30_000; // finding a location takes time, so a check-in counts from the tap, up to this long ago
export const CONFIRM_WINDOW = DAY; // captains can edit and confirm for this long after practice

export const localDate = (ms) => new Date(ms + OFFSET).toISOString().slice(0, 10);
export const atLocal = (date, minutes) => Date.parse(`${date}T00:00:00Z`) + minutes * 60_000 - OFFSET;
export const weekdayOf = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();
export const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

export function isDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}

/** "16:30" -> 990, or null when it is not a time. */
export function parseTime(s) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s ?? '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function distanceMetres(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Decide a player's own check-in. Returns { ok, status } or { ok: false, code }. */
export function judgeCheckIn({ session, venue, fix, now }) {
  if (session.cancelled) return { ok: false, code: 'cancelled' };
  if (now < session.opens_at) return { ok: false, code: 'too_early' };
  if (now >= session.ends_at) return { ok: false, code: 'closed' };
  if (fix.accuracy > MAX_ACCURACY_M) return { ok: false, code: 'inaccurate' };
  const distance = Math.round(distanceMetres(fix, venue));
  if (distance > venue.radius) return { ok: false, code: 'too_far', distance };
  return { ok: true, status: now <= session.late_at ? 'present' : 'late', distance };
}
