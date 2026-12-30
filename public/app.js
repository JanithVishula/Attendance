// ---- Helpers ----

const $app = document.getElementById('app');
const $toast = document.getElementById('toast');

/** Build an element. Text always becomes a text node, so names can never inject HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat(3).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

async function api(method, path, body) {
  let res;
  const sent = Date.now();
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('No connection. Check your internet and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && me) { me = null; render(); }
    throw Object.assign(new Error(data.error ?? 'Something went wrong. Try again.'), { code: data.code });
  }
  if (method !== 'GET') cache.clear();
  if (data.now) clockOffset = data.now - (sent + Date.now()) / 2; // the server read its clock about halfway through
  return data;
}

// Pages show the last known data at once, then refresh quietly behind it.
const cache = new Map();
let clockOffset = 0;
const serverNow = () => Date.now() + clockOffset; // the server's clock decides, so show that one
async function load(path) {
  if (!cache.has(path)) cache.set(path, await api('GET', path));
  return cache.get(path);
}

const fmt = (options) => {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Colombo', ...options });
  return (ms) => f.format(ms);
};
const clockTime = fmt({ hour: 'numeric', minute: '2-digit', hour12: true });
const time = (ms) => clockTime(ms).replace(/\s/, '\u00a0'); // keep "4:05 pm" on one line
const day = fmt({ weekday: 'long', day: 'numeric', month: 'long' });
const shortDay = fmt({ weekday: 'short', day: 'numeric', month: 'short' });
/** "2 hr 5 min", "12 min", or "40 sec" in the last minute. */
const duration = (ms) => {
  if (ms < 60_000) return `${Math.max(0, Math.ceil(ms / 1000))} sec`;
  const m = Math.floor(ms / 60_000);
  return [m >= 60 && `${Math.floor(m / 60)} hr`, m % 60 && `${m % 60} min`].filter(Boolean).join(' ');
};
const sinceStart = (at, start) => (Math.abs(at - start) < 60_000 ? 'as practice started' : `${duration(Math.abs(at - start))} ${at < start ? 'before' : 'after'} the start`);
const isoDay = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(ms);
const minutes = (m) => time(Date.UTC(2026, 0, 1, 0, m) - 330 * 60_000);
const SQUAD = { men: "Men's team", women: "Women's team", both: 'Both teams' };
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const hhmmOf = fmt({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const POST = { captain: 'Captain', vice_captain: 'Vice-captain', manager: 'Team manager' };
const postsOf = (p) => [p.role === 'captain' && 'Captain', POST[p.post]].filter(Boolean).join(', ');
const HAND = { right: 'Right-handed', left: 'Left-handed' };
const STATUS = { present: 'Present', late: 'Late', absent: 'Absent', excused: 'Excused' };
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

let toastTimer;
function toast(message) {
  $toast.textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $toast.textContent = ''; }, 3500);
}

/**
 * Read the phone's position. Takes several readings and averages the best ones, because the first is often rough.
 * Stops at once when accurate to `good` metres, after `settle` ms when within `usable` metres, and always at `limit` ms.
 */
function locate({ good = 15, usable = 50, settle = 7000, limit = 20_000, onReading } = {}) {
  return new Promise((resolve, reject) => {
    if (!window.isSecureContext || !navigator.geolocation) {
      reject(new Error('Location only works when this site is opened over https.'));
      return;
    }
    const readings = [];
    const accuracy = () => Math.min(...readings.map((r) => r.accuracy));
    const finish = (err) => {
      navigator.geolocation.clearWatch(watch);
      clearTimeout(timer);
      clearTimeout(early);
      if (!readings.length) return reject(err ?? new Error('Your phone could not find its location. Turn on location, step near a door or window, and try again.'));
      const near = readings.filter((r) => r.accuracy <= accuracy() * 1.5);
      const weigh = (key) => near.reduce((n, r) => n + r[key] / r.accuracy ** 2, 0) / near.reduce((n, r) => n + 1 / r.accuracy ** 2, 0);
      resolve({ lat: weigh('lat'), lon: weigh('lon'), accuracy: accuracy() });
    };
    let settled = false;
    const timer = setTimeout(() => finish(), limit);
    const early = setTimeout(() => { settled = true; if (accuracy() <= usable) finish(); }, settle);
    const watch = navigator.geolocation.watchPosition(({ coords }) => {
      readings.push({ lat: coords.latitude, lon: coords.longitude, accuracy: Math.max(1, coords.accuracy) });
      onReading?.(Math.round(accuracy()));
      if (accuracy() <= good || (settled && accuracy() <= usable)) finish();
    }, (e) => {
      if (e.code === 1) finish(new Error('Location is blocked. Allow location for this site in your browser settings, then try again.'));
    }, { enableHighAccuracy: true, maximumAge: 0, timeout: limit });
  });
}

// ---- The player's own phone (fingerprint, face or screen lock) ----

const toBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const toText = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const canUnlock = async () => !!window.PublicKeyCredential && PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false);

/** Ask the phone to set itself up, or to prove it is the one already set up. Returns the answer for the server. */
async function askPhone(setup, request = () => api('POST', '/passkey/options', {})) {
  const { set, options } = await request();
  if (set === setup) throw new Error(set ? 'Your account already has a phone. If you have a new one, ask your captain to allow it.' : 'Set up your phone first, then check in.');
  const ids = (list) => (list ?? []).map((c) => ({ ...c, id: toBytes(c.id) }));
  const publicKey = { ...options, challenge: toBytes(options.challenge) };
  if (setup) Object.assign(publicKey, { user: { ...options.user, id: toBytes(options.user.id) }, excludeCredentials: ids(options.excludeCredentials) });
  else publicKey.allowCredentials = ids(options.allowCredentials);
  let c;
  try { c = await (setup ? navigator.credentials.create({ publicKey }) : navigator.credentials.get({ publicKey })); } catch (e) {
    throw new Error(e.name === 'InvalidStateError' ? 'This phone belongs to another player. Use your own phone, or ask your captain to mark you present.'
      : setup ? 'Your phone was not set up. Try again, and use your fingerprint, face or screen lock when asked.'
        : 'Your phone could not confirm it is you. Use the phone you set up. If you have a new phone, ask your captain to allow it.');
  }
  const r = c.response;
  return { id: c.id, rawId: toText(c.rawId), type: c.type, clientExtensionResults: {}, response: { clientDataJSON: toText(r.clientDataJSON),
    ...(setup ? { attestationObject: toText(r.attestationObject) } : { authenticatorData: toText(r.authenticatorData), signature: toText(r.signature) }) } };
}

const noUnlock = 'Open this site in Chrome or Safari on your own phone, and make sure the phone has a screen lock. If it still does not work, your captain can mark you present.';

/** Shown to a captain in place of Check in until they have set up their phone. Players do this when they sign in. */
async function phoneSetup() {
  if (!(await canUnlock())) return h('div', { class: 'notice stack' }, h('b', {}, 'This browser cannot be used to check in'), h('p', {}, noUnlock));
  const error = h('p', { class: 'error', role: 'alert' });
  const button = h('button', { class: 'main', onclick: async () => {
    button.disabled = true;
    error.textContent = '';
    try { await api('POST', '/passkey', { response: await askPhone(true) }); toast('Your phone is ready'); await render(); } catch (e) { error.textContent = e.message; }
    button.disabled = false;
  } }, 'Set up this phone');
  return h('div', { class: 'notice stack' }, h('b', {}, 'Set up your phone to check in'),
    h('p', {}, 'Do this once, on your own phone. You will then check in with your fingerprint, face or screen lock. These stay on your phone and are never sent to us.'), error, button);
}

/** What to tell a player about location before they tap Check in. */
async function locationHint() {
  const state = await navigator.permissions?.query({ name: 'geolocation' }).then((p) => p.state, () => null);
  if (state === 'denied') return 'Location is blocked for this site. Allow it in your browser settings, then reload this page.';
  return `Your phone asks for your fingerprint, face or screen lock${state === 'prompt' ? ', then to share its location. Tap Allow' : ''}. Uses your location once. Only your distance from the venue is saved.`;
}
const directions = (s) => h('a', { href: `https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lon}`, target: '_blank', rel: 'noopener noreferrer' }, 'Directions in Google Maps');

