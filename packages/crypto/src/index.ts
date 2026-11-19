import sodium from 'libsodium-wrappers';

/**
 * Agentchat's cryptography, the same in Node (runners) and browsers. Every device has an X25519
 * key for receiving sealed keys and an Ed25519 key for signing what it writes. Content is
 * encrypted with a scope key (a room, a private thread or one person's devices) that is sealed
 * to each device allowed to read it. The server only ever sees ciphertext, envelopes and
 * public keys. See docs/memory-architecture.md §9.
 */

export async function ready(): Promise<void> {
  await sodium.ready;
}

// ---- encoding --------------------------------------------------------------------------------

export const toB64 = (bytes: Uint8Array): string =>
  sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING);
export const fromB64 = (text: string): Uint8Array =>
  sodium.from_base64(text, sodium.base64_variants.URLSAFE_NO_PADDING);
export const utf8 = (text: string): Uint8Array => sodium.from_string(text);
export const fromUtf8 = (bytes: Uint8Array): string => sodium.to_string(bytes);

/** JSON with sorted keys, so the same object always gives the same bytes to sign. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

/** A short, stable hex digest (BLAKE2b), for derived ids and fingerprints. */
export function digest(text: string, bytes = 16): string {
  return sodium.to_hex(sodium.crypto_generichash(bytes, utf8(text)));
}

export const randomId = (bytes = 16): string => toB64(sodium.randombytes_buf(bytes));

// ---- device keys -----------------------------------------------------------------------------

/** A device's key pairs. The secret halves never leave the device. */
export type DeviceKeys = {
  boxPub: string;
  boxSec: string;
  signPub: string;
  signSec: string;
};

export type PublicDevice = { deviceId: string; userId: string; boxPub: string; signPub: string };

export function generateDeviceKeys(): DeviceKeys {
  const box = sodium.crypto_box_keypair();
  const sign = sodium.crypto_sign_keypair();
  return {
    boxPub: toB64(box.publicKey),
    boxSec: toB64(box.privateKey),
    signPub: toB64(sign.publicKey),
    signSec: toB64(sign.privateKey),
  };
}

export function sign(signSec: string, message: string | Uint8Array): string {
  const bytes = typeof message === 'string' ? utf8(message) : message;
  return toB64(sodium.crypto_sign_detached(bytes, fromB64(signSec)));
}

export function verify(signPub: string, message: string | Uint8Array, sig: string): boolean {
  try {
    const bytes = typeof message === 'string' ? utf8(message) : message;
    return sodium.crypto_sign_verify_detached(fromB64(sig), bytes, fromB64(signPub));
  } catch {
    return false;
  }
}

// ---- scope keys and envelopes ----------------------------------------------------------------

/** A fresh symmetric key for one scope and epoch. */
export const newScopeKey = (): string => toB64(sodium.crypto_aead_xchacha20poly1305_ietf_keygen());

/** Seals a scope key to one device: only that device's secret key can open it. */
export function sealKey(scopeKey: string, recipientBoxPub: string): string {
  return toB64(sodium.crypto_box_seal(fromB64(scopeKey), fromB64(recipientBoxPub)));
}

export function openKey(sealed: string, keys: Pick<DeviceKeys, 'boxPub' | 'boxSec'>): string {
  return toB64(
    sodium.crypto_box_seal_open(fromB64(sealed), fromB64(keys.boxPub), fromB64(keys.boxSec)),
  );
}

// ---- content ---------------------------------------------------------------------------------

/**
 * Encrypts with XChaCha20-Poly1305. `aad` is the event's plaintext header: binding it means the
 * server can't move a ciphertext to another room, thread or item without decryption failing.
 * Output is base64url(nonce ‖ ciphertext).
 */
export function encrypt(scopeKey: string, plaintext: string, aad: string): string {
  const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    utf8(plaintext),
    utf8(aad),
    null,
    nonce,
    fromB64(scopeKey),
  );
  const out = new Uint8Array(nonce.length + ct.length);
  out.set(nonce);
  out.set(ct, nonce.length);
  return toB64(out);
}

