import {existsSync} from 'node:fs';
import type {Server} from 'node:http';
import {join} from 'node:path';

import type {
  MobileAccessState,
  MobileAccessUpdate,
  MobileAddress,
  MobilePairing,
} from '@n8n-werk/protocol/host-api/ipc';
import type {TelemetryClient} from '@n8n-werk/telemetry';
import {z} from 'zod';

import {writeFileAtomic} from '../stores/durable-file';
import {readJsonFile} from '../stores/json-file';
import {deviceGate} from './device-gate';
import {DeviceStore} from './devices';
import {createHttpServer, type Reached} from './http-server';
import {LOOPBACK, privateAddresses} from './network-addresses';

/** What's saved, in the data folder: it belongs to this computer, not to the account. */
const Saved = z.object({
  enabled: z.boolean().catch(false),
  port: z.number().int().min(1024).max(65_535).catch(4820),
  address: z.ipv4().catch(LOOPBACK),
  publicUrl: z.string().nullable().catch(null),
});

type Saved = z.infer<typeof Saved>;

/** How often it tries again when its address or port isn't free, e.g. until Tailscale has connected after a restart. */
const RETRY_MS = 10_000;

export interface MobileAccessOptions {
  dataDir: string;
  /** The built web client. */
  webDir: string;
  /** The host phones reach. */
  host: Reached;
  onChange(state: MobileAccessState): void;
  telemetry?: TelemetryClient;
  /** For tests. */
  addresses?: () => MobileAddress[];
  retryMs?: number;
}

/**
 * Serves the desktop app's host to phones on a private network, when the user turns it on: the web client's files, and
 * the same calls and pushes as a window, for paired devices only. It listens on this computer or on one private
 * address, never on all of them, so joining another network doesn't open it there.
 */
export class MobileAccess {
  private saved: Saved;
  private server: Server | undefined;
  private status: MobileAccessState['status'] = 'off';
  private error: string | undefined;
  private retry: NodeJS.Timeout | undefined;
  private closed = false;
  /** Starts and stops run one after another; each start checks it's still the latest wish. */
  private turn: Promise<void> = Promise.resolve();
  private readonly devices: DeviceStore;
  private readonly addresses: () => MobileAddress[];
  private readonly file: string;

  constructor(private readonly options: MobileAccessOptions) {
    this.file = join(options.dataDir, 'mobile-access.json');
    this.saved = readJsonFile(this.file, () => Saved.parse({}), {
      parse: raw => Saved.parse(raw),
    });

    this.devices = new DeviceStore(options.dataDir);
    this.addresses = options.addresses ?? privateAddresses;
  }

  get state(): MobileAccessState {
    const {enabled, port, address, publicUrl} = this.saved;

    return {
      available: this.available,
      enabled,
      status: this.status,
      ...(this.error && {error: this.error}),
      port,
      address,
      publicUrl,
      url:
        publicUrl ??
        (address === LOOPBACK ? null : `http://${address}:${port}`),
      addresses: this.addresses(),
      devices: this.devices.list(),
    };
  }

  /** Starts listening if it was left on. */
  start(): Promise<void> {
    return this.restart();
  }

  async set(update: MobileAccessUpdate): Promise<MobileAccessState> {
    const {address} = update;

    if (
      address !== undefined &&
      address !== LOOPBACK &&
      address !== this.saved.address &&
      !this.addresses().some(a => a.address === address)
    )
      throw new Error(
        `${address} isn't one of this computer's private network addresses.`,
      );
    if (update.enabled && !this.available)
      throw new Error("This build doesn't include the mobile app.");

    const before = this.saved;
    const next: Saved = {
      ...before,
      ...Object.fromEntries(
        Object.entries(update).filter(([, value]) => value !== undefined),
      ),
      ...(update.publicUrl && {publicUrl: new URL(update.publicUrl).origin}),
    };

    // Saved first: if that fails nothing has changed, so trying again still sees what to change.
    writeFileAtomic(this.file, JSON.stringify(next, null, 2));
    this.saved = next;

    if (
      next.enabled !== before.enabled ||
      next.port !== before.port ||
      next.address !== before.address
    )
      await this.restart();
    else this.changed();

    return this.state;
  }

  pair(): MobilePairing {
    if (this.status !== 'on') throw new Error('Mobile access is not running.');
    this.devices.cancelPairings();
    const {code, secret, expiresAt} = this.devices.newPairingCode();
    const {url} = this.state;

    // After the #, so the secret stays in the browser: it's in no request, log or referrer.
    return {link: url && `${url}/#pair=${secret}`, code, expiresAt};
  }

  stopPairing(): void {
    this.devices.cancelPairings();
  }

  revoke(id: string): MobileAccessState {
    this.devices.revoke(id);
    // Streams only check their token now and then; the devices still paired reconnect on their own.
    this.server?.closeAllConnections();
    this.changed();

    return this.state;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.restart();
  }

  private get available(): boolean {
    return existsSync(join(this.options.webDir, 'web.html'));
  }

  private changed(): void {
    if (!this.closed) this.options.onChange(this.state);
  }

  private report(status: MobileAccessState['status'], error?: string): void {
    this.status = status;
    this.error = error;
    this.changed();
  }

  private restart(): Promise<void> {
    clearTimeout(this.retry);
    this.turn = this.turn.then(async () => {
      await this.stop();
      if (this.closed || !this.saved.enabled) return this.report('off');
      if (!this.available)
        return this.report(
          'error',
          "This build doesn't include the mobile app.",
        );
      await this.listen();
    });

    return this.turn;
  }

  private async stop(): Promise<void> {
    const {server} = this;
    this.server = undefined;
    this.devices.cancelPairings();
    if (!server) return;
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }

  private async listen(): Promise<void> {
    const {port, address} = this.saved;
    const {host, webDir, telemetry} = this.options;
    // A retry keeps showing why it isn't up instead of flickering back to "starting".
    if (this.status !== 'error') this.report('starting');

    const server = createHttpServer({
      gate: deviceGate(this.devices, host, {
        desktop: true,
        onPaired: () => this.changed(),
      }),
      webDir,
      telemetry,
    });

    const failure = await new Promise<NodeJS.ErrnoException | undefined>(
      resolve => {
        server.once('error', resolve);
        server.listen(port, address, () => {
          server.off('error', resolve);
          resolve(undefined);
        });
      },
    );

    if (!failure) {
      server.on('error', err => console.error('Mobile access failed:', err));
      this.server = server;

      return this.report('on');
    }

    const {code} = failure;
    this.report('error', whyNot(code, port, address) ?? failure.message);
    if (code !== 'EADDRINUSE' && code !== 'EADDRNOTAVAIL') return;
    this.retry = setTimeout(
      () => void this.restart(),
      this.options.retryMs ?? RETRY_MS,
    );

    this.retry.unref();
  }
}

function whyNot(
  code: string | undefined,
  port: number,
  address: string,
): string | undefined {
  if (code === 'EADDRINUSE')
    return `Port ${port} is in use by another app. Choose another one.`;
  if (code === 'EADDRNOTAVAIL')
    return `This computer isn't on the network with address ${address} right now. It starts once it is, or choose another address.`;

  return undefined;
}