/** A form that disables its button while working and shows errors in place. */
function form(props, fields, buttonText, submit) {
  const error = h('p', { class: 'error', role: 'alert' });
  const button = h('button', { class: 'main' }, buttonText);
  return h('form', { ...props, onsubmit: async (e) => {
    e.preventDefault();
    button.disabled = true;
    error.textContent = '';
    try { await submit(Object.fromEntries(new FormData(e.target)), e.target); } catch (err) { error.textContent = err.message; }
    button.disabled = false;
  } }, fields, error, button);
}

function dialog(title, ...content) {
  const d = h('dialog', { 'aria-label': title, onclose: () => d.remove() }, h('div', { class: 'stack' },
    h('h2', {}, title), content, h('button', { type: 'button', class: 'plain', onclick: () => d.close() }, 'Close')));
  document.body.append(d);
  d.showModal();
  return d;
}

const field = (label, input, hint) => h('label', {}, label, hint && h('span', { class: 'soft small' }, hint), input);
const select = (name, options, value) => h('select', { name },
  options.map(([v, label]) => h('option', { value: v, selected: String(v) === String(value) }, label)));
const statusText = (s) => h('span', { class: `status ${s}` }, STATUS[s]);
const countText = (c) => ['present', 'late', 'absent', 'excused'].filter((k) => c[k]).map((k) => `${c[k]} ${k}`).join(', ');
const mySquads = () => (me.role === 'admin' ? ['men', 'women'] : [me.squad]);

/** Weekday, day and month stacked, so lists can be scanned by date. */
const dateBlock = (ms) => h('div', { class: 'date' }, h('span', {}, fmt({ weekday: 'short' })(ms)), ' ', h('b', {}, fmt({ day: 'numeric' })(ms)), ' ', h('span', {}, fmt({ month: 'short' })(ms)));

