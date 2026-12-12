const PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PACKAGE_NAME = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
const INTENT_ACTION = /^[a-zA-Z][a-zA-Z0-9_.]{2,255}$/;
const ALLOWED_KEYS = new Set(['exitNodeId', 'mode', 'packageName', 'connectAction', 'settleTimeoutMs']);

export function validateVpnProfile(value, expectedId = value?.exitNodeId) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('VPN exit profile must be an object');
  const unknownKey = Object.keys(value).find((key) => !ALLOWED_KEYS.has(key));
  if (unknownKey) throw new Error(`VPN exit profile field is not allowed: ${unknownKey}`);
  const exitNodeId = expectedId ?? value.exitNodeId;
  if (typeof exitNodeId !== 'string' || !PROFILE_ID.test(exitNodeId)) throw new Error('VPN exit profile id is invalid');
  if (value.exitNodeId !== undefined && value.exitNodeId !== exitNodeId) throw new Error('VPN exit profile id does not match its allowlist key');
  const mode = value.mode;
  if (!['direct', 'android-app'].includes(mode)) throw new Error('VPN exit mode must be direct or android-app');
  const settleTimeoutMs = value.settleTimeoutMs ?? 20_000;
  if (!Number.isSafeInteger(settleTimeoutMs) || settleTimeoutMs < 1_000 || settleTimeoutMs > 120_000) {
    throw new Error('VPN settle timeout must be between 1000 and 120000 milliseconds');
  }
  if (mode === 'direct') {
    if (value.packageName !== undefined || value.connectAction !== undefined) {
      throw new Error('direct exit profiles cannot contain VPN application controls');
    }
    return { exitNodeId, mode, settleTimeoutMs };
  }
  if (typeof value.packageName !== 'string' || !PACKAGE_NAME.test(value.packageName)) throw new Error('VPN package name is invalid');
  if (typeof value.connectAction !== 'string' || !INTENT_ACTION.test(value.connectAction)) throw new Error('VPN connect action is invalid');
  return { exitNodeId, mode, packageName: value.packageName, connectAction: value.connectAction, settleTimeoutMs };
}
