import { lookup } from 'node:dns/promises';
import { networkInterfaces } from 'node:os';

import { isHttpServer } from '@mcp-gateway/core/config';
import { failure, GatewayError } from '@mcp-gateway/core/errors';
import {
  inIpv4Range,
  ipv4Number,
  isLocalIpv4,
  isSharedIpv4,
  parseIpv4Range,
} from '@mcp-gateway/core/ipv4';
import type { GatewayConfig, InterfaceChoice, NetworkKind } from '@mcp-gateway/shared/types';

export type CompiledPeerRange = NonNullable<ReturnType<typeof parseIpv4Range>>;

export const compileAllowedPeers = (allowedPeers?: readonly string[]) =>
  allowedPeers?.flatMap((text) => parseIpv4Range(text) ?? []);

const isLoopback = (address: string) =>
  address === '::1' || (ipv4Number(address) ?? 0) >>> 24 === 127;

const networkKind = (name: string, address: string): NetworkKind => {
  if (isLoopback(address)) return 'loopback';
  if (!name.startsWith('utun')) return 'lan';
  const value = ipv4Number(address);
  return value !== null && isSharedIpv4(value) ? 'tailscale' : 'tunnel';
};

export const interfaceChoices = () =>
  Object.entries(networkInterfaces()).flatMap(([name, entries]) =>
    (entries ?? []).flatMap(({ family, address, netmask }) => {
      const v4 = family === 'IPv4' ? ipv4Number(address) : null;
      return v4 !== null && (isLocalIpv4(v4) || v4 >>> 24 === 127)
        ? [{ name, address, netmask, kind: networkKind(name, address) }]
        : [];
    }),
  );

export const selectInterface = (host: string) => {
  const choice = interfaceChoices().find((entry) => entry.address === host);
  if (!choice)
    throw failure(
      'NetworkPolicy',
      'Select a currently assigned private, 100.64.0.0/10 or loopback IPv4 address.',
    );
  return choice;
};

export const peerAllowed = (
  peer: string,
  selected: InterfaceChoice,
  allowedPeers?: readonly (string | CompiledPeerRange)[],
) => {
  if (peer === '::1') return selected.kind === 'loopback';
  const value = ipv4Number(peer);
  if (value === null) return false;
  if (value >>> 24 === 127) return true;
  if (selected.kind === 'loopback' || !isLocalIpv4(value)) return false;
  if (allowedPeers) {
    return allowedPeers.some((entry) => {
      const range = typeof entry === 'string' ? parseIpv4Range(entry) : entry;
      return range !== null && inIpv4Range(value, range);
    });
  }
  const mask = ipv4Number(selected.netmask);
  const selectedAddress = ipv4Number(selected.address);
  return (
    mask !== null &&
    selectedAddress !== null &&
    (value & mask) >>> 0 === (selectedAddress & mask) >>> 0
  );
};

export const validateHostHeader = (
  hostHeader: string | undefined,
  listenHost: string,
  listenPort: number,
) => {
  if (!hostHeader) return false;
  const bracketed =
    listenHost.includes(':') && !listenHost.startsWith('[') ? `[${listenHost}]` : listenHost;
  const withPort = `${bracketed}:${listenPort}`;
  if (bracketed.startsWith('[')) {
    const lower = hostHeader.toLowerCase();
    return (
      lower === withPort.toLowerCase() || (listenPort === 80 && lower === bracketed.toLowerCase())
    );
  }
  return hostHeader === withPort || (listenPort === 80 && hostHeader === listenHost);
};

export const validateOriginHeader = (
  originHeader: string | undefined,
  listenHost: string,
  listenPort: number,
) =>
  originHeader === undefined ||
  originHeader ===
    (listenPort === 80 ? `http://${listenHost}` : `http://${listenHost}:${listenPort}`);

export const SELF_PROXY_DEADLINE_MS = 5_000;
export type SelfProxyOptions = { signal?: AbortSignal; deadline?: number };
export const isSelfProxyCancelled = (error: unknown) =>
  error instanceof GatewayError && error.code === 'Cancelled';

const cancelled = () =>
  failure('Cancelled', 'The self-proxy check was cancelled because the gateway is stopping.');
const timedOut = () =>
  failure('NetworkPolicy', 'An upstream address could not be checked before the deadline.');
const unchecked = () =>
  failure('NetworkPolicy', 'An upstream hostname could not be checked for self-proxy recursion.');

const boundedLookup = (
  work: Promise<readonly { address: string }[]>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
) =>
  new Promise<readonly { address: string }[]>((resolve, reject) => {
    let finished = false;
    const finish = (err: Error | null, addresses?: readonly { address: string }[]) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(addresses ?? []);
    };
    const onAbort = () => finish(cancelled());
    const timer = setTimeout(() => finish(timedOut()), timeoutMs);
    work.then(
      (addresses) => finish(null, addresses),
      () => finish(unchecked()),
    );
    if (signal?.aborted) return finish(cancelled());
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export const rejectSelfProxy = async (config: GatewayConfig, options: SelfProxyOptions = {}) => {
  const deadline = options.deadline ?? Date.now() + SELF_PROXY_DEADLINE_MS;
  const checkBudget = () => {
    if (options.signal?.aborted) throw cancelled();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timedOut();
    return remaining;
  };
  checkBudget();
  const hostIp = ipv4Number(config.gateway.host);
  const hostnames: string[] = [];
  for (const server of Object.values(config.mcpServers)) {
    if (server.disabled || !isHttpServer(server)) continue;
    const url = URL.parse(server.url);
    if (!url) throw unchecked();
    if (Number(url.port || (url.protocol === 'https:' ? 443 : 80)) === config.gateway.port)
      hostnames.push(url.hostname.replace(/^\[|\]$/g, ''));
  }
  for (const hostname of hostnames) {
    const remaining = checkBudget();
    let work: Promise<readonly { address: string }[]>;
    try {
      work = lookup(hostname, { all: true });
    } catch {
      throw unchecked();
    }
    const resolved = await boundedLookup(work, options.signal, remaining);
    checkBudget();
    if (resolved.length === 0) throw unchecked();
    if (
      resolved.some(({ address }) => {
        if (address === '::') return true;
        const ip = ipv4Number(address);
        return ip === 0 || (hostIp !== null ? ip === hostIp : address === config.gateway.host);
      })
    )
      throw failure('NetworkPolicy', 'An upstream must not point back to this gateway listener.');
  }
};