const ICONS = {
  home: 'M3 11 12 4l9 7v8a1.5 1.5 0 0 1-1.500 1.500H15v-6H9v6H4.500A1.500 1.500 0 0 1 3 19z',
  calendar: 'M4 6h16v14H4zM4 10.500h16M8 3.500V7M16 3.500V7',
  record: 'M8 6h12M8 12h12M8 18h12M3.500 6l.8.8L5.800 5M3.500 12l.8.8 1.500-1.800M3.500 18l.8.8 1.500-1.800',
  practices: 'M6 4h12v17H6zM9 2.500h6v3H9zM9 13l2.200 2.200L15.200 11',
  players: 'M9 11.500a3.500 3.500 0 1 0 0-7 3.500 3.500 0 0 0 0 7M2.500 20c0-3.500 2.900-5.500 6.500-5.500s6.500 2 6.500 5.500M16 5a3.300 3.300 0 0 1 0 6.200M18 14.800c2.200.7 3.500 2.500 3.500 5.200',
  schedule: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18M12 7v5l3.500 2',
  reports: 'M4 20.500h16M6.500 17v-5M12 17V5M17.500 17V9',
  profile: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8M4.500 20.500c.3-4 3.500-6 7.500-6s7.200 2 7.500 6',
  team: 'M12 3l2.700 5.600 6.100.8-4.500 4.200 1.100 6.100L12 16.800l-5.400 2.900 1.100-6.100L3.200 9.400l6.100-.8z',
  more: 'M5 5h5v5H5zM14 5h5v5h-5zM5 14h5v5H5zM14 14h5v5h-5z',
  check: 'M5 12.500 10 17.500 19.500 7',
  back: 'M14.500 5 7.500 12l7 7',
  next: 'M9.500 5l7 7-7 7',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

/** A page with the jersey header across the top. */
const page = (title, sub, ...children) => [
  h('header', { class: 'band jersey' }, h('div', { class: 'wrap' }, h('h1', {}, title), sub && h('p', {}, sub))),
  h('div', { class: 'wrap page' }, children),
];

const avatar = (p, big) => (p.photo_at
  ? h('img', { class: `avatar${big ? ' big' : ''}`, src: `/api/photos/${p.id}?v=${p.photo_at}`, alt: `Photo of ${p.name}`, loading: 'lazy' })
  : h('span', { class: `avatar${big ? ' big' : ''}`, 'aria-hidden': 'true' }, p.name.split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join('').toUpperCase()));

/** Shrink a chosen picture to a small square JPEG. Redrawing it also drops hidden data such as where it was taken. */
async function squarePhoto(file) {
  let image;
  try { image = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { throw new Error('That picture could not be opened. Choose a JPG or PNG.'); }
  const size = Math.min(image.width, image.height);
  const canvas = h('canvas', { width: 480, height: 480 });
  const pen = canvas.getContext('2d');
  pen.fillStyle = '#fff';
  pen.fillRect(0, 0, 480, 480);
  pen.drawImage(image, (image.width - size) / 2, (image.height - size) / 2, size, size, 0, 0, 480, 480);
  return canvas.toDataURL('image/jpeg', 0.82).split(',')[1];
}

/** Time, venue and check-in fields, shared by every practice form. */
const practiceFields = (venues, v = {}) => [
  h('div', { class: 'fields' },
    field('Starts', h('input', { name: 'start', type: 'time', value: v.start ?? '16:30', required: true, readonly: v.started })),
    field('Ends', h('input', { name: 'end', type: 'time', value: v.end ?? '22:00', required: true }))),
  field('Venue', select('venueId', venues.map((x) => [x.id, x.name]), v.venueId)),
  h('div', { class: 'fields' },
    field('Late after (minutes)', h('input', { name: 'grace', type: 'number', min: 0, max: 600, value: v.grace ?? 150, required: true })),
    field('Open check-in early (minutes)', h('input', { name: 'openBefore', type: 'number', min: 0, max: 60, value: v.openBefore ?? 0, required: true }))),
];
const practiceBody = (v) => ({ ...v, venueId: Number(v.venueId), grace: Number(v.grace), openBefore: Number(v.openBefore), weekday: Number(v.weekday) });

// ---- App shell ----

let me = null;
let renderId = 0;
let shown = ''; // markup of the open page, to skip refreshes that change nothing

// Last column: who sees the tab in the phone's bottom bar. Everything else sits under More there.
const TABS = {
  home: ['Home', checkInPage, ['player', 'captain'], ['player', 'captain']],
  calendar: ['Calendar', calendarPage, ['player', 'captain'], ['player', 'captain']],
  practices: ['Practices', practicesPage, ['captain', 'admin'], ['captain', 'admin']],
  players: ['Players', playersPage, ['captain', 'admin'], ['captain', 'admin']],
  schedule: ['Schedule', schedulePage, ['captain', 'admin'], ['admin']],
  reports: ['Reports', reportsPage, ['captain', 'admin'], ['admin']],
  team: ['Team', teamPage, ['player', 'captain', 'admin'], ['player']],
  record: ['My record', recordPage, ['player', 'captain'], ['player']],
  profile: ['Profile', profilePage, ['player', 'captain', 'admin'], ['player', 'admin']],
  more: ['More', morePage, ['captain'], ['captain']],
};
const myTabs = () => Object.entries(TABS).filter(([, t]) => t[2].includes(me.role));
const route = () => {
  const [name, ...args] = location.hash.slice(1).split('/');
  return { tab: myTabs().find(([k]) => k === name) ?? myTabs()[0], args };
};
const buildPage = async () => {
  const { tab, args } = route();
  return h('main', {}, await tab[1][1](...args));
};
const tick = () => document.querySelector('.checkin')?.tick?.();

function mount(main) {
  shown = main.innerHTML;
  const old = $app.querySelector('.shell > main');
  if (old) old.replaceWith(main);
  else $app.replaceChildren(h('div', { class: 'shell' }, navBar(), main));
  document.title = `${route().tab[1][0]} | Mora TT`;
  tick();
}

function navBar() {
  const { tab } = route();
  const inBar = (t) => t[3].includes(me.role);
  return h('nav', { 'aria-label': 'Main' }, h('div', { class: 'brand' }, h('img', { src: '/logo/mora-tt.png', alt: 'Mora Table Tennis', width: 136, height: 74 })),
    myTabs().map(([k, t]) => h('a', {
      href: `#${k}`, 'aria-current': k === tab[0] ? 'page' : null,
      class: [k === 'more' && 'phone-only', !inBar(t) && 'desk-only', k === 'more' && !inBar(tab[1]) && 'within'].filter(Boolean).join(' ') || null,
    }, icon(k), h('span', {}, t[0]))));
}

async function render() {
  const id = ++renderId;
  if (!me) return $app.replaceChildren(await homePage());
  if (me.mustChange) return $app.replaceChildren(passwordPage());
  $app.querySelector('.shell > nav')?.replaceWith(navBar());
  const stale = cache.size > 0;
  const slow = setTimeout(() => $app.querySelector('.shell > main')?.replaceChildren(h('p', { class: 'wrap loading' }, 'Loading')), 400);
  let main;
  try {
    main = await buildPage();
  } catch (e) {
    main = h('main', {}, page(route().tab[1][0], null, h('p', { class: 'error' }, e.message), h('div', {}, h('button', { onclick: render }, 'Try again'))));
  }
  clearTimeout(slow);
  if (id !== renderId || !me) return;
  mount(main);
  if (stale) refreshPage();
}

/** Fetch the open page's data again and redraw only if something changed and nobody is in the middle of something. */
async function refreshPage() {
  const id = renderId;
  const occupied = () => document.querySelector('dialog, [data-busy]') || $app.querySelector('main')?.dataset.touched;
  if (!me || me.mustChange || occupied()) return;
  const old = new Map(cache);
  cache.clear();
  try {
    const main = await buildPage();
    if (id === renderId && me && !occupied() && main.innerHTML !== shown) mount(main);
  } catch {
    for (const [k, v] of old) if (!cache.has(k)) cache.set(k, v); // offline: keep showing what we have
    return;
  }
  for (const [k, v] of old) if (!cache.has(k)) cache.set(k, v);
}
$app.addEventListener('input', (e) => { const m = e.target.closest('main'); if (m) m.dataset.touched = '1'; });
window.addEventListener('hashchange', () => { render().then(() => scrollTo(0, 0)); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshPage(); });
setInterval(tick, 1000);
setInterval(() => { if (!document.hidden) refreshPage(); }, 30_000);

// ---- Home page for visitors ----

async function homePage() {
  const info = await load('/public').catch(() => null);
  const next = info?.next;
  const password = field('Password', h('input', { name: 'password', type: 'password', autocomplete: 'current-password' }), 'For captains and admins');
  password.hidden = true;
  const signIn = form({ class: 'stack' }, [
    field('Index number', h('input', { name: 'indexNo', autocomplete: 'username', autocapitalize: 'characters', maxlength: 40, required: true })),
    password,
  ], 'Sign in', async (v) => {
    try {
      const answer = await api('POST', '/login', v);
      if (answer.passkey) {
        if (!(await canUnlock())) throw new Error(`This browser cannot be used to sign in. ${noUnlock}`);
        if (!answer.passkey.set) return showPhoneSetup(v.indexNo);
        me = await api('POST', '/login', { ...v, passkey: await askPhone(false, () => answer.passkey) });
      } else me = answer;
    } catch (e) {
      if (e.code !== 'password') throw e;
      const first = password.hidden;
      password.hidden = false;
      password.querySelector('input').focus();
      if (first) return;
      throw e;
    }
    $app.replaceChildren(); // drop the home page completely, wrapper included
    await render();
  });
  const panel = h('section', { class: 'panel' });
  document.title = 'Mora TT Attendance';
  const showPhoneSetup = (indexNo) => {
    panel.replaceChildren(h('h2', {}, 'Set up this phone'), form({ class: 'stack' }, [
      h('p', {}, h('b', {}, indexNo), ' will be locked to this phone.'),
      h('p', { class: 'soft' }, 'After this, only you can sign in on this phone, and you can sign in only here. Use your fingerprint, face or screen lock when asked. It never leaves your phone.'),
    ], 'This is my phone', async () => {
      me = await api('POST', '/login', { indexNo, passkey: await askPhone(true, async () => (await api('POST', '/login', { indexNo })).passkey) });
      $app.replaceChildren();
      await render();
    }), h('p', {}, 'Not your phone? ', h('button', { class: 'plain', onclick: showSignIn }, 'Go back')));
  };
  const showSignIn = () => panel.replaceChildren(h('h2', {}, 'Sign in'), signIn,
    h('p', {}, 'New player? ', h('button', { class: 'plain', onclick: showSignUp }, 'Create an account')));
  const showSignUp = () => {
    panel.replaceChildren(h('h2', {}, 'Create an account'), form({ class: 'stack' }, [
      field('Index number', h('input', { name: 'indexNo', autocapitalize: 'characters', maxlength: 20, required: true })),
      field('Full name', h('input', { name: 'name', autocomplete: 'name', maxlength: 80, required: true })),
      field('Team', h('select', { name: 'squad', required: true }, h('option', { value: '' }, 'Choose your team'),
        ['men', 'women'].map((k) => h('option', { value: k }, SQUAD[k])))),
    ], 'Create account', async (v) => {
      await api('POST', '/signup', v);
      panel.replaceChildren(h('h2', {}, 'Account created'),
        h('p', { role: 'status' }, `Ask the admin or your captain to approve ${v.indexNo}. After that, sign in with your index number.`),
        h('div', {}, h('button', { onclick: showSignIn }, 'Back to sign in')));
    }), h('p', {}, 'Already have an account? ', h('button', { class: 'plain', onclick: showSignIn }, 'Sign in')));
    panel.querySelector('input').focus();
  };
  showSignIn();

  const on = next && next.starts_at <= serverNow();
  return h('main', { class: 'welcome jersey' }, h('div', { class: 'welcome-in' },
    h('div', { class: 'intro' },
      h('img', { class: 'logo', src: '/logo/mora-tt.png', alt: 'Mora Table Tennis', width: 200, height: 109 }),
      h('h1', {}, 'Practice attendance'),
      h('p', {}, 'For the University of Moratuwa men’s and women’s table tennis teams')),
    panel,
    h('div', { class: 'intro' },
      next && h('div', { class: 'next' }, h('span', {}, on ? 'On now' : 'Next practice'),
        h('b', {}, on ? `Until ${time(next.ends_at)}` : `${shortDay(next.starts_at)}, ${time(next.starts_at)}`),
        h('span', {}, `${SQUAD[next.squad]}, ${next.venue}`)),
      info?.weekly.length > 0 && h('details', { class: 'times' }, h('summary', {}, 'Weekly practice times'), h('ul', {}, info.weekly.map((k) =>
        h('li', {}, h('b', {}, DAYS[k.weekday]), h('span', {}, `${minutes(k.start_min)} to ${minutes(k.end_min)}`), h('span', {}, SQUAD[k.squad]))))),
      !info && h('p', {}, 'Could not load practice times. Check your internet and refresh.'))));
}

function passwordFields() {
  return [
    field(me.mustChange ? 'Temporary password' : 'Current password', h('input', { name: 'current', type: 'password', autocomplete: 'current-password', required: true })),
    field('New password', h('input', { name: 'next', type: 'password', autocomplete: 'new-password', minlength: 8, required: true }), 'At least 8 characters'),
  ];
}
function passwordPage() {
  return h('main', {}, page('Choose your password', 'Captains and admins use a password because they can change attendance.',
    h('div', { class: 'card' }, form({ class: 'stack' }, passwordFields(), 'Save password', async (v) => { me = await api('POST', '/password', v); $app.replaceChildren(); await render(); }))));
}

// ---- Profile and More ----

const roleText = () => (me.role === 'admin' ? 'Admin' : `${postsOf(me) || 'Player'}, ${SQUAD[me.squad].toLowerCase()}`);
async function signOut() {
  try { await api('POST', '/logout', {}); } catch (e) { toast(e.message); return; }
  me = null; cache.clear(); history.replaceState(null, '', '/'); render();
}
function profilePage() {
  const error = h('p', { class: 'error', role: 'alert' });
  const file = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', class: 'file', 'aria-label': 'Choose a profile photo', onchange: async (e) => {
    e.stopPropagation();
    if (!file.files[0]) return;
    error.textContent = '';
    try { me = await api('POST', '/photo', { data: await squarePhoto(file.files[0]) }); toast('Photo saved'); await render(); } catch (err) { error.textContent = err.message; }
    file.value = '';
  } });
  const removePhoto = async () => { try { me = await api('DELETE', '/photo'); toast('Photo removed'); await render(); } catch (e) { error.textContent = e.message; } };
  return page('Profile', null, h('div', { class: 'split' }, h('div', { class: 'col' },
    h('section', { class: 'card me' }, avatar(me, true), h('div', { class: 'stack' }, h('h2', {}, me.name),
      h('div', { class: 'row' }, h('label', { class: 'button' }, me.photo_at ? 'Change photo' : 'Add a photo', file), me.photo_at && h('button', { onclick: removePhoto }, 'Remove')),
      h('p', { class: 'soft small' }, me.role === 'admin' ? 'Only you and other admins can see it.' : postsOf(me) ? 'Shown to everyone on the Team page.' : 'Only you, your captain and admins can see it. It helps them recognise you.'), error)),
    h('dl', { class: 'card facts' }, [['Index number', me.indexNo], ['Role', roleText()]].map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, v))))),
    h('div', { class: 'col' },
    me.role !== 'admin' && h('section', { class: 'card' }, form({ class: 'stack' }, [
      field('Faculty and batch', h('input', { name: 'batch', value: me.batch ?? '', maxlength: 60, placeholder: 'Engineering, batch 21' })),
      field('Playing hand', select('hand', [['', 'Not set'], ['right', 'Right'], ['left', 'Left']], me.hand ?? '')),
      postsOf(me) && field('Phone number (optional)', h('input', { name: 'phone', type: 'tel', autocomplete: 'tel', maxlength: 20, value: me.phone ?? '', placeholder: '071 234 5678' }), 'Shown to everyone signed in, on the Team page'),
    ], 'Save details', async (v) => { me = await api('PUT', '/profile', v); toast('Details saved'); await render(); })),
    me.role !== 'player' && h('details', {}, h('summary', {}, 'Change password'),
      form({ class: 'stack' }, passwordFields(), 'Save password', async (v) => { me = await api('POST', '/password', v); toast('Password saved'); await render(); })),
    h('div', {}, h('button', { class: 'danger', onclick: signOut }, 'Sign out')))));
}
function morePage() {
  return page('More', null, h('ul', { class: 'list' }, ['schedule', 'reports', 'team', 'record', 'profile'].map((k) =>
    h('li', {}, h('a', { class: 'item', href: `#${k}` }, h('span', { class: 'tile' }, icon(k)), h('div', {}, h('b', {}, TABS[k][0])), icon('next'))))));
}

