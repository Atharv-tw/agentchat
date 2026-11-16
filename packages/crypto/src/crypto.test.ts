import { beforeAll, describe, expect, it } from 'vitest';
import {
  certifyDevice,
  decrypt,
  type EventHeader,
  encrypt,
  generateDeviceKeys,
  headerAad,
  newScopeKey,
  openEvent,
  openKey,
  ready,
  sealEvent,
  sealKey,
  trustedDevices,
} from './index';

beforeAll(ready);

const header = (over: Partial<EventHeader> = {}): EventHeader => ({
  stream: 'r1',
  eventId: 'e1',
  threadId: 't1',
  kind: 'msg',
  scope: 'room:r1',
  epoch: 1,
  authorDevice: 'd1',
  items: [],
  routing: { mentions: ['a1'] },
  ...over,
});

describe('keys and content', () => {
  it('seals a room key to a device and only that device opens it', () => {
    const alice = generateDeviceKeys();
    const bob = generateDeviceKeys();
    const key = newScopeKey();
    const sealed = sealKey(key, alice.boxPub);
    expect(openKey(sealed, alice)).toBe(key);
    expect(() => openKey(sealed, bob)).toThrow();
  });

  it('round-trips text and refuses a wrong key or a changed header', () => {
    const key = newScopeKey();
    const ct = encrypt(key, 'ship the pricing page friday', 'aad-1');
    expect(decrypt(key, ct, 'aad-1')).toBe('ship the pricing page friday');
    expect(() => decrypt(newScopeKey(), ct, 'aad-1')).toThrow();
    expect(() => decrypt(key, ct, 'aad-2')).toThrow();
  });
});

describe('events', () => {
  it('opens a signed event and rejects tampering, moving or a forged author', () => {
    const dev = generateDeviceKeys();
    const other = generateDeviceKeys();
    const key = newScopeKey();
    const h = header();
    const { ct, sig } = sealEvent(h, { body: 'hello' }, key, dev.signSec);
    expect(openEvent(h, ct, sig, key, dev.signPub)).toEqual({ body: 'hello' });

    // The server moves it to another thread: header no longer matches.
    expect(() => openEvent(header({ threadId: 't2' }), ct, sig, key, dev.signPub)).toThrow();
    // The server rewrites the mention tag.
    expect(() =>
      openEvent(header({ routing: { mentions: [] } }), ct, sig, key, dev.signPub),
    ).toThrow();
    // A flipped byte in the ciphertext.
    const flipped = `${ct.slice(0, -2)}${ct.endsWith('A') ? 'B' : 'A'}${ct.slice(-1)}`;
    expect(() => openEvent(h, flipped, sig, key, dev.signPub)).toThrow();
    // Someone else's device claiming to be the author.
    const forged = sealEvent(h, { body: 'hello' }, key, other.signSec);
    expect(() => openEvent(h, forged.ct, forged.sig, key, dev.signPub)).toThrow('bad signature');
  });

  it('locks a removed device out after the room moves to a new epoch', () => {
    const stay = generateDeviceKeys();
    const gone = generateDeviceKeys();
    const k1 = newScopeKey();
    const env1 = { stay: sealKey(k1, stay.boxPub), gone: sealKey(k1, gone.boxPub) };
    expect(openKey(env1.gone, gone)).toBe(k1);
    // Rotation: a new key sealed only to the devices that remain.
    const k2 = newScopeKey();
    const env2 = { stay: sealKey(k2, stay.boxPub) };
    const h = header({ epoch: 2 });
    const { ct } = sealEvent(h, { body: 'after removal' }, k2, stay.signSec);
    expect(decrypt(openKey(env2.stay, stay), ct, headerAad(h))).toContain('after removal');
    expect(() => decrypt(k1, ct, headerAad(h))).toThrow();
  });
});

describe('device chain', () => {
  it('trusts devices approved by a trusted device, never one added by the server alone', () => {
    const root = generateDeviceKeys();
    const laptop = generateDeviceKeys();
    const rogue = generateDeviceKeys();
    const pub = (id: string, k: typeof root) => ({
      deviceId: id,
      userId: 'u1',
      boxPub: k.boxPub,
      signPub: k.signPub,
    });
    const rootCert = certifyDevice(pub('d-root', root), {
      deviceId: 'd-root',
      signSec: root.signSec,
    });
    const laptopCert = certifyDevice(pub('d-laptop', laptop), {
      deviceId: 'd-root',
      signSec: root.signSec,
    });
    // The server claims the root approved this one, but signs with a key it made up.
    const rogueCert = certifyDevice(pub('d-rogue', rogue), {
      deviceId: 'd-root',
      signSec: rogue.signSec,
    });
    // Another self-signed root the server slipped in.
    const fakeRoot = certifyDevice(pub('d-0', rogue), { deviceId: 'd-0', signSec: rogue.signSec });

    const trusted = trustedDevices([rootCert, laptopCert, rogueCert, fakeRoot], 'u1', 'd-root');
    expect([...trusted.keys()].sort()).toEqual(['d-laptop', 'd-root']);
  });
});
