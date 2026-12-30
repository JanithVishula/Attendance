// The club's own hall and timetable, added when a new database gets its first admin.
// Everything here can be changed later in the app under Schedule.

export const VENUE = {
  name: 'New Gymnasium, University of Moratuwa',
  // "UOM Gym" on OpenStreetMap. Confirm it on site: Schedule, Edit venue, "Move to where I am now".
  lat: 6.797618, lon: 79.900583, radius: 100,
};
export const LATE_AFTER = 150; // minutes: a check-in more than 2.5 hours after the start is late
const at = (h, m = 0) => h * 60 + m;
export const WEEKLY = [
  { weekday: 1, start: at(16, 30), end: at(22) },
  { weekday: 3, start: at(16, 30), end: at(22) },
  { weekday: 5, start: at(18), end: at(22) },
  { weekday: 6, start: at(9), end: at(12) },
];

/** Add the hall and weekly practices, unless the database already has a venue. */
export async function seedClub(db) {
  if (await db.get('SELECT 1 AS found FROM venues LIMIT 1')) return false;
  const { id } = await db.get('INSERT INTO venues (name, lat, lon, radius) VALUES (?,?,?,?) RETURNING id', VENUE.name, VENUE.lat, VENUE.lon, VENUE.radius);
  for (const w of WEEKLY) {
    await db.run("INSERT INTO schedules (weekday, start_min, end_min, squad, venue_id, grace_min, open_before) VALUES (?,?,?,'both',?,?,0)", w.weekday, w.start, w.end, id, LATE_AFTER);
  }
  return true;
}
