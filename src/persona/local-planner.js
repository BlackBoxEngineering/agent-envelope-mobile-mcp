import { buildPlannerInput, buildPlannerProposalSchema, plannerPolicyInstructions, validatePlannerProposal } from './planner.js';

const MAX_RESPONSE_BYTES = 16 * 1024;

function localEndpoint(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('local planner endpoint is invalid');
  }
  if (!['http:', 'https:'].includes(url.protocol)
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash) {
    throw new Error('local planner endpoint must be an uncredentialed loopback HTTP URL');
  }
  return url.toString();
}

function positiveInteger(value, label, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function plannerError(message, code, cause = null) {
  const error = new Error(message);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

async function boundedJson(response) {
  const declaredLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    throw plannerError('local planner response is too large', 'planner_response_too_large');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
    throw plannerError('local planner response is too large', 'planner_response_too_large');
  }
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw plannerError('local planner returned invalid JSON', 'planner_invalid_response', cause);
  }
}

export class LocalPersonaPlanner {
  constructor({
    endpoint = 'http://127.0.0.1:11434/v1/chat/completions',
    modelId,
    timeoutMs = 30_000,
    maxTokens = 1_024,
    reasoningEffort = null,
    fetch: fetchImpl = globalThis.fetch,
  } = {}) {
    if (typeof modelId !== 'string' || !/^[a-zA-Z0-9_.:/-]{1,128}$/.test(modelId.trim())) {
      throw new Error('local planner model id is invalid');
    }
    if (typeof fetchImpl !== 'function') throw new Error('local planner fetch implementation is required');
    this.endpoint = localEndpoint(endpoint);
    this.modelId = modelId.trim();
    this.timeoutMs = positiveInteger(timeoutMs, 'local planner timeoutMs', 1_000, 120_000);
    this.maxTokens = positiveInteger(maxTokens, 'local planner maxTokens', 128, 2_048);
    if (reasoningEffort !== null && !['low', 'medium', 'high'].includes(reasoningEffort)) {
      throw new Error('local planner reasoningEffort must be low, medium or high');
    }
    this.reasoningEffort = reasoningEffort;
    this.fetch = fetchImpl;
  }

  async propose({ profile, schedule, allowedActions, uiState, recentActions }) {
    const input = buildPlannerInput({ profile, schedule, allowedActions, uiState, recentActions });
    const schema = buildPlannerProposalSchema(input.allowedActions);
    const startedAt = Date.now();
    let response;
    try {
      response = await this.fetch(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          model: this.modelId,
          messages: [
            {
              role: 'system',
              content: [
                'Select one bounded mobile persona intent and return only the required JSON object.',
                ...plannerPolicyInstructions(),
                'You do not authorize or execute actions.',
              ].join(' '),
            },
            { role: 'user', content: JSON.stringify(input) },
          ],
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'mobile_persona_proposal', strict: true, schema },
          },
          temperature: 0,
          max_tokens: this.maxTokens,
          ...(this.reasoningEffort ? { reasoning_effort: this.reasoningEffort } : {}),
          stream: false,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (cause) {
      throw plannerError('local planner request failed', cause?.name === 'TimeoutError' ? 'planner_timeout' : 'planner_unavailable', cause);
    }
    if (!response?.ok) throw plannerError('local planner request was rejected', 'planner_http_error');
    const result = await boundedJson(response);
    const content = result?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.length || Buffer.byteLength(content, 'utf8') > MAX_RESPONSE_BYTES) {
      throw plannerError('local planner returned no bounded proposal', 'planner_no_proposal');
    }
    let decoded;
    try {
      decoded = JSON.parse(content);
    } catch (cause) {
      throw plannerError('local planner proposal is not JSON', 'planner_invalid_proposal', cause);
    }
    let proposal;
    try {
      proposal = validatePlannerProposal(decoded, input.allowedActions);
    } catch (cause) {
      throw plannerError(cause.message, 'planner_invalid_proposal', cause);
    }
    const usage = result.usage;
    return {
      proposal,
      provider: 'local',
      modelId: this.modelId,
      endpoint: new URL(this.endpoint).origin,
      fallback: false,
      latencyMs: Date.now() - startedAt,
      usage: usage && [usage.prompt_tokens, usage.completion_tokens, usage.total_tokens].every(Number.isSafeInteger)
        ? {
          inputTokens: usage.prompt_tokens,
          outputTokens: usage.completion_tokens,
          totalTokens: usage.total_tokens,
        }
        : null,
    };
  }
}
