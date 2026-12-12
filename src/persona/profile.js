import { readFile } from 'node:fs/promises';

function finiteRange(value, label) {
  if (!value || !Number.isFinite(value.min) || !Number.isFinite(value.max) || value.min < 0 || value.max < value.min) {
    throw new Error(`${label} must contain finite min and max values`);
  }
}

export function validatePersonaProfile(profile) {
  if (profile?.type !== 'agentenvelope.mobilePersona' || profile.version !== 1) {
    throw new Error('persona profile has an unsupported format');
  }
  if (typeof profile.personaId !== 'string' || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(profile.personaId)) {
    throw new Error('personaId is invalid');
  }
  if (typeof profile.displayName !== 'string' || !profile.displayName.trim()) throw new Error('persona displayName is required');
  const weights = Object.entries(profile.activityWeights ?? {});
  if (!weights.length || weights.some(([intent, weight]) => !/^[a-z][a-z0-9_]{1,63}$/.test(intent) || !Number.isFinite(weight) || weight <= 0)) {
    throw new Error('persona activityWeights are invalid');
  }
  finiteRange(profile.timing?.interActionDelayMs, 'interActionDelayMs');
  finiteRange(profile.timing?.sessionDurationMs, 'sessionDurationMs');
  if (!Number.isSafeInteger(profile.timing?.maxStartLatenessMs) || profile.timing.maxStartLatenessMs < 1) {
    throw new Error('maxStartLatenessMs must be a positive safe integer');
  }
  finiteRange(profile.behaviour?.typingCadenceWpm, 'typingCadenceWpm');
  for (const name of ['correctionProbability', 'interruptionProbability']) {
    const value = profile.behaviour?.[name];
    if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error(`${name} must be between zero and one`);
  }
  return structuredClone(profile);
}

export async function loadPersonaProfile(path) {
  if (!path?.trim()) throw new Error('persona profile path is required');
  const profile = JSON.parse(await readFile(path, 'utf8'));
  return validatePersonaProfile(profile);
}
