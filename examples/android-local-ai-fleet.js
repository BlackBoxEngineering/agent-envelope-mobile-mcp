const modelId = process.env.AE_LOCAL_AI_MODEL?.trim() || process.env.AE_AI_MODEL?.trim();
if (!modelId) throw new Error('AE_LOCAL_AI_MODEL or AE_AI_MODEL is required for local-AI fleet acceptance');

process.env.AE_AI_PROVIDER = 'local';
process.env.AE_FLEET_AI_ENABLED = 'true';

await import('./android-fleet-dispatch.js');