/** Decrypts, or throws if the key is wrong or anything (ciphertext or header) was altered. */
export function decrypt(scopeKey: string, ciphertext: string, aad: string): string {
  const raw = fromB64(ciphertext);
  const n = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  const plain = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
    null,
    raw.subarray(n),
    utf8(aad),
    raw.subarray(0, n),
    fromB64(scopeKey),
  );
  return fromUtf8(plain);
}

// ---- events ----------------------------------------------------------------------------------

/** The part of an event the server can read. Everything else is in `ct`. */
export type EventHeader = {
  /** The room id, or `user:<id>` for one person's own stream. */
  stream: string;
  eventId: string;
  threadId: string | null;
  kind: 'msg' | 'mem';
  scope: string;
  epoch: number;
  authorDevice: string;
  /** Compare-and-set revisions this event was built on. */
  items: { id: string; rev: number }[];
  routing: unknown;
};

export const headerAad = (header: EventHeader): string => canonical(header);

/** The signature covers the header and the ciphertext, so neither can be changed. */
export const eventSigningBytes = (header: EventHeader, ct: string): string =>
  `agentchat/event/v1\n${headerAad(header)}\n${ct}`;

export function sealEvent(
  header: EventHeader,
  body: unknown,
  scopeKey: string,
  signSec: string,
): { ct: string; sig: string } {
  const ct = encrypt(scopeKey, JSON.stringify(body), headerAad(header));
  return { ct, sig: sign(signSec, eventSigningBytes(header, ct)) };
}

/** Checks the author's signature, then decrypts. Throws on any mismatch. */
export function openEvent<T = unknown>(
  header: EventHeader,
  ct: string,
  sig: string,
  scopeKey: string,
  authorSignPub: string,
): T {
  if (!verify(authorSignPub, eventSigningBytes(header, ct), sig)) throw new Error('bad signature');
  return JSON.parse(decrypt(scopeKey, ct, headerAad(header))) as T;
}

// ---- device certificates ---------------------------------------------------------------------

/**
 * A person's devices form a chain: the first signs itself, and each later one is signed by a
 * device that was already trusted. Other members only trust devices that chain back to the
 * first, so a device the server adds on its own is never trusted.
 */
export type DeviceCert = PublicDevice & { approvedBy: string; sig: string };

const certBytes = (d: PublicDevice, approvedBy: string): string =>
  `agentchat/device/v1\n${canonical({
    deviceId: d.deviceId,
    userId: d.userId,
    boxPub: d.boxPub,
    signPub: d.signPub,
    approvedBy,
  })}`;

export function certifyDevice(
  device: PublicDevice,
  approver: { deviceId: string; signSec: string },
): DeviceCert {
  return {
    ...device,
    approvedBy: approver.deviceId,
    sig: sign(approver.signSec, certBytes(device, approver.deviceId)),
  };
}

/**
 * The devices of one person that chain back to a self-signed root. A person has one root (their
 * first device); `pinnedRoot` is that root's id as first seen, so a server can't swap it later.
 */
export function trustedDevices(
  certs: DeviceCert[],
  userId: string,
  pinnedRoot?: string,
): Map<string, DeviceCert> {
  const mine = certs.filter((c) => c.userId === userId);
  const trusted = new Map<string, DeviceCert>();
  const roots = mine.filter(
    (c) =>
      c.approvedBy === c.deviceId &&
      (!pinnedRoot || c.deviceId === pinnedRoot) &&
      verify(c.signPub, certBytes(c, c.deviceId), c.sig),
  );
  const root = roots.sort((a, b) => (a.deviceId < b.deviceId ? -1 : 1))[0];
  if (!root) return trusted;
  trusted.set(root.deviceId, root);
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of mine) {
      if (trusted.has(c.deviceId)) continue;
      const approver = trusted.get(c.approvedBy);
      if (approver && verify(approver.signPub, certBytes(c, c.approvedBy), c.sig)) {
        trusted.set(c.deviceId, c);
        grew = true;
      }
    }
  }
  return trusted;
}
