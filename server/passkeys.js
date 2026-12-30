// Fingerprint, face or screen lock check, using passkeys (WebAuthn). It shows that the player's own phone,
// unlocked by its owner, is making the check-in. An index number alone is not enough.
const CHALLENGE_TTL = 3 * 60_000;
const lib = () => import('@simplewebauthn/server'); // loaded on first use, so other pages start faster

/** The site address passkeys belong to. On the live site it is fixed, so other addresses of the same site do not count. */
export function siteOf(req, env = process.env) {
  const fixed = env.SITE_HOST || (env.VERCEL_ENV === 'production' ? env.VERCEL_PROJECT_PRODUCTION_URL : '');
  const host = fixed || req.headers.host;
  const secure = !!fixed || req.headers['x-forwarded-proto'] === 'https';
  return { host, origin: `${secure ? 'https' : 'http'}://${host}`, rpID: host.replace(/:\d+$/, ''), right: host === req.headers.host };
}

export function passkeys({ db, now }) {
  const keep = async (userId, options) => {
    await db.run('DELETE FROM challenges WHERE expires_at < ?', now());
    await db.run('INSERT INTO challenges (challenge, user_id, expires_at) VALUES (?,?,?)', options.challenge, userId, now() + CHALLENGE_TTL);
    return options;
  };
  // Each code works once, for one player, for a few minutes.
  const spend = (userId) => async (challenge) =>
    (await db.run('DELETE FROM challenges WHERE challenge = ? AND user_id = ? AND expires_at >= ?', challenge, userId, now())) === 1;
  const checked = async (work) => { try { return await work(); } catch (e) { if (e.code?.length === 5) throw e; return null; } }; // 5 letters: a database error

  return {
    /** True when this browser was set up by another player, even if the phone has a second passkey app. */
    taken: async (userId, device) => !!device && !!(await db.get(`SELECT 1 AS found FROM passkeys p JOIN users u ON u.id = p.user_id
      WHERE p.device = ? AND p.user_id <> ? AND u.active = 1`, device, userId)),

    find: (userId) => db.get('SELECT * FROM passkeys WHERE user_id = ?', userId),

    async setupOptions(user, site) {
      const { generateRegistrationOptions } = await lib();
      // A phone refuses if it already holds one of these, so one phone cannot be set up for two players, in any browser.
      const others = await db.all('SELECT p.id FROM passkeys p JOIN users u ON u.id = p.user_id WHERE p.user_id <> ? AND u.active = 1', user.id);
      return keep(user.id, await generateRegistrationOptions({
        rpName: 'Mora TT Attendance', rpID: site.rpID, userName: user.name, userDisplayName: user.name, userID: new TextEncoder().encode(`mora-tt-${user.id}`),
        attestationType: 'none', excludeCredentials: others.map(({ id }) => ({ id, transports: ['internal'] })),
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' },
      }));
    },

    /** Save the phone. Returns false when the answer is not valid or the player already has one. */
    async setup(user, response, site, device) {
      const { verifyRegistrationResponse } = await lib();
      const result = await checked(() => verifyRegistrationResponse({ response, expectedChallenge: spend(user.id), expectedOrigin: site.origin,
        expectedRPID: site.rpID, requireUserVerification: true }));
      if (!result?.verified) return false;
      const { id, publicKey, counter } = result.registrationInfo.credential;
      return await db.run('INSERT INTO passkeys (user_id, id, public_key, counter, device, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING',
        user.id, id, Buffer.from(publicKey), counter, device, now()) === 1;
    },

    async proofOptions(key, site) {
      const { generateAuthenticationOptions } = await lib();
      return keep(key.user_id, await generateAuthenticationOptions({ rpID: site.rpID, userVerification: 'required',
        allowCredentials: [{ id: key.id, transports: ['internal'] }] }));
    },

    async prove(key, response, site) {
      if (response?.id !== key.id) return false;
      const { verifyAuthenticationResponse } = await lib();
      const result = await checked(() => verifyAuthenticationResponse({ response, expectedChallenge: spend(key.user_id), expectedOrigin: site.origin,
        expectedRPID: site.rpID, requireUserVerification: true,
        credential: { id: key.id, publicKey: new Uint8Array(key.public_key), counter: key.counter } }));
      if (!result?.verified) return false;
      await db.run('UPDATE passkeys SET counter = ? WHERE user_id = ?', result.authenticationInfo.newCounter, key.user_id);
      return true;
    },
  };
}
