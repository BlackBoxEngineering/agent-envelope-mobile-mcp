import { BedrockPersonaPlanner } from './bedrock-planner.js';
import { LocalPersonaPlanner } from './local-planner.js';
import { DeterministicPersonaPlanner, ResilientPersonaPlanner } from './planner.js';

export function createPersonaPlannerFromEnvironment(env = process.env) {
  const provider = env.AE_AI_PROVIDER?.trim().toLowerCase() || 'local';
  if (provider === 'deterministic') {
    return new DeterministicPersonaPlanner();
  }
  if (provider === 'local') {
    const modelId = env.AE_LOCAL_AI_MODEL?.trim() || env.AE_AI_MODEL?.trim();
    if (!modelId) return new DeterministicPersonaPlanner();
    const timeoutMs = Number(env.AE_LOCAL_AI_TIMEOUT_MS?.trim() || 30_000);
    const maxTokens = Number(env.AE_LOCAL_AI_MAX_TOKENS?.trim() || 1_024);
    const reasoningEffort = env.AE_LOCAL_AI_REASONING_EFFORT?.trim().toLowerCase() || null;
    return new ResilientPersonaPlanner({
      primary: new LocalPersonaPlanner({
        endpoint: env.AE_LOCAL_AI_URL?.trim() || 'http://127.0.0.1:11434/v1/chat/completions',
        modelId,
        timeoutMs,
        maxTokens,
        reasoningEffort,
      }),
      fallback: new DeterministicPersonaPlanner(),
    });
  }
  if (provider === 'bedrock') {
    const region = env.AWS_REGION?.trim();
    const modelId = env.BEDROCK_MODEL_ID?.trim() || env.AE_AI_MODEL?.trim();
    return new ResilientPersonaPlanner({
      primary: new BedrockPersonaPlanner({ region, modelId }),
      fallback: new DeterministicPersonaPlanner(),
    });
  }
  if (provider === 'openai') throw new Error('OpenAI persona planner is not implemented');
  throw new Error(`unsupported AE_AI_PROVIDER: ${provider}`);
}
