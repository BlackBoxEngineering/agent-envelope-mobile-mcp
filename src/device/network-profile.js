import { isIP } from 'node:net';

const PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SSID = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,31}$/;
const HOSTNAME = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const ALLOWED_KEYS = new Set(['networkId', 'transport', 'ssid', 'provisioning', 'security', 'reachabilityHost', 'connectionTimeoutMs']);

export function validateNetworkProfile(value, expectedId = value?.networkId) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('network profile must be an object');
  const unknownKey = Object.keys(value).find((key) => !ALLOWED_KEYS.has(key));
  if (unknownKey) throw new Error(`network profile field is not allowed: ${unknownKey}`);
  const networkId = expectedId ?? value.networkId;
  if (typeof networkId !== 'string' || !PROFILE_ID.test(networkId)) throw new Error('network profile id is invalid');
  if (value.networkId !== undefined && value.networkId !== networkId) throw new Error('network profile id does not match its allowlist key');
  if (value.transport !== 'wifi') throw new Error('network profile transport must be wifi');
  if (typeof value.ssid !== 'string' || !SSID.test(value.ssid)) throw new Error('network profile SSID is invalid');
  const provisioning = value.provisioning ?? 'existing';
  if (!['existing', 'open'].includes(provisioning)) throw new Error('network profile provisioning must be existing or open');
  const security = value.security ?? 'open';
  if (!['open', 'provisioned'].includes(security)) throw new Error('network credentials must be provisioned outside the profile');
  if (provisioning === 'open' && security !== 'open') throw new Error('open provisioning requires open network security');
  const reachabilityHost = value.reachabilityHost;
  if (typeof reachabilityHost !== 'string' || (!isIP(reachabilityHost) && !HOSTNAME.test(reachabilityHost))) {
    throw new Error('network reachability host is invalid');
  }
  const connectionTimeoutMs = value.connectionTimeoutMs ?? 20_000;
  if (!Number.isSafeInteger(connectionTimeoutMs) || connectionTimeoutMs < 1_000 || connectionTimeoutMs > 120_000) {
    throw new Error('network connection timeout must be between 1000 and 120000 milliseconds');
  }
  return { networkId, transport: 'wifi', ssid: value.ssid, provisioning, security, reachabilityHost, connectionTimeoutMs };
}
