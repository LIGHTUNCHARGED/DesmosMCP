import { isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import type { OAuthConfig } from './oauth.js';

export const DEVELOPMENT_KEY = 'dcb31709b452b1cf9dc26972add0fda6';
export type RemoteConfig = ReturnType<typeof remoteConfig>;

export function remoteConfig(env: NodeJS.ProcessEnv = process.env, argv: string[] = []) {
  if (argv.length && (argv.length !== 2 || argv[0] !== '--port'))
    throw new Error('Usage: desmos-mcp serve [--port 3000]');
  const required = (key: string) => {
    const value = env[key];
    if (!value?.trim() || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value))
      throw new Error('Missing or invalid ' + key);
    return value;
  };
  const num = (key: string, fallback: number, max: number, min = 1, raw = env[key]) => {
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max)
      throw new Error('Invalid ' + key);
    return n;
  };
  const https = (key: string, originOnly = false) => {
    const value = required(key);
    let u: URL;
    try {
      u = new URL(value);
    } catch {
      throw new Error('Invalid ' + key);
    }
    if (
      u.protocol !== 'https:' ||
      u.username ||
      u.password ||
      u.hash ||
      u.search ||
      (originOnly && u.origin !== value)
    )
      throw new Error('Invalid HTTPS URL for ' + key);
    return value;
  };
  const mode = env.DESMOS_REMOTE_MODE;
  if (mode !== undefined && !['development', 'hosted'].includes(mode))
    throw new Error('Invalid DESMOS_REMOTE_MODE');
  const dev = mode !== 'hosted';
  const host = env.DESMOS_REMOTE_HOST ?? '127.0.0.1';
  if (!['127.0.0.1', '0.0.0.0'].includes(host)) throw new Error('Invalid DESMOS_REMOTE_HOST');
  const port = num('DESMOS_REMOTE_PORT', 3000, 65535, dev ? 0 : 1, argv[1] ?? env.DESMOS_REMOTE_PORT);
  let auth: OAuthConfig | undefined;
  let directory: string | undefined;
  let apiKey = env.DESMOS_API_KEY || DEVELOPMENT_KEY;
  let allowedOrigins: string[] = [];
  if (dev) {
    if (
      host !== '127.0.0.1' ||
      env.NODE_ENV === 'production' ||
      Object.keys(env).some(
        (k) =>
          k.startsWith('DESMOS_OAUTH_') ||
          [
            'DESMOS_REMOTE_DATA_DIR',
            'DESMOS_PUBLIC_ORIGIN',
            'DESMOS_ALLOWED_ORIGINS',
            'DESMOS_HOSTING_APPROVED',
          ].includes(k),
      )
    )
      throw new Error(
        'Development serve requires loopback and temporary data. Configure DESMOS_REMOTE_MODE=hosted for a persistent gateway.',
      );
  } else {
    const origin = https('DESMOS_PUBLIC_ORIGIN', true);
    const audience = required('DESMOS_OAUTH_AUDIENCE');
    if (audience !== origin + '/mcp')
      throw new Error('DESMOS_OAUTH_AUDIENCE must match the canonical /mcp URL');
    auth = {
      origin,
      audience,
      issuer: https('DESMOS_OAUTH_ISSUER'),
      jwksUri: https('DESMOS_OAUTH_JWKS_URI'),
      clientId: required('DESMOS_OAUTH_CLIENT_ID'),
      clientSecret: required('DESMOS_OAUTH_CLIENT_SECRET'),
      introspectionUri: env.DESMOS_OAUTH_INTROSPECTION_URI
        ? https('DESMOS_OAUTH_INTROSPECTION_URI')
        : undefined,
    };
    if (env.DESMOS_ALLOWED_ORIGINS)
      allowedOrigins = env.DESMOS_ALLOWED_ORIGINS.split(',').map((s) => {
        let url: URL;
        try {
          url = new URL(s);
        } catch {
          throw new Error('Invalid DESMOS_ALLOWED_ORIGINS');
        }
        if (url.protocol !== 'https:' || url.origin !== s)
          throw new Error('Only exact HTTPS origins are allowed');
        return s;
      });
    directory = required('DESMOS_REMOTE_DATA_DIR');
    if (
      !isAbsolute(directory) ||
      resolve(directory) === resolve(env.DESMOS_WORKSPACE || homedir() + '/.desmos-mcp') ||
      resolve(directory) === resolve(homedir() + '/.desmos-mcp')
    )
      throw new Error('Choose a dedicated absolute remote data directory');
    apiKey = required('DESMOS_API_KEY');
    if (apiKey === DEVELOPMENT_KEY || env.DESMOS_HOSTING_APPROVED !== 'yes')
      throw new Error(
        'Hosted operation requires an issued key and explicit Desmos integration approval',
      );
  }
  const project = env.DESMOS_REMOTE_PROJECT ?? 'default';
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(project)) throw new Error('Invalid DESMOS_REMOTE_PROJECT');
  return {
    // Creation persists first. Production also hydrates the server calculator
    // before returning, while the offline development CLI can start lazily.
    prewarm: !dev,
    dev,
    host,
    port,
    directory,
    apiKey,
    auth,
    project,
    allowedOrigins,
    maxWorkspaces: num('DESMOS_REMOTE_MAX_WORKSPACES', 4, 32),
    maxGraphs: num('DESMOS_REMOTE_MAX_ACTIVE_GRAPHS', 2, 6),
    storedGraphs: num('DESMOS_REMOTE_MAX_STORED_GRAPHS', 100, 500),
    maxBytes: num('DESMOS_REMOTE_STORAGE_MIB', 128, 4096) * 1024 * 1024,
    idleMs: num('DESMOS_REMOTE_IDLE_SECONDS', 600, 86400) * 1000,
    rpm: num('DESMOS_REMOTE_RPM', 120, 10000),
    concurrency: num('DESMOS_REMOTE_CONCURRENCY', 16, 128),
    deadline: num('DESMOS_REMOTE_TIMEOUT_SECONDS', 60, 180) * 1000,
  };
}
