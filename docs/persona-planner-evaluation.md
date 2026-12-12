# Persona planner evaluation

The persona scheduler controls timing and supplies a bounded set of actions. When a model is enabled, it receives a summary of the UI, recent outcomes and the allowed intents and resource IDs. Its response must match the proposal schema. A valid proposal still goes through gateway admission before the device can act. [Planner implementation](../src/persona/planner.js)

## Choose a planner

| `AE_AI_PROVIDER` | Configuration and behaviour |
|---|---|
| `deterministic` | Selects from the configured actions using persona and schedule state. Requires no inference service. |
| `local` | Uses `AE_LOCAL_AI_MODEL` and a loopback OpenAI-compatible chat completions endpoint. Falls back to deterministic selection when inference fails or the response is invalid. |
| `bedrock` | Uses Amazon Bedrock Converse with `AWS_REGION`, `BEDROCK_MODEL_ID` and the AWS credential chain. Uses the same proposal schema and deterministic fallback. |

## What the benchmark measures

The recorded policy corpus includes states where the runtime narrows the available action to one safe choice. Those cases measure structured-response reliability. The semantic holdout gives the planner at least two safe choices per case and compares its selection with a fixed expected answer. The holdout contains 12 recorded Android states across Launcher, Settings, Chrome, Maps and Messages. [Holdout registration](../config/evaluation/android-semantic-holdout-v1.registration.json)

In three iterations over the holdout, `gpt-oss:20b` matched 33 of 36 expected selections and `qwen3:4b-instruct` matched 27 of 36. Both returned valid responses on every attempt with zero fallback. Only GPT-OSS met the registered 80% exact-selection threshold. The repository uses it as the reference model for local semantic decisions. [Benchmark procedure and measured results](local-model-runbook.md)

The planner-only concurrency trial measures model queueing. Android fleet trials also exercise device timing, gateway admission, execution and evidence collection. The five-device trial recorded 20 independently observed actions across five personas. That result covers the tested profiles and host configuration.
