import test from 'node:test';
import assert from 'node:assert/strict';
import { atLocal, localDate, weekdayOf, parseTime, isDate, distanceMetres, judgeCheckIn } from '../server/rules.js';

test('times are Sri Lanka time', () => {
  assert.equal(new Date(atLocal('2027-01-04', 16 * 60)).toISOString(), '2027-01-04T10:30:00.000Z');
  assert.equal(localDate(Date.parse('2027-01-03T18:30:00Z')), '2027-01-04');
  assert.equal(weekdayOf('2027-01-04'), 1);
});
test('parsing rejects bad input', () => {
  assert.equal(parseTime('16:30'), 990);
  for (const t of ['24:00', '9:00', '', undefined]) assert.equal(parseTime(t), null);
  assert.ok(isDate('2028-02-29'));
  for (const d of ['2027-02-29', '2027-13-01', 'x', null]) assert.ok(!isDate(d));
});
test('distance', () => {
  const d = distanceMetres({ lat: 6.8, lon: 79.9 }, { lat: 6.801, lon: 79.9 });
  assert.ok(Math.abs(d - 111.2) < 0.5, String(d));
});
test('check-in window edges', () => {
  const session = { cancelled: 0, opens_at: 100, late_at: 200, ends_at: 300 };
  const venue = { lat: 6.8, lon: 79.9, radius: 100 };
  const at = (now, fix = {}) => judgeCheckIn({ session, venue, now, fix: { lat: 6.8, lon: 79.9, accuracy: 20, ...fix } });
  assert.equal(at(99).code, 'too_early');
  assert.equal(at(100).status, 'present');
  assert.equal(at(200).status, 'present');
  assert.equal(at(201).status, 'late');
  assert.equal(at(299).status, 'late');
  assert.equal(at(300).code, 'closed');
  assert.equal(at(150, { lat: 6.801 }).code, 'too_far');
  assert.equal(at(150, { accuracy: 151 }).code, 'inaccurate');
});
