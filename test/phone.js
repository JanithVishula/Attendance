// A pretend phone that makes and uses passkeys the way a real one does.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const sha = (b) => createHash('sha256').update(b).digest();
const b64 = (b) => Buffer.from(b).toString('base64url');
const head = (major, n) => (n < 24 ? Buffer.from([major << 5 | n]) : n < 256 ? Buffer.from([major << 5 | 24, n]) : Buffer.from([major << 5 | 25, n >> 8, n & 255]));
const cbor = (v) => (typeof v === 'number' ? (v < 0 ? head(1, -1 - v) : head(0, v))
  : Buffer.isBuffer(v) ? Buffer.concat([head(2, v.length), v])
    : typeof v === 'string' ? Buffer.concat([head(3, v.length), Buffer.from(v)])
      : Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]));

export function phone(origin, { unlocked = true } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const id = randomBytes(16);
  const flags = unlocked ? 5 : 1; // 5: present and verified by fingerprint, face or lock
  const rp = (o) => sha(o.rpId ?? o.rp.id);
  const client = (type, o) => Buffer.from(JSON.stringify({ type, challenge: o.challenge, origin }));
  const answer = (response) => ({ id: b64(id), rawId: b64(id), type: 'public-key', clientExtensionResults: {}, response });
  return {
    create(o) {
      const { x, y } = publicKey.export({ format: 'jwk' });
      const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
      const authData = Buffer.concat([rp(o), Buffer.from([flags | 64, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]);
      return answer({ clientDataJSON: b64(client('webauthn.create', o)), attestationObject: b64(cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]))) });
    },
    get(o) {
      const authenticatorData = Buffer.concat([rp(o), Buffer.from([flags, 0, 0, 0, 0])]);
      const clientDataJSON = client('webauthn.get', o);
      return answer({ authenticatorData: b64(authenticatorData), clientDataJSON: b64(clientDataJSON),
        signature: b64(sign('sha256', Buffer.concat([authenticatorData, sha(clientDataJSON)]), privateKey)) });
    },
  };
}
