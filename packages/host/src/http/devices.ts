import {createHash, randomBytes, randomInt, timingSafeEqual} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';

/** A paired device as the admin sees it; its token is never stored or shown again. */
export interface Device {
  id: string;
  name: string;
  pairedAt: number;
  lastSeenAt: number | null;
}

interface StoredDevice extends Device {
  /** SHA-256 of the device's token. */
  tokenHash: string;
}

/** One way in, spent by the first device that uses its code or its secret. */
export interface Pairing {
  /** Six digits, to type in. */
  code: string;
  /** Too long to guess, for a link or QR code. */
  secret: string;
  expiresAt: number;
}

interface LivePairing extends Pairing {
  /** Wrong tries left before the code stops working: a million codes can be tried in minutes. The secret still works. */
  triesLeft: number;
}

/** How long a pairing works. */
const PAIRING_MS = 10 * 60 * 1000;
const MAX_WRONG_TRIES = 10;

const hash = (token: string) =>
  createHash('sha256').update(token).digest('hex');

/** Constant-time comparison of two texts by their hashes. */
const sameText = (a: string, b: string) => sameHash(hash(a), hash(b));

/** Constant-time comparison of two hex digests. */
function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');

  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Who may use the server. Devices pair once with a short code shown on the server, and get a token of their own that
 * can be revoked without affecting the others. Saved in `devices.json` in the data folder; tokens only as hashes.
 */
export class DeviceStore {
  private devices: StoredDevice[];
  private pairings: LivePairing[] = [];
  private readonly file: string;

  constructor(
    dataDir: string,
    private readonly now: () => number = Date.now,
  ) {
    this.file = join(dataDir, 'devices.json');
    this.devices = this.load();
  }

  list(): Device[] {
    return this.devices.map(({tokenHash: _, ...d}) => d);
  }

  /** A new code and secret that pair one device within `PAIRING_MS`. */
  newPairingCode(): Pairing {
    const pairing: Pairing = {
      code: String(randomInt(0, 1_000_000)).padStart(6, '0'),
      secret: randomBytes(32).toString('base64url'),
      expiresAt: this.now() + PAIRING_MS,
    };

    this.pairings = [...this.live(), {...pairing, triesLeft: MAX_WRONG_TRIES}];

    return pairing;
  }

  /** Drops every pairing not used yet. */
  cancelPairings(): void {
    this.pairings = [];
  }

  /**
   * Spends a pairing, by its code or its secret, on a device and returns the device's token; undefined when it's wrong,
   * expired, or a code that was guessed at too often.
   */
  pair(
    given: string,
    name: string,
  ): {device: Device; token: string} | undefined {
    const asked = given.trim();
    const live = this.live();
    const match = live.find(
      p =>
        sameText(p.secret, asked) ||
        (p.triesLeft > 0 && sameText(p.code, asked)),
    );

    if (!match) {
      for (const p of live) p.triesLeft--;

      return undefined;
    }

    this.pairings = live.filter(p => p !== match);

    const token = randomBytes(32).toString('base64url');
    const device: StoredDevice = {
      id: randomBytes(8).toString('hex'),
      name: name.trim().slice(0, 80) || 'Device',
      pairedAt: this.now(),
      lastSeenAt: null,
      tokenHash: hash(token),
    };

    this.devices.push(device);
    this.save();
    const {tokenHash: _, ...shown} = device;

    return {device: shown, token};
  }

  /** The device a token belongs to, noting it was seen; undefined for unknown or revoked tokens. */
  authenticate(token: string | undefined): Device | undefined {
    if (!token) return undefined;
    const digest = hash(token);
    const device = this.devices.find(d => sameHash(d.tokenHash, digest));
    if (!device) return undefined;

    // Saved at most once a minute: every call authenticates.
    if (!device.lastSeenAt || this.now() - device.lastSeenAt > 60_000) {
      device.lastSeenAt = this.now();
      this.save();
    }

    const {tokenHash: _, ...shown} = device;

    return shown;
  }

  /** Whether a device with this id was paired and is now revoked. */
  revoke(id: string): boolean {
    const before = this.devices.length;
    this.devices = this.devices.filter(d => d.id !== id);
    if (this.devices.length === before) return false;
    this.save();

    return true;
  }

  private live(): LivePairing[] {
    return this.pairings.filter(p => p.expiresAt > this.now());
  }

  private load(): StoredDevice[] {
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8')) as {
        devices?: StoredDevice[];
      };

      return Array.isArray(data.devices) ? data.devices : [];
    } catch {
      return [];
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), {recursive: true});
    const tmp = `${this.file}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify({version: 1, devices: this.devices}, null, 2),
      {mode: 0o600},
    );

    renameSync(tmp, this.file);
  }
}
