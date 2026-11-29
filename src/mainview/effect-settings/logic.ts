export { formatImportNotice as formatImportStatus } from '@mcp-gateway/mainview/effect-app/logic';

export interface SavedGatewaySnapshot {
  readonly host: string;
  readonly port: number;
  readonly allowedPeers: readonly string[] | null;
  readonly token: string | null;
  readonly tokenRef: string | null;
  readonly launchAtLogin: boolean;
  readonly autoStart: boolean;
  readonly keepAwake: boolean;
}

export interface SettingsDrafts {
  readonly hostInput: string;
  readonly portInput: string;
  readonly peersText: string;
  readonly tokenInput: string;
}

/**
 * Comma-separated field text as a list of ranges. A blank field removes the property; text
 * with no ranges, such as ", ,", stays an empty list so saving reports it instead of
 * silently dropping the restriction.
 */
export const parsePeerList = (text: string): string[] | undefined => {
  const entries = text
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return text.trim() ? entries : undefined;
};

export const formatPortDraft = (port: number): string => (port === 0 ? '' : String(port));

export const formatPeersDraft = (allowedPeers: readonly string[] | null | undefined): string =>
  allowedPeers ? allowedPeers.join(', ') : '';

export const draftsFromSavedConfig = (saved: SavedGatewaySnapshot | null): SettingsDrafts => ({
  hostInput: saved?.host ?? '',
  portInput: saved ? formatPortDraft(saved.port) : '',
  peersText: formatPeersDraft(saved?.allowedPeers),
  tokenInput: saved?.token ?? '',
});

export const computeHostPatch = (
  hostInput: string,
  saved: SavedGatewaySnapshot | null,
  locked: boolean,
): string | null => (!saved || locked || hostInput === saved.host ? null : hostInput);

export const computePortPatch = (
  portInput: string,
  saved: SavedGatewaySnapshot | null,
  locked: boolean,
): number | null => {
  if (!saved || locked) return null;
  const nextPort = portInput.trim() === '' ? 0 : Number(portInput);
  return Number.isNaN(nextPort) || nextPort === saved.port ? null : nextPort;
};

export const computePeersPatch = (
  peersText: string,
  saved: SavedGatewaySnapshot | null,
  locked: boolean,
): { readonly allowedPeers: readonly string[] | null } | null => {
  if (!saved || locked) return null;
  const nextPeers = parsePeerList(peersText);
  const currentPeers = saved.allowedPeers ?? undefined;
  return JSON.stringify(nextPeers) === JSON.stringify(currentPeers)
    ? null
    : { allowedPeers: nextPeers ?? null };
};

export const computeTokenPatch = (
  tokenInput: string,
  saved: SavedGatewaySnapshot | null,
  locked: boolean,
): string | null => (!saved || locked || tokenInput === (saved.token ?? '') ? null : tokenInput);
