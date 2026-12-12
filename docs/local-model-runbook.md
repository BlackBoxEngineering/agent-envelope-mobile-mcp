# Local model runbook

The local planner sends bounded Android UI summaries to a loopback service that supports OpenAI-compatible chat completions and strict JSON schema output. The reference configuration uses Ollama and `gpt-oss:20b`. The runtime records whether each step used the model or the deterministic fallback.

## Start local inference

Install Ollama, start its local service and pull the model with `ollama pull gpt-oss:20b`. For a manual launch, set `OLLAMA_HOST=127.0.0.1:11434` and run `ollama serve`. The model download requires network access. Inference runs locally.

From the repository root, run `npm run setup:prepare`, then set these values in `.env.local`:

```dotenv
AE_AI_PROVIDER=local
AE_LOCAL_AI_MODEL=gpt-oss:20b
AE_LOCAL_AI_URL=http://127.0.0.1:11434/v1/chat/completions
AE_LOCAL_AI_TIMEOUT_MS=120000
AE_LOCAL_AI_MAX_TOKENS=1024
AE_LOCAL_AI_REASONING_EFFORT=low
```

Run `npm run demo:persona:local` and inspect the reported provider and fallback fields. The local adapter rejects remote or credential-bearing URLs and validates each response against the available intents and resources. If the demo falls back, check the model name, service address, timeout and output budget. [Local planner](../src/persona/local-planner.js)

## Benchmark recorded decisions

Run `npm run benchmark:persona:local` to evaluate the configured model against the recorded UI corpus. The benchmark writes JSON under `data/local-ai/benchmarks/` with the corpus digest, per-case selection, latency and fallback counts. A policy-constrained case may offer only one action. The semantic holdout tests open choices.

To repeat the registered holdout, set the following values in `.env.local` and run the benchmark once for each registered model (`gpt-oss:20b` and `qwen3:4b-instruct`). Pull each model before its run. Set `AE_LOCAL_AI_MODEL` to the model being tested.

```dotenv
AE_LOCAL_EVALUATION_CORPUS=./config/evaluation/android-recorded-semantic-holdout-v1.json
AE_LOCAL_HOLDOUT_REGISTRATION=./config/evaluation/android-semantic-holdout-v1.registration.json
AE_LOCAL_BENCHMARK_ITERATIONS=3
AE_LOCAL_COMPARISON_CORPUS_ID=android-recorded-semantic-holdout-v1
```

After both runs, use `npm run compare:persona:local` to compare results on that corpus. The benchmark validates the registration, model ID, iteration count and sealed corpus digest before running the holdout. [Holdout registration](../config/evaluation/android-semantic-holdout-v1.registration.json) · [Recorded results](persona-planner-evaluation.md)

## Measure emulator runs

`npm run concurrency:persona:local` measures simultaneous planner requests with virtual device IDs. For a real-device test, `npm run acceptance:fleet:android:local-ai` runs the configured Android emulators against one model service. The fleet report records model and fallback data alongside independent device observations. [Fleet operations](android-test-operations.md)

For a timed single-emulator run, set `AE_SOAK_MAX_STEPS` and `AE_SOAK_DURATION_MS`, then run `npm run soak:persona:android`. Pass the resulting JSON path to `npm run soak:assess -- <report-path>`. The assessor checks duration, outcome, model use, evidence, timing and resource samples against the configured thresholds. The default short run is suitable for exercising the pipeline. The extended assessment requires two hours, at least 20 steps and at least 1,300 healthy resource samples under the default settings. [Environment template](../.env.example)
