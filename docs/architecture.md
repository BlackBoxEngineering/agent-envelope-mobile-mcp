# Mobile MCP architecture

A mobile test has two independently recorded outcomes. AgentEnvelope records whether an action was admitted. A device observer records what happened on Android. The gateway joins the two using the action record ID so an operator can trace a finding back to the exact request.

## From request to observation

1. An MCP client calls a mobile tool such as `phone_open_destination` with a device ID and destination ID. The gateway checks the device assignment and resolves the ID to an approved URL.
2. The runtime signs a mint request for that action. The governance adapter calls `ae_mint` with the signed delegate and request. Hosted governance evaluates the delegate's scope, legitimacy and remaining authority.
3. After admission, the runtime derives a signed, single-use capability locally. The adapter calls `ae_register_delegated_action` with the public record and `ae_verify_action` to verify it. A failed check stops dispatch.
4. The private executor checks the device, operation, arguments, timing window, local admission state and one-use capability immediately before calling the Android adapter. A transactional local store tracks action indices and capability consumption across process restarts.
5. The observer checks the result against the expected state. For a browser action it inspects the foreground package and visible URL. The gateway returns the outcome and evidence references. Detailed artifacts stay in the configured evidence directory.

The hosted adapter uses the three governance calls above through an embedded MCP connection or an authenticated Streamable HTTP connection. The general-purpose governance server also supports offline signature and record verification. The mobile demo has its own in-memory governance implementation for repeatable tests. [AgentEnvelope MCP](https://github.com/BlackBoxEngineering/agent-envelope-mcp) · [Mobile governance client](../src/governance/mcp-client.js)

## Execution and evidence

The stdio gateway and Android executor run on the host. ADB communicates with the assigned emulator. In process-observer mode, a separate worker loads its own signing key and collects evidence through a restricted interface. The worker shares the host's ADB access. [Runtime configuration](../src/runtime-config.js) · [Legitimacy model](device-authority-and-legitimacy.md)

The fault fixture can produce a crash, an unresponsive app, blocked navigation or an unexpected UI state. Retained artifacts can include activity state, UI hierarchy, screenshots and bounded logs. The replay command checks the signed observation, artifact hashes, Android build and APK before issuing a fresh governed fixture action. [Android fault fixture](../fixtures/android-fault-app/README.md) · [Assurance checks](adversarial-assurance.md)

## Scheduling and recovery

A seeded scheduler samples a persona's action time. The planner receives a bounded UI summary and a set of allowed choices. The scheduler binds the permitted start window to the action capability. If that window expires before dispatch, the runner records a missed step. [Planner evaluation](persona-planner-evaluation.md)

The fleet dispatcher assigns work to compatible devices and persists each scenario's progress. If a worker stops mid-scenario, the operator can inspect the evidence and explicitly retry or advance the scenario as indeterminate. Run `npm run fleet:recovery -- status` to inspect a configured run, or `npm run fleet:findings` to render its local findings page. [Fleet dispatcher](../src/fleet/dispatcher.js)
