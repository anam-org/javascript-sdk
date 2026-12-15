import { EgressOptions } from '../types/coreApi/EgressOptions';

/**
 * Returns an error message when the egress options are invalid. The API
 * validates them again; these checks fail fast on the client.
 */
export function validateEgressOptions(
  egress: unknown,
  usesSessionToken: boolean,
): string | undefined {
  if (egress === undefined) {
    return undefined;
  }
  if (usesSessionToken) {
    return 'Egress cannot be set on a client created with a session token. Set sessionOptions.egress when you create the session token, then call connect().';
  }
  if (egress === null || typeof egress !== 'object') {
    return 'Egress options must be an object';
  }
  const { mode, whip } = egress as { mode?: unknown; whip?: unknown };
  if (mode !== 'whip') {
    return `Unsupported egress mode: ${String(mode)}`;
  }
  if (whip === null || typeof whip !== 'object') {
    return 'Egress mode "whip" requires egress.whip.url';
  }
  const { url, token } = whip as { url?: unknown; token?: unknown };
  if (typeof url !== 'string') {
    return 'Egress mode "whip" requires egress.whip.url';
  }
  if (parseUrl(url)?.protocol !== 'https:') {
    return 'egress.whip.url must be an https:// URL';
  }
  if (token !== undefined && typeof token !== 'string') {
    return 'egress.whip.token must be a string';
  }
  return undefined;
}

/**
 * The egress block for the session-token request: the URL trimmed, and an
 * empty token left out because the API rejects it.
 */
export function egressRequestOptions(egress: EgressOptions): EgressOptions {
  const token = egress.whip.token?.trim();
  return {
    mode: 'whip',
    whip: { url: egress.whip.url.trim(), ...(token ? { token } : {}) },
  };
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value.trim());
  } catch {
    return undefined;
  }
}
