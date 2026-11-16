import {
  type DeviceCert,
  type DeviceKeys,
  generateDeviceKeys,
  newScopeKey,
  openKey,
  sealKey,
  trustedDevices,
} from '@agentchat/crypto';
import type { DeviceInfo, Envelope } from '@agentchat/protocol';
import { and, eq } from 'drizzle-orm';
import type { Db } from './db';
import * as t from './db/schema';

/** This device: its id, key pairs, the hub token (runners) and whose it is. */
export type Identity = {
  deviceId: string | null;
  userId: string | null;
  keys: DeviceKeys;
  token: string | null;
};

/**
 * Keys on one device: its own identity, the scope keys it was given (by epoch), and which other
 * devices it trusts. Kept in the local database, which never leaves the device.
 */
export class Keyring {
  constructor(
    private readonly db: Db,
    /** Dev hubs: trust the hub's device list without approvals. */
    private readonly trustHub: boolean,
  ) {}

  identity(): Identity {
    const row = this.db.select().from(t.kv).where(eq(t.kv.key, 'identity')).get();
    if (row) return JSON.parse(row.value) as Identity;
    const id: Identity = { deviceId: null, userId: null, keys: generateDeviceKeys(), token: null };
    this.saveIdentity(id);
    return id;
  }

  saveIdentity(id: Identity): void {
    const value = JSON.stringify(id);
    this.db
      .insert(t.kv)
      .values({ key: 'identity', value })
      .onConflictDoUpdate({ target: t.kv.key, set: { value } })
      .run();
  }

  get(key: string): string | null {
    return this.db.select().from(t.kv).where(eq(t.kv.key, key)).get()?.value ?? null;
  }

  set(key: string, value: string): void {
    this.db
      .insert(t.kv)
      .values({ key, value })
      .onConflictDoUpdate({ target: t.kv.key, set: { value } })
      .run();
  }

  // -- scope keys -------------------------------------------------------------------------------

  key(scope: string, epoch: number): string | null {
    return (
      this.db
        .select()
        .from(t.scopeKeys)
        .where(and(eq(t.scopeKeys.scope, scope), eq(t.scopeKeys.epoch, epoch)))
        .get()?.key ?? null
    );
  }

  /** Every epoch of a scope we hold, oldest first (newcomers get the old ones too). */
  allKeys(scope: string): { epoch: number; key: string }[] {
    return this.db
      .select()
      .from(t.scopeKeys)
      .where(eq(t.scopeKeys.scope, scope))
      .all()
      .sort((a, b) => a.epoch - b.epoch)
      .map((r) => ({ epoch: r.epoch, key: r.key }));
  }

  scopes(): string[] {
    return [
      ...new Set(
        this.db
          .select({ s: t.scopeKeys.scope })
          .from(t.scopeKeys)
          .all()
          .map((r) => r.s),
      ),
    ];
  }

  put(scope: string, epoch: number, key: string): void {
    this.db.insert(t.scopeKeys).values({ scope, epoch, key }).onConflictDoNothing().run();
  }

  /** Opens envelopes sealed to this device. Returns the scopes that gained a key. */
  open(envelopes: Envelope[]): string[] {
    const me = this.identity();
    const gained = new Set<string>();
    for (const e of envelopes) {
      if (e.deviceId !== me.deviceId || this.key(e.scope, e.epoch)) continue;
      try {
        this.put(e.scope, e.epoch, openKey(e.sealed, me.keys));
        gained.add(e.scope);
      } catch {
        // Sealed to an older key pair of ours, or tampered with: ignore.
      }
    }
    return [...gained];
  }

  /** Makes a new key for a scope's epoch and keeps it. */
  create(scope: string, epoch: number): string {
    const key = newScopeKey();
    this.put(scope, epoch, key);
    return key;
  }

  seal(
    key: string,
    devices: Pick<DeviceInfo, 'deviceId' | 'boxPub'>[],
  ): { deviceId: string; sealed: string }[] {
    return devices.map((d) => ({ deviceId: d.deviceId, sealed: sealKey(key, d.boxPub) }));
  }

  // -- devices and trust ------------------------------------------------------------------------

  saveDevices(list: DeviceInfo[]): void {
    for (const d of list) {
      const row = {
        deviceId: d.deviceId,
        userId: d.userId,
        kind: d.kind,
        name: d.name,
        boxPub: d.boxPub,
        signPub: d.signPub,
        approvedBy: d.approvedBy,
        sig: d.sig,
        revokedAt: d.revokedAt,
      };
      this.db
        .insert(t.devices)
        .values(row)
        .onConflictDoUpdate({ target: t.devices.deviceId, set: row })
        .run();
    }
  }

  device(deviceId: string) {
    return this.db.select().from(t.devices).where(eq(t.devices.deviceId, deviceId)).get() ?? null;
  }

  /**
   * The devices of a person we trust: those chaining back to their first device (pinned the
   * first time we saw it), or on a dev hub, every device the hub lists.
   */
  trusted(userId: string): (typeof t.devices.$inferSelect)[] {
    const all = this.db.select().from(t.devices).where(eq(t.devices.userId, userId)).all();
    if (this.trustHub) return all.filter((d) => !d.revokedAt);
    const certs: DeviceCert[] = all
      .filter((d) => d.sig && d.approvedBy)
      .map((d) => ({
        deviceId: d.deviceId,
        userId: d.userId,
        boxPub: d.boxPub,
        signPub: d.signPub,
        approvedBy: d.approvedBy === 'self' ? d.deviceId : d.approvedBy,
        sig: d.sig,
      }));
    const pinKey = `root:${userId}`;
    let pinned = this.get(pinKey) ?? undefined;
    let trusted = trustedDevices(certs, userId, pinned);
    if (!pinned) {
      const root = [...trusted.values()].find((c) => c.approvedBy === c.deviceId);
      if (root) this.set(pinKey, root.deviceId);
    } else if (trusted.size === 0) {
      // Their first device is gone (they reset their devices): trust the new root, and say so.
      trusted = trustedDevices(certs, userId);
      const root = [...trusted.values()].find((c) => c.approvedBy === c.deviceId);
      if (root) {
        this.set(pinKey, root.deviceId);
        pinned = root.deviceId;
      }
    }
    const ok = new Set(trusted.keys());
    return all.filter((d) => ok.has(d.deviceId) && !d.revokedAt);
  }

  /** The signing key of an event's author device, if we trust that device. */
  authorKey(
    deviceId: string,
  ): { signPub: string; userId: string; kind: 'browser' | 'runner' } | null {
    const d = this.device(deviceId);
    if (!d) return null;
    if (!this.trustHub && !this.trusted(d.userId).some((x) => x.deviceId === deviceId)) {
      // A revoked device's past events still count.
      if (!d.revokedAt) return null;
    }
    return { signPub: d.signPub, userId: d.userId, kind: d.kind };
  }
}

export { generateDeviceKeys };
