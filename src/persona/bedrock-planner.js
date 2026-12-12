import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';

import { buildPlannerInput, buildPlannerProposalSchema, plannerPolicyInstructions, validatePlannerProposal } from './planner.js';

const TOOL_NAME = 'propose_mobile_intent';

export class BedrockPersonaPlanner {
  constructor({ region, modelId, client } = {}) {
    if (!region?.trim()) throw new Error('Bedrock region is required');
    if (!modelId?.trim()) throw new Error('Bedrock model id is required');
    this.region = region;
    this.modelId = modelId;
    this.client = client ?? new BedrockRuntimeClient({ region });
  }

  async propose({ profile, schedule, allowedActions, uiState, recentActions }) {
    const input = buildPlannerInput({ profile, schedule, allowedActions, uiState, recentActions });
    const response = await this.client.send(new ConverseCommand({
      modelId: this.modelId,
      system: [{ text: [
        'You select one bounded mobile persona intent.',
        'Use only the propose_mobile_intent tool and only values present in the allowedActions input.',
        ...plannerPolicyInstructions(),
        'You do not authorize or execute the action.',
      ].join(' ') }],
      messages: [{ role: 'user', content: [{ text: JSON.stringify(input) }] }],
      toolConfig: {
        tools: [{
          toolSpec: {
            name: TOOL_NAME,
            description: 'Propose one allowlisted high-level mobile intent for later governance.',
            inputSchema: { json: buildPlannerProposalSchema(input.allowedActions) },
          },
        }],
        toolChoice: { tool: { name: TOOL_NAME } },
      },
      inferenceConfig: { maxTokens: 256, temperature: 0 },
    }));
    const toolUse = response.output?.message?.content?.find((part) => part.toolUse)?.toolUse;
    if (!toolUse || toolUse.name !== TOOL_NAME) {
      const error = new Error('Bedrock returned no persona proposal');
      error.code = 'planner_no_proposal';
      throw error;
    }
    let proposal;
    try {
      proposal = validatePlannerProposal(toolUse.input, input.allowedActions);
    } catch (cause) {
      const error = new Error(cause.message);
      error.code = 'planner_invalid_proposal';
      error.cause = cause;
      throw error;
    }
    return {
      proposal,
      provider: 'bedrock',
      modelId: this.modelId,
      region: this.region,
      fallback: false,
      usage: response.usage ? {
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        totalTokens: response.usage.totalTokens,
      } : null,
    };
  }
}