// ---- Check in ----

/** Lets a player say why they cannot come to a practice, change it, or take it back. */
function absenceDialog(s) {
  const finish = async (message) => { d.close(); toast(message); await render(); };
  const d = dialog('Can’t come to practice', form({ class: 'stack' }, [
    h('p', { class: 'soft' }, `${day(s.starts_at)}, ${time(s.starts_at)}. Your captain sees the reason and decides whether to excuse you.`),
    field('Reason', h('input', { name: 'reason', maxlength: 200, required: true, value: s.reason ?? '', placeholder: 'Exam, ill, travelling home' })),
  ], s.reason ? 'Save reason' : 'Send reason', async (v) => { await api('POST', `/sessions/${s.id}/absence`, v); await finish('Your captain can see your reason'); }),
  s.reason && h('button', { onclick: async () => {
    try { await api('DELETE', `/sessions/${s.id}/absence`); await finish('Reason removed'); } catch (e) { toast(e.message); }
  } }, 'I can come after all'));
}
/** The player's own reason with a way to change it, or a way to give one. */
const absence = (s) => (s.cancelled || ['present', 'late'].includes(s.status) ? '' : h('div', { class: 'absence' },
  s.reason && h('small', { class: 'say' }, `You said you can’t come: ${s.reason}`),
  h('button', { class: 'plain', 'aria-label': `${s.reason ? 'Change reason' : 'Can’t come'}, ${shortDay(s.starts_at)}`, onclick: () => absenceDialog(s) }, s.reason ? 'Change' : 'Can’t come?')));

const upcomingItem = (s) => h('li', { class: 'item' }, dateBlock(s.starts_at),
  h('div', {}, h('b', {}, `${time(s.starts_at)} to ${time(s.ends_at)}`), h('small', {}, s.venue), !s.cancelled && s.note && h('small', { class: 'say' }, s.note),
    s.cancelled ? h('small', { class: 'flag' }, `Cancelled: ${s.cancel_note}`) : '', absence(s)),
  s.cancelled ? h('span', { class: 'status absent' }, 'Cancelled') : s.status && statusText(s.status));
const historyItem = (a) => h('li', { class: 'item' }, dateBlock(a.starts_at),
  h('div', {}, h('b', {}, `${time(a.starts_at)} practice`),
    h('small', {}, a.source === 'self' ? `Checked in at ${time(a.marked_at)}` : a.note ? `Captain: ${a.note}` : 'No check-in'),
    a.source !== 'self' && a.reason && h('small', {}, `Your reason: ${a.reason}`),
    !a.confirmed_at && h('small', {}, 'Not confirmed by captain yet')), statusText(a.status));
function totals(history) {
  const n = (k) => history.filter((a) => a.status === k).length;
  const t = { present: n('present'), late: n('late'), absent: n('absent'), excused: n('excused') };
  const counted = t.present + t.late + t.absent;
  return { ...t, attended: t.present + t.late, counted, percent: counted ? Math.round(((t.present + t.late) / counted) * 100) : null };
}

