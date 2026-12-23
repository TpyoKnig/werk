import {networkInterfaces} from 'node:os';

import type {MobileAddress} from '@n8n-werk/protocol/host-api/ipc';

export const LOOPBACK = '127.0.0.1';

/** Interfaces of virtual machines and containers, which no phone is on. */
const VIRTUAL = /^(?:docker|br-|bridge|veth|virbr|vmnet|vboxnet)/;

/** What kind of private network an IPv4 address is on; null for public and link-local ones. */
export function privateKind(address: string): MobileAddress['kind'] | null {
  const [a = 0, b = 0] = address.split('.').map(Number);
  // Tailscale hands out addresses from the carrier-grade NAT range, 100.64.0.0/10.
  if (a === 100 && b >= 64 && b <= 127) return 'tailscale';
  if (a === 10) return 'network';
  if (a === 172 && b >= 16 && b <= 31) return 'network';
  if (a === 192 && b === 168) return 'network';

  return null;
}

/** This computer's addresses on private networks, Tailscale's first. Public ones are left out: they aren't offered. */
export function privateAddresses(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): MobileAddress[] {
  const found: MobileAddress[] = [];

  for (const [name, entries] of Object.entries(interfaces)) {
    if (VIRTUAL.test(name)) continue;

    for (const {address, family, internal} of entries ?? []) {
      const kind = family === 'IPv4' && !internal ? privateKind(address) : null;
      if (kind) found.push({address, kind, name});
    }
  }

  return found.toSorted(
    (a, b) => Number(b.kind === 'tailscale') - Number(a.kind === 'tailscale'),
  );
}
