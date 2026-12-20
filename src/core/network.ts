import { networkInterfaces } from 'node:os';

import { failure } from '@mcp-gateway/core/errors';
import {
  inIpv4Range,
  ipv4Number,
  isLocalIpv4,
  isSharedIpv4,
  parseIpv4Range,
} from '@mcp-gateway/core/ipv4';
import type { InterfaceChoice, NetworkKind } from '@mcp-gateway/shared/types';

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

const authorityHost = (listenHost: string) =>
  listenHost.includes(':') && !listenHost.startsWith('[') ? `[${listenHost}]` : listenHost;

export const validateHostHeader = (
  hostHeader: string | undefined,
  listenHost: string,
  listenPort: number,
) => {
  if (!hostHeader) return false;
  const bracketed = authorityHost(listenHost);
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
) => {
  if (originHeader === undefined) return true;
  if (!originHeader.startsWith('http://')) return false;
  const bracketed = authorityHost(listenHost);
  const hostPart = originHeader.slice('http://'.length);
  const expectedHost = listenPort === 80 ? bracketed : `${bracketed}:${listenPort}`;
  return bracketed.startsWith('[')
    ? hostPart.toLowerCase() === expectedHost.toLowerCase()
    : hostPart === expectedHost;
};