async function checkInPage() {
  const data = await load('/home');
  const next = data.upcoming.find((s) => !s.cancelled);
  const card = h('section', { class: 'card checkin' });
  const hour = Number(fmt({ hour: 'numeric', hour12: false })(serverNow()));
  if (next) {
    const checkedIn = ['present', 'late'].includes(next.status);
    const heading = h('h2', {});
    const button = h('button', { class: 'go' });
    const error = h('p', { class: 'error', role: 'alert' });
    const bar = h('div', { class: 'progress', 'aria-hidden': 'true' }, h('i', {}), h('i', {}));
    const when = h('p', { class: 'soft' }, `${day(next.starts_at)}, ${time(next.starts_at)} to ${time(next.ends_at)}`, h('br'), next.venue, h('br'), directions(next));
    let locating = false;
    const left = h('p', { class: 'left' });
    // Everything that depends on the time is filled in here, once a second.
    card.tick = () => {
      const now = serverNow();
      const started = now >= next.starts_at;
      const part = (from, to) => (to > from ? Math.min(1, Math.max(0, (now - from) / (to - from))) : 1);
      bar.children[0].style.setProperty('--fill', part(next.starts_at, next.late_at));
      bar.children[1].style.setProperty('--fill', part(next.late_at, next.ends_at));
      card.dataset.phase = checkedIn ? 'in' : !started ? 'before' : now <= next.late_at ? 'on-time' : 'late';
      if (checkedIn) heading.textContent = next.status === 'late' ? 'Checked in late' : 'Checked in on time';
      else if (now >= next.ends_at) heading.textContent = 'Practice has ended';
      else heading.textContent = started ? 'Not checked in yet' : isoDay(next.starts_at) === isoDay(now) ? 'Practice today' : 'Next practice';
      left.textContent = checkedIn || now >= next.ends_at ? '' : !started ? (next.starts_at - now < 86_400_000 ? `Starts in ${duration(next.starts_at - now)}` : '')
        : now <= next.late_at ? `${duration(next.late_at - now)} left to be on time` : `You will be marked late. Check-in closes in ${duration(next.ends_at - now)}`;
      if (locating || checkedIn) return;
      const open = now >= next.opens_at && now < next.ends_at;
      button.disabled = !open;
      button.textContent = open ? 'Check in' : now >= next.ends_at ? 'Check-in is closed'
        : `Check-in opens ${isoDay(next.opens_at) === isoDay(now) ? 'at' : `${shortDay(next.opens_at)},`} ${time(next.opens_at)}`;
    };
    button.addEventListener('click', async () => {
      const tapped = performance.now(); // finding the location takes a while, so the server counts from the tap
      locating = true;
      card.dataset.busy = '1';
      button.disabled = true;
      button.textContent = 'Confirming it is you';
      error.textContent = '';
      try {
        const proof = await askPhone(false); // first, while the tap still counts as permission to ask
        button.textContent = 'Finding your location';
        await api('POST', `/sessions/${next.id}/checkin`, { proof, ...await locate({ onReading: (m) => { button.textContent = `Finding your location, within ${m} m`; } }), waited: Math.round(performance.now() - tapped) });
        await render();
      } catch (e) { error.textContent = e.message; }
      locating = false;
      if (!error.textContent) delete card.dataset.busy;
      card.tick();
    });
    card.append(h('div', { class: 'card-head' }, checkedIn ? h('span', { class: 'done-mark' }, icon('check')) : '', h('div', {}, heading, when)));
    if (next.note) card.append(h('p', { class: 'notice' }, next.note));
    if (serverNow() >= next.starts_at || checkedIn) {
      card.append(h('div', { class: 'clock' }, bar, h('div', { class: 'ends' },
        h('span', {}, `On time until ${time(next.late_at)}`), h('span', {}, `Late until ${time(next.ends_at)}`))));
    }
    if (checkedIn) card.append(h('p', {}, next.source === 'self' ? `You checked in at ${time(next.marked_at)}, ${sinceStart(next.marked_at, next.starts_at)}. Your captain confirms the register after practice.` : 'Your captain marked you in.'));
    else {
      if (next.status === 'excused') card.append(h('p', {}, 'Your captain has excused you. You can still check in if you come.'));
      card.append(left, ...(data.phoneSet ? [button, error] : [await phoneSetup()]), absence(next), h('p', { class: 'soft small' }, await locationHint()));
    }
  } else {
    card.append(h('h2', {}, 'No practice scheduled'), h('p', { class: 'soft' }, 'Practices appear here once your captain adds them.'));
    if (!data.phoneSet) card.append(await phoneSetup());
  }

  const later = data.upcoming.filter((s) => s !== next).slice(0, 3);
  const t = totals(data.history);
  return [
    h('header', { class: 'band jersey tall' }, h('div', { class: 'wrap' },
      h('p', {}, hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening'), h('h1', {}, me.name))),
    h('div', { class: 'wrap page home' },
      h('div', { class: 'col' }, card, data.history.length > 0 && h('section', { class: 'stack recent' },
        h('div', { class: 'head' }, h('h2', {}, 'Recent practices'), h('a', { href: '#record' }, 'See all')),
        h('ul', { class: 'list' }, data.history.slice(0, 4).map(historyItem)))),
      h('div', { class: 'col' }, h('section', { class: 'stack' }, h('div', { class: 'head' }, h('h2', {}, 'Your attendance'), h('a', { href: '#record' }, 'See all')),
        t.counted ? h('div', { class: 'card numbers' },
          [[`${t.percent}%`, 'Attended'], [t.present, 'On time'], [t.late, 'Late'], [t.absent, 'Absent']].map(([n, label]) => h('div', {}, h('b', {}, n), h('span', {}, label))))
          : h('p', { class: 'card soft' }, 'Your numbers show here after your first practice.')),
      later.length > 0 && h('section', { class: 'stack' }, h('div', { class: 'head' }, h('h2', {}, 'Coming up'), h('a', { href: '#calendar' }, 'Calendar')),
        h('ul', { class: 'list' }, later.map(upcomingItem))))),
  ];
}

async function recordPage() {
  const { history } = await load('/home');
  const t = totals(history);
  return page('My record', t.counted ? `You came to ${t.attended} of your last ${t.counted} practices` : null,
    history.length ? h('ul', { class: 'list multi' }, history.map(historyItem)) : h('p', { class: 'card soft' }, 'Your attendance shows here after your first practice.'));
}

// ---- Calendar ----

let month = null; // first day shown, as YYYY-MM-01
let picked = null;
async function calendarPage() {
  const [data, info] = await Promise.all([load('/home'), load('/public')]);
  const today = isoDay(serverNow());
  month ??= `${today.slice(0, 7)}-01`;
  picked ??= today;
  const utc = (d) => new Date(`${d}T00:00:00Z`);
  const iso = (d) => d.toISOString().slice(0, 10);
  const shift = (d, days) => { const x = utc(d); x.setUTCDate(x.getUTCDate() + days); return iso(x); };
  const byDate = new Map();
  const add = (d, kind, item) => byDate.set(d, [...(byDate.get(d) ?? []), { kind, item }]);
  for (const a of data.history) add(isoDay(a.starts_at), a.status, historyItem(a));
  for (const s of data.upcoming) add(isoDay(s.starts_at), s.cancelled ? 'cancelled' : s.status ?? 'planned', upcomingItem(s));
  // Real practices exist for the next 14 days. After that, show what the weekly times say.
  const first = utc(month);
  const count = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  const dates = Array.from({ length: count }, (_, i) => shift(month, i));
  for (const d of dates) {
    if (d <= shift(today, 14)) continue;
    for (const w of info.weekly) {
      if (w.weekday !== utc(d).getUTCDay() || !['both', me.squad].includes(w.squad)) continue;
      add(d, 'planned', h('li', { class: 'item' }, h('div', {}, h('b', {}, `${minutes(w.start_min)} to ${minutes(w.end_min)}`), h('small', {}, `${w.venue}, weekly practice`))));
    }
  }
  const move = (n) => () => {
    const x = utc(month); x.setUTCMonth(x.getUTCMonth() + n); month = iso(x);
    picked = month.slice(0, 7) === today.slice(0, 7) ? today : month;
    render();
  };
  const noon = (d) => Date.parse(`${d}T06:30:00Z`);
  const items = byDate.get(picked) ?? [];
  return page('Calendar', null, h('div', { class: 'split cal-page' },
    h('section', { class: 'card' },
      h('div', { class: 'cal-head' }, h('button', { 'aria-label': 'Previous month', onclick: move(-1) }, icon('back')),
        h('h2', {}, fmt({ month: 'long', year: 'numeric' })(noon(month))), h('button', { 'aria-label': 'Next month', onclick: move(1) }, icon('next'))),
      h('div', { class: 'cal' }, ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => h('span', { class: 'dow' }, d)),
        dates.map((d, i) => {
          const kinds = (byDate.get(d) ?? []).map((x) => x.kind);
          return h('button', { class: `date-cell${i === 0 ? ` start-${(utc(d).getUTCDay() + 6) % 7}` : ''}`, 'aria-pressed': String(d === picked), 'aria-current': d === today ? 'date' : null,
            'aria-label': `${day(noon(d))}${kinds.length ? `: ${kinds.map((k) => STATUS[k] ?? (k === 'planned' ? 'Practice' : 'Cancelled')).join(', ')}` : ''}`,
            onclick: () => { picked = d; render(); } }, String(i + 1), h('span', { class: 'dots' }, kinds.map((k) => h('i', { class: `dot ${k}` }))));
        })),
      h('ul', { class: 'legend' }, [['planned', 'Practice'], ['present', 'Present'], ['late', 'Late'], ['absent', 'Absent'], ['excused', 'Excused']].map(([k, l]) => h('li', {}, h('i', { class: `dot ${k}` }), l)))),
    h('section', { class: 'stack' }, h('h2', {}, day(noon(picked))),
      items.length ? h('ul', { class: 'list' }, items.map((x) => x.item)) : h('p', { class: 'card soft' }, 'No practice on this day.'))));
}

// ---- Practices and registers ----

async function practicesPage(id, squad) {
  if (id) return registerPage(id, squad);
  const { items, waiting } = await load('/manage/sessions');
  const now = serverNow();
  const live = items.filter((s) => !s.cancelled);
  const groups = [
    ['On now', live.filter((s) => s.starts_at <= now && s.ends_at > now)],
    ['Ready to confirm', live.filter((s) => s.ends_at <= now && !s.confirmed)],
    ['Coming up', items.filter((s) => s.starts_at > now)],
    ['Past practices', items.filter((s) => s.starts_at <= now && (s.confirmed || s.cancelled)).reverse()],
  ].filter(([, list]) => list.length);
  return page('Practices', null,
    h('div', {}, h('a', { class: 'button', href: '#schedule' }, 'Add or change practices')),
    waiting > 0 && h('p', { class: 'notice' }, h('a', { href: '#players' }, `${waiting} new ${waiting === 1 ? 'player is' : 'players are'} waiting for approval`)),
    !groups.length && h('p', { class: 'soft' }, 'No practices yet. Add your weekly times under Schedule.'),
    groups.map(([title, list]) => h('section', { class: title === 'On now' || title === 'Ready to confirm' ? 'stack urgent' : 'stack' }, h('h2', {}, title), h('ul', { class: 'list multi' }, list.map((s) =>
      h('li', {}, h('a', { class: 'item', href: `#practices/${s.id}/${s.squad}` },
        dateBlock(s.starts_at), h('div', {}, h('b', {}, `${time(s.starts_at)} to ${time(s.ends_at)}`),
          h('small', {}, `${me.role === 'admin' ? `${SQUAD[s.squad]}, ` : ''}${s.venue}`),
          !s.cancelled && s.note && h('small', { class: 'say' }, s.note),
          s.cancelled ? h('small', { class: 'flag' }, `Cancelled: ${s.cancel_note}`) : countText(s.counts) && h('small', {}, countText(s.counts)),
          !s.cancelled && !s.confirmed && s.away > 0 && h('small', { class: 'say' }, `${s.away} can’t come`)),
        s.confirmed ? h('span', { class: 'status done' }, 'Confirmed') : title === 'Ready to confirm' ? h('span', { class: 'button' }, 'Review') : title === 'On now' ? h('span', { class: 'button' }, 'Open') : ''))))))); 
}

async function registerPage(id, squad) {
  const r = await load(`/sessions/${id}/roster?squad=${encodeURIComponent(squad ?? mySquads()[0])}`);
  const s = r.session;
  const ended = serverNow() >= s.ends_at;
  const started = serverNow() >= s.starts_at;
  const inCount = r.players.filter((p) => ['present', 'late'].includes(p.status)).length;

  const detail = (p) => {
    const lines = [];
    if (p.source === 'self') lines.push(h('small', {}, `Checked in at ${time(p.marked_at)}, ${sinceStart(p.marked_at, s.starts_at)}. ${p.distance} m from the hall, accurate to ${p.accuracy} m`));
    if (p.source === 'self' && p.distance + p.accuracy > s.radius) lines.push(h('small', { class: 'flag' }, 'Rough location, so make sure they are here'));
    if (p.new_phone) lines.push(h('small', { class: 'flag' }, 'First check-in with this phone, so make sure it is them'));
    if (p.source === 'captain') lines.push(h('small', {}, `Set by captain or admin: ${p.note}`));
    if (p.sharedWith.length) lines.push(h('small', { class: 'flag' }, `Same phone as ${p.sharedWith.join(', ')}`));
    if (p.refused_m && !['present', 'late'].includes(p.status)) {
      lines.push(h('small', { class: 'flag' }, `Tried to check in from ${p.refused_m >= 1000 ? `${(p.refused_m / 1000).toFixed(1)} km` : `${p.refused_m} m`} away`));
    }
    if (p.reason && !['present', 'late'].includes(p.status)) lines.push(h('small', { class: 'say' }, `Can’t come: ${p.reason}`));
    return lines;
  };

  const edit = (p) => {
    const d = dialog(p.name, form({ class: 'stack' }, [
      !started && h('p', { class: 'soft' }, 'Before practice starts you can only excuse a player.'),
      h('div', { class: 'choices', role: 'radiogroup', 'aria-label': 'Attendance' }, Object.entries(STATUS).map(([k, label]) =>
        h('label', {}, h('input', { type: 'radio', name: 'status', value: k, required: true, checked: p.reason && [null, 'absent'].includes(p.status) ? k === 'excused' : p.status === k, disabled: !started && k !== 'excused' }), h('span', {}, label)))),
      field('Reason', h('input', { name: 'note', maxlength: 200, required: true, value: p.reason ?? '', placeholder: 'Phone battery died, exam, left early' })),
    ], 'Save', async (v) => {
      await api('PUT', `/sessions/${id}/attendance/${p.id}`, v);
      d.close();
      toast('Saved');
      await render();
    }));
  };

  const change = async () => {
    try {
      const { venues } = await load('/schedule');
      const d = dialog('Change this practice', form({ class: 'stack' }, [
        h('p', { class: 'soft' }, started ? 'Practice has started, so its start time is fixed.' : 'This changes this date only. To change every week, use Schedule.'),
        ...practiceFields(venues, { start: hhmmOf(s.starts_at), end: hhmmOf(s.ends_at), venueId: s.venue_id, started,
          grace: (s.late_at - s.starts_at) / 60_000, openBefore: (s.starts_at - s.opens_at) / 60_000 }),
        field('Message to players (optional)', h('input', { name: 'note', maxlength: 200, value: s.note ?? '', placeholder: 'Bring your own bat today' })),
      ], 'Save changes', async (v) => { await api('PUT', `/sessions/${id}`, practiceBody(v)); d.close(); toast('Practice changed'); await render(); }));
    } catch (e) { toast(e.message); }
  };

  const cancel = () => {
    const d = dialog('Cancel this practice', form({ class: 'stack' }, [
      h('p', {}, s.squad === 'both' ? 'This cancels it for both teams. It will not count in anyone’s attendance.' : 'It will not count in anyone’s attendance.'),
      field('Reason players will see', h('input', { name: 'note', maxlength: 200, required: true })),
    ], 'Cancel practice', async (v) => { await api('POST', `/sessions/${id}/cancel`, v); d.close(); toast('Practice cancelled'); await render(); }));
  };
  const act = (path, body, done) => async (e) => {
    e.target.disabled = true;
    try { await api('POST', `/sessions/${id}/${path}`, body); toast(done); await render(); } catch (err) { toast(err.message); e.target.disabled = false; }
  };

  return page(day(s.starts_at), `${SQUAD[r.squad]}, ${time(s.starts_at)} to ${time(s.ends_at)} at ${s.venue}`,
    h('div', {}, h('a', { class: 'backlink', href: '#practices' }, icon('back'), 'All practices')),
    !s.cancelled && s.note && h('p', { class: 'card' }, `Message to players: ${s.note}`),
    s.cancelled
      ? h('div', { class: 'notice stack' }, h('p', {}, `Cancelled: ${s.cancel_note}`), h('div', {}, h('button', { onclick: act('restore', {}, 'Practice restored') }, 'Restore practice')))
      : r.confirmed
        ? h('div', { class: 'notice stack' }, h('p', {}, `Confirmed by ${r.confirmed.by} on ${shortDay(r.confirmed.at)} at ${time(r.confirmed.at)}.`),
          me.role === 'admin' && h('div', {}, h('button', { onclick: act('reopen', { squad: r.squad }, 'Register reopened') }, 'Reopen register')))
        : r.locked ? h('p', { class: 'notice' }, r.locked)
          : started && h('p', { class: 'notice' }, ended
            ? 'Check this against who was at practice. Tap a name to change it, then confirm.'
            : `Compare this with who is in the hall. Tap a name to change it. You can confirm after ${time(s.ends_at)}.`),
    h('section', { class: 'stack' },
      h('h2', {}, started ? `${inCount} of ${r.players.length} here` : `${r.players.length} players`),
      r.players.length
        ? h('ul', { class: 'list multi' }, r.players.map((p) => h('li', {}, h('button', { class: 'item', disabled: !!r.locked, onclick: () => edit(p) }, avatar(p),
          h('div', {}, h('b', {}, p.name), h('small', {}, p.index_no), detail(p)),
          p.status ? statusText(p.status) : h('span', { class: 'soft' }, started ? 'Not in yet' : '')))))
        : h('p', { class: 'soft' }, 'No players in this team yet. Add them under Players.')),
    !r.locked && h('div', { class: 'row' }, !ended && h('button', { onclick: change }, 'Change this practice'), h('button', { class: 'danger', onclick: cancel }, 'Cancel this practice')),
    ended && !r.locked && h('div', { class: 'bar' }, h('button', { class: 'main', onclick: act('confirm', { squad: r.squad }, 'Register confirmed') },
      `Confirm register: ${inCount} attended, ${r.players.length - inCount} did not`)));
}

// ---- Team ----

async function teamPage() {
  const people = await load('/team');
  // Order: men's captain, women's captain, men's vice-captain, women's vice-captain, manager.
  const isCaptain = (p) => p.role === 'captain' || p.post === 'captain';
  const both = (is) => ['men', 'women'].flatMap((s) => people.filter((p) => p.squad === s && is(p)).map((p) => [p, SQUAD[s]]));
  const group = (title, list, empty) => h('section', { class: 'stack' }, h('h2', {}, title),
    list.length ? h('ul', { class: 'list' }, list.map(([p, detail]) => h('li', { class: 'item person' }, avatar(p, true),
      h('div', {}, h('b', {}, p.name), h('small', { class: 'post' }, detail), p.batch && h('small', {}, p.batch),
        p.phone && h('a', { href: `tel:${p.phone.replace(/[^+\d]/g, '')}` }, p.phone)))))
      : h('p', { class: 'card soft' }, empty));
  return page('Team', null, h('div', { class: 'split' },
    group('Captains', both(isCaptain), 'No captains chosen yet.'),
    group('Vice-captains', both((p) => !isCaptain(p) && p.post === 'vice_captain'), 'No vice-captains chosen yet.'),
    group('Manager', people.filter((p) => p.post === 'manager').map((p) => [p, 'Team manager']), 'No team manager chosen yet.')));
}

// ---- Players ----

function passwordDialog(p) {
  dialog('Captain password',
    h('p', {}, `Send this to ${p.name}. It is shown only once, and they choose their own at first sign-in.`),
    h('p', { class: 'code' }, p.password),
    h('button', { class: 'main', onclick: async () => {
      try { await navigator.clipboard.writeText(p.password); toast('Copied'); } catch { toast('Copying is blocked here. Select the text instead.'); }
    } }, 'Copy password'));
}

async function playersPage() {
  const everyone = await load('/players');
  const waiting = everyone.filter((p) => p.pending);
  const players = everyone.filter((p) => !p.pending);
  const decide = (p, action, done) => async (e) => {
    e.target.disabled = true;
    try { await api('POST', `/players/${p.id}/${action}`, {}); toast(done); await render(); } catch (err) { toast(err.message); e.target.disabled = false; }
  };
  const manage = (p) => {
    const canEdit = me.role === 'admin' || p.role === 'player';
    const change = (body, done) => async () => {
      try { const r = await api('PUT', `/players/${p.id}`, body); d.close(); toast(done); await render(); if (r.password) passwordDialog(r); } catch (e) { toast(e.message); }
    };
    const d = dialog(p.name, p.photo_at && avatar(p, true), h('p', { class: 'soft' }, [p.index_no, SQUAD[p.squad].toLowerCase(), p.batch, HAND[p.hand]?.toLowerCase()].filter(Boolean).join(', ')),
      me.role === 'admin' && form({ class: 'stack' }, [
        field('Team position', select('post', [['', 'None'], ...Object.entries(POST).filter(([k]) => p.role !== 'captain' || k === 'manager')], p.post ?? ''), 'A title on the Team page. It gives no extra access. To let someone confirm registers, use Make captain'),
        field('Phone number (optional)', h('input', { name: 'phone', type: 'tel', maxlength: 20, value: p.phone ?? '' }), 'The team sees it only for captains and people with a position'),
      ], 'Save position', async (v) => { await api('PUT', `/players/${p.id}`, v); d.close(); toast('Position saved'); await render(); }),
      canEdit && p.phone_set && p.id !== me.id && h('button', { onclick: async () => {
        try { await api('DELETE', `/players/${p.id}/passkey`); d.close(); toast(`${p.name} can set up a new phone`); await render(); } catch (e) { toast(e.message); }
      } }, 'Allow new phone'),
      canEdit && p.photo_at && h('button', { onclick: async () => {
        try { await api('DELETE', `/players/${p.id}/photo`); d.close(); toast('Photo removed'); await render(); } catch (e) { toast(e.message); }
      } }, 'Remove photo'),
      me.role === 'admin' && p.role === 'captain' && h('button', { onclick: async () => {
        try { const r = await api('POST', `/players/${p.id}/reset`, {}); d.close(); passwordDialog(r); } catch (e) { toast(e.message); }
      } }, 'Reset password'),
      me.role === 'admin' && h('button', { onclick: change({ role: p.role === 'captain' ? 'player' : 'captain' }, 'Saved') }, p.role === 'captain' ? 'Remove as captain' : 'Make captain'),
      canEdit && (p.active
        ? h('button', { class: 'danger', onclick: change({ active: false }, `${p.name} deactivated`) }, 'Deactivate player')
        : h('button', { onclick: change({ active: true }, `${p.name} reactivated`) }, 'Reactivate player')),
      canEdit && p.active ? h('p', { class: 'soft small' }, 'Deactivating stops sign-in and future practices. Past attendance is kept.') : '');
  };
  return page('Players', null,
    me.role === 'admin' && h('div', {}, h('a', { class: 'button', href: '#team' }, 'See the Team page')),
    waiting.length > 0 && h('section', { class: 'stack' }, h('h2', {}, 'Waiting for approval'),
      h('p', { class: 'soft' }, 'Check that you know the player and the index number is theirs.'),
      h('ul', { class: 'list multi' }, waiting.map((p) => h('li', { class: 'item' },
        h('div', {}, h('b', {}, p.name), h('small', {}, `${p.index_no}, ${SQUAD[p.squad].toLowerCase()}`)),
        h('div', { class: 'row' },
          h('button', { class: 'main', 'aria-label': `Approve ${p.name}`, onclick: decide(p, 'approve', `${p.name} approved`) }, 'Approve'),
          h('button', { class: 'danger', 'aria-label': `Decline ${p.name}`, onclick: decide(p, 'decline', `${p.name} declined`) }, 'Decline')))))),
    h('details', { open: players.length < 2 }, h('summary', {}, 'Add players'), form({ class: 'stack' }, [
      mySquads().length > 1 && field('Team', select('squad', mySquads().map((s) => [s, SQUAD[s]]))),
      field('Players', h('textarea', { name: 'list', rows: 5, required: true, placeholder: '210123A, Nimal Perera\n210456B, Kasun Silva' }), 'One per line: index number, name. They can sign in straight away.'),
    ], 'Add players', async (v) => {
      const list = v.list.split('\n').filter((l) => l.trim()).map((l) => {
        const i = l.search(/[,\t]/);
        if (i < 1) throw new Error(`Put a comma between the index number and the name: ${l.trim()}`);
        return { indexNo: l.slice(0, i).trim(), name: l.slice(i + 1).trim() };
      });
      const { added } = await api('POST', '/players', { squad: v.squad ?? me.squad, players: list });
      toast(added === 1 ? 'Player added' : `${added} players added`);
      await render();
    })),
    players.length > 8 && field('Find a player', h('input', { type: 'search', placeholder: 'Name or index number', oninput: (e) => {
      e.stopPropagation();
      const text = e.target.value.trim().toLowerCase();
      const main = e.target.closest('main');
      if (text) main.dataset.touched = '1'; else delete main.dataset.touched; // hold refreshes while searching
      for (const li of main.querySelectorAll('.squad li')) li.hidden = !li.textContent.toLowerCase().includes(text);
    } })),
    h('div', { class: 'split' }, mySquads().map((squad) => {
      const list = players.filter((p) => p.squad === squad);
      return h('section', { class: 'stack squad' }, h('h2', {}, SQUAD[squad]), list.length
        ? h('ul', { class: `list${mySquads().length > 1 ? '' : ' multi'}` }, list.map((p) => h('li', {}, h('button', { class: 'item', onclick: () => manage(p) }, avatar(p),
          h('div', {}, h('b', {}, p.name), h('small', {}, [p.index_no, p.batch].filter(Boolean).join(', ')), p.active && !p.phone_set ? h('small', { class: 'say' }, 'Phone not set up') : ''),
          !p.active ? h('span', { class: 'status excused' }, 'Inactive') : postsOf(p) && h('span', { class: 'status done' }, postsOf(p))))))
        : h('p', { class: 'soft' }, 'No players yet.'));
    })));
}

// ---- Schedule and venues ----

async function schedulePage() {
  const { weekly, venues } = await load('/schedule');
  const squads = [...mySquads(), 'both'].map((s) => [s, SQUAD[s]]);

  const venueForm = (v, done) => {
    let spot = null;
    const pasted = h('input', { name: 'point', value: v ? `${v.lat}, ${v.lon}` : '', placeholder: '6.7976, 79.9006', inputmode: 'text' });
    const status = h('p', { class: 'soft small', role: 'status' }, 'Best done with a phone, standing in the middle of the hall.');
    const button = h('button', { type: 'button', onclick: async () => {
      button.disabled = true;
      status.textContent = 'Finding your location. Stand still, this can take 25 seconds.';
      try {
        const fix = await locate({ good: 5, usable: 20, settle: 15_000, limit: 25_000, onReading: (m) => { status.textContent = `Stand still. Accurate to ${m} m so far.`; } });
        if (fix.accuracy > 50) throw new Error(`Location is only accurate to ${Math.round(fix.accuracy)} m. Use a phone, near a door or window, and try again.`);
        spot = fix;
        pasted.value = `${fix.lat.toFixed(6)}, ${fix.lon.toFixed(6)}`;
        status.textContent = `Location set, accurate to ${Math.round(fix.accuracy)} m.`;
      } catch (e) { status.textContent = e.message; }
      button.disabled = false;
    } }, v ? 'Move to where I am now' : 'Use where I am now');
    return form({ class: 'stack' }, [
      field('Venue name', h('input', { name: 'name', value: v?.name ?? '', required: true, placeholder: 'University gymnasium' })),
      h('div', { class: 'stack' }, button, status),
      field('Or paste the position from Google Maps', pasted, 'Right-click the hall in Google Maps and click the numbers to copy them'),
      field('Allowed distance in metres', h('input', { name: 'radius', type: 'number', min: 20, max: 500, value: v?.radius ?? 100, required: true }),
        'Indoor GPS drifts, so 100 m is a good start'),
    ], 'Save venue', async (f) => {
      const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(f.point);
      if (!m) throw new Error('Set the location first, or paste it as two numbers with a comma between.');
      spot = { lat: Number(m[1]), lon: Number(m[2]) };
      await api(v ? 'PUT' : 'POST', v ? `/venues/${v.id}` : '/venues', { name: f.name, radius: Number(f.radius), lat: spot.lat, lon: spot.lon });
      done?.();
      toast('Venue saved');
      await render();
    });
  };

  const dayField = (value) => field('Day', select('weekday', [1, 2, 3, 4, 5, 6, 0].map((d) => [d, DAYS[d]]), value));
  const practiceForm = () => {
    const when = h('div', { class: 'fields' });
    const repeat = select('repeat', [['weekly', 'Every week'], ['once', 'One time only']]);
    const showWhen = () => when.replaceChildren(field('Repeats', repeat), repeat.value === 'weekly' ? dayField(1)
      : field('Date', h('input', { name: 'date', type: 'date', min: isoDay(serverNow()), required: true })));
    repeat.addEventListener('change', showWhen);
    showWhen();
    return form({ class: 'stack' }, [when, field('Team', select('squad', squads, 'both')), ...practiceFields(venues)], 'Add practice', async (v) => {
      await api('POST', v.repeat === 'weekly' ? '/schedule' : '/sessions', practiceBody(v));
      toast('Practice added');
      await render();
    });
  };
  const editWeekly = (s) => {
    const d = dialog('Change weekly practice', form({ class: 'stack' }, [
      h('p', { class: 'soft' }, 'Changes every upcoming practice in this slot. Past ones, and dates you changed on their own, stay the same.'),
      dayField(s.weekday), field('Team', select('squad', squads, s.squad)),
      ...practiceFields(venues, { start: hhmm(s.start_min), end: hhmm(s.end_min), venueId: s.venue_id, grace: s.grace_min, openBefore: s.open_before }),
    ], 'Save changes', async (v) => { await api('PUT', `/schedule/${s.id}`, practiceBody(v)); d.close(); toast('Weekly practice changed'); await render(); }),
    h('button', { class: 'danger', onclick: () => { d.close(); removeWeekly(s); } }, 'Stop this weekly practice'));
  };

  const removeWeekly = (s) => {
    const d = dialog('Stop this weekly practice', form({ class: 'stack' }, [
      h('p', {}, `${DAYS[s.weekday]}, ${minutes(s.start_min)} to ${minutes(s.end_min)}. Upcoming ones are removed. Past attendance is kept.`),
      h('p', { class: 'soft' }, 'To skip a single day, cancel that day under Practices instead.'),
    ], 'Stop weekly practice', async () => { await api('DELETE', `/schedule/${s.id}`); d.close(); toast('Weekly practice stopped'); await render(); }));
  };

  return page('Schedule', null, h('div', { class: 'split' },
    h('section', { class: 'stack' }, h('h2', {}, 'Weekly practices'),
      weekly.length ? h('ul', { class: 'list' }, weekly.map((s) => h('li', { class: 'item' },
        h('div', {}, h('b', {}, `${DAYS[s.weekday]}, ${minutes(s.start_min)} to ${minutes(s.end_min)}`),
          h('small', {}, `${SQUAD[s.squad]}, ${s.venue}`), h('small', {}, `Late after ${minutes(s.start_min + s.grace_min)}`)),
        squads.some(([k]) => k === s.squad) && h('button', { onclick: () => editWeekly(s), 'aria-label': `Edit ${DAYS[s.weekday]} practice` }, 'Edit'))))
        : h('p', { class: 'soft' }, venues.length ? 'No weekly practices yet.' : 'Add a venue first, then your practice times.'),
      venues.length > 0 && h('details', { open: !weekly.length }, h('summary', {}, 'Add a practice'), practiceForm())),
    h('section', { class: 'stack' }, h('h2', {}, 'Venues'),
      venues.length > 0 && h('ul', { class: 'list' }, venues.map((v) => h('li', { class: 'item' },
        h('div', {}, h('b', {}, v.name), h('small', {}, `Check in within ${v.radius} m`),
          h('a', { class: 'small', href: `https://www.google.com/maps?q=${v.lat},${v.lon}`, target: '_blank', rel: 'noopener' }, 'See on map')),
        h('button', { 'aria-label': `Edit ${v.name}`, onclick: () => { const d = dialog(`Edit ${v.name}`, venueForm(v, () => d.close())); } }, 'Edit')))),
      h('details', { open: !venues.length }, h('summary', {}, 'Add a venue'), venueForm()))));
}

// ---- Reports ----

const reportFilter = {};
async function reportsPage() {
  reportFilter.squad ??= mySquads()[0];
  const r = await load(`/report?${new URLSearchParams(reportFilter)}`);
  const change = (key) => (e) => { if (e.target.value) { reportFilter[key] = e.target.value; render(); } };
  return page('Reports', null,
    h('div', { class: 'fields' },
      mySquads().length > 1 && (() => { const s = select('squad', mySquads().map((k) => [k, SQUAD[k]]), r.squad); s.addEventListener('change', change('squad')); return field('Team', s); })(),
      field('From', h('input', { type: 'date', value: r.from, onchange: change('from') })),
      field('To', h('input', { type: 'date', value: r.to, onchange: change('to') }))),
    h('p', {}, `${r.practices} ${r.practices === 1 ? 'practice' : 'practices'} held${r.unconfirmed ? `, ${r.unconfirmed} not confirmed by a captain` : ''}.`),
    r.players.length ? h('div', { class: 'scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Player', 'Attended', 'Present', 'Late', 'Absent', 'Excused'].map((t) => h('th', { scope: 'col' }, t)))),
      h('tbody', {}, r.players.map((p) => h('tr', {}, h('td', {}, p.name), h('td', {}, h('b', {}, p.percent === null ? 'n/a' : `${p.percent}%`)),
        h('td', {}, p.present), h('td', {}, p.late), h('td', {}, p.absent), h('td', {}, p.excused))))))
      : h('p', { class: 'soft' }, 'No players in this team yet.'),
    h('p', { class: 'soft small' }, 'Late counts as attended. Excused practices are left out of the percentage.'),
    h('div', {}, h('a', { class: 'button', href: `/api/report.csv?${new URLSearchParams({ squad: r.squad, from: r.from, to: r.to })}` }, 'Download for Excel')));
}

// ---- Start ----

try { me = await api('GET', '/me'); } catch { me = null; }
await render();
