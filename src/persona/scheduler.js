import { createHash } from 'node:crypto';

import { validatePersonaProfile } from './profile.js';

function unitSample(parts) {
  const digest = createHash('sha256').update(JSON.stringify(parts)).digest();
  return digest.readUInt32BE(0) / 0x1_0000_0000;
}

function weightedIntent(weights, allowedIntents, sample) {
  const allowed = new Set(allowedIntents);
  const choices = Object.entries(weights).filter(([intent]) => allowed.has(intent));
  if (!choices.length) throw new Error('persona has no activity compatible with the available intents');
  const total = choices.reduce((sum, [, weight]) => sum + weight, 0);
  let cursor = sample * total;
  for (const [intent, weight] of choices) {
    cursor -= weight;
    if (cursor < 0) return intent;
  }
  return choices.at(-1)[0];
}

export class SeededPersonaScheduler {
  planNext({ profile, seed, campaignId, deviceId, sequence, previousAt, allowedIntents }) {
    const checked = validatePersonaProfile(profile);
    if (typeof seed !== 'string' || !seed) throw new Error('persona seed is required');
    if (!campaignId?.trim() || !deviceId?.trim()) throw new Error('campaignId and deviceId are required');
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('persona sequence must be a non-negative safe integer');
    if (!Array.isArray(allowedIntents) || !allowedIntents.length) throw new Error('at least one allowed intent is required');
    const previousTime = new Date(previousAt).getTime();
    if (!Number.isFinite(previousTime)) throw new Error('previousAt must be a valid date');

    const context = [checked.personaId, seed, campaignId, deviceId, sequence];
    const intent = weightedIntent(checked.activityWeights, allowedIntents, unitSample([...context, 'intent']));
    const timing = checked.timing.interActionDelayMs;
    const timingSample = (unitSample([...context, 'delay-a']) + unitSample([...context, 'delay-b'])) / 2;
    const delayMs = Math.round(timing.min + timingSample * (timing.max - timing.min));
    const typing = checked.behaviour.typingCadenceWpm;
    const typingWpm = Math.round(typing.min + unitSample([...context, 'typing']) * (typing.max - typing.min));
    const interrupted = unitSample([...context, 'interrupt']) < checked.behaviour.interruptionProbability;
    const correctionExpected = unitSample([...context, 'correction']) < checked.behaviour.correctionProbability;

    return {
      type: 'agentenvelope.mobilePersonaSchedule',
      version: 1,
      personaId: checked.personaId,
      personaVersion: checked.version,
      seedHash: `sha256:${createHash('sha256').update(seed).digest('hex')}`,
      campaignId,
      deviceId,
      sequence,
      preferredIntent: intent,
      scheduledAt: new Date(previousTime + delayMs).toISOString(),
      sampledDelayMs: delayMs,
      typingWpm,
      interrupted,
      correctionExpected,
    };
  }
}
