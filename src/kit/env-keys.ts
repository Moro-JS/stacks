import { isIP } from 'node:net';

// Env keys the kit owns: every module's `ctx.env` contains them without declaring them.
export interface KitEnvKey {
  default: string;
  description: string;
}

export const KIT_ENV_KEYS: Readonly<Record<string, KitEnvKey>> = {
  APP_URL: {
    default: 'http://localhost:3100',
    description: 'Public origin of the project (absolute http or https URL), used for links',
  },
};

/**
 * Env keys the host (the generated entry files and the chart) reads itself, as opposed to the keys
 * modules declare. The CLI's env and chart generators take their defaults from here.
 */
export const HOST_ENV_KEYS: Readonly<Record<string, KitEnvKey>> = {
  PORT: { default: '3000', description: 'Port the api and realtime processes listen on' },
  HEALTH_PORT: { default: '3001', description: 'Port a worker serves its health routes on' },
  LOG_LEVEL: { default: 'info', description: 'Log verbosity' },
  TRUST_PROXY: {
    default: 'false',
    description:
      'Which proxies in front of the app are believed about the client address: a number of hops (1 behind one ingress, 2 behind a CDN and an ingress) or a comma-separated list of proxy addresses or CIDR ranges. "true" is refused because any client could forge the address; the default is none.',
  },
  API_INTERNAL_URL: {
    default: 'http://localhost:3000',
    description: 'Where the web app reaches the api for server rendering',
  },
  SHUTDOWN_DELAY_MS: {
    default: '0',
    description:
      'Milliseconds an api or realtime process keeps serving after a stop signal, so the ingress stops routing to it first',
  },
  SHUTDOWN_DRAIN_MS: {
    default: '10000',
    description:
      'Milliseconds allowed for requests in flight (and, in a worker, running jobs) to finish before shutdown gives up',
  },
};

/** One entry of a TRUST_PROXY list: an IP address, a CIDR range, or a named private range. */
function validTrustEntry(entry: string): boolean {
  if (['loopback', 'linklocal', 'uniquelocal'].includes(entry.toLowerCase())) return true;
  const slash = entry.indexOf('/');
  const address = slash === -1 ? entry : entry.slice(0, slash);
  const family = isIP(address);
  if (family === 0) return false;
  if (slash === -1) return true;
  const bits = entry.slice(slash + 1);
  return /^\d{1,3}$/.test(bits) && Number(bits) <= (family === 6 ? 128 : 32);
}

/**
 * Reads `TRUST_PROXY` into what the framework's `server.trustProxy` takes: `false` (the
 * default), a hop count as a number, or a list of addresses and CIDR ranges as an array.
 * `true` is refused: it trusts every hop, so any client could choose its own address.
 */
export function parseTrustProxy(raw: string | undefined): false | number | string[] {
  const value = (raw ?? '').trim();
  if (value === '' || value === '0' || value.toLowerCase() === 'false') return false;
  if (value.toLowerCase() === 'true') {
    throw new Error(
      "env TRUST_PROXY=true is refused: it trusts every hop, so any client can forge its own address with an X-Forwarded-For header. Set 1 behind one ingress, 2 behind a CDN and an ingress, or the proxies' address ranges (for example 10.0.0.0/8,fd00::/8)"
    );
  }
  if (/^\d+$/.test(value)) return Number(value);
  const entries = value.split(',').map(e => e.trim());
  const bad = entries.find(e => e === '' || !validTrustEntry(e));
  if (bad !== undefined) {
    throw new Error(
      `env TRUST_PROXY must be false, a number of proxy hops, or a comma-separated list of IP addresses or CIDR ranges; got "${raw}"${bad ? ` ("${bad}" is not valid)` : ''}`
    );
  }
  return entries;
}

/** Validates and normalises a kit-level value; returns an error message or the clean value. */
export function normaliseKitEnv(key: string, value: string): { value: string } | { error: string } {
  if (key === 'APP_URL') {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return { error: `env ${key} must be an absolute http(s) URL, got "${value}"` };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { error: `env ${key} must be an absolute http(s) URL, got "${value}"` };
    }
    return { value: value.replace(/\/+$/, '') };
  }
  return { value };
}
