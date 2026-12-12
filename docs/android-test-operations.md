# Running Android tests

## One emulator

Install Android SDK Platform-Tools and the Android Emulator, create an Android Virtual Device (AVD) with Chrome, then start it and complete Chrome's first-run setup. From the repository root, use the emulator serial printed by `adb devices`. In PowerShell:

```powershell
adb devices
$env:AE_ANDROID_SERIAL = "emulator-5554"
npm run demo:android
```

This example opens `https://example.com/` on the emulator using local demo governance. It prints the observed result, record ID and evidence reference. By default the detailed evidence is under `data/evidence/`. To use hosted governance via an MCP client, follow the [hosted setup](../README.md#connect-an-mcp-client-to-android).

## Run a fleet

Start with `npm run coverage:plan` to inspect the persona and device assignments. Use `npm run acceptance:fleet:simulated` to exercise dispatch locally. For real emulators, run `npm run setup:prepare` and set `AE_FLEET_CONFIG_FILE` in `.env.local` to a fleet description that matches your installed AVDs. Each entry binds a device ID, AVD name, serial, persona and device profile. [Example fleet](../config/fleet-emulators.example.json)

Run `npm run acceptance:fleet:android` for the deterministic Android fleet or `npm run acceptance:fleet:android:local-ai` with a configured local model. Both harnesses use local demo governance and real ADB. They check host capacity, start emulators in batches, and check Chrome before dispatch. The default host limit is five emulators. A capacity failure is reported before the next startup batch. [Android fleet harness](../examples/android-fleet-dispatch.js)

To enable live controls during the run, set `AE_FLEET_OPERATOR_CONSOLE=true`. Open the token-bearing loopback URL printed at startup to pause the campaign or take over a device. For a completed run, `npm run fleet:findings` renders a local HTML page from retained fleet reports. [Fleet configuration and output paths](../.env.example)

## Resume an interrupted fleet run

```sh
npm run fleet:recovery -- status
npm run fleet:recovery -- status <runId>
```

Inspect the device and retained evidence for any scenario listed under `recoveryRequired`. Use `npm run fleet:recovery -- advance <runId> <scenarioId>` to record the interrupted scenario as indeterminate, or `npm run fleet:recovery -- retry <runId> <scenarioId>` if it is appropriate to execute the scenario again. Set `AE_FLEET_RUN_ID` to the same run ID and restart the fleet command with the original assignments. Keep the same execution-state file. [Recovery command](../bin/agent-envelope-fleet-recovery.js)

## Local outputs

| Path by default | Contents |
|---|---|
| `data/evidence/` | Signed observations and device artifacts from single-device runs |
| `data/fleet/evidence/` | Evidence from fleet runs |
| `data/fleet/reports/` | Fleet run reports |
| `data/fleet/operator/index.html` | Findings page generated from the reports |
| `data/soak/` | Persona soak reports and assessments |
| `data/handover/` | Local packs built from an explicit manifest of documents, reports and packages |

Keep generated data, handover packs and `.env.local` private. For a handover pack, point `AE_HANDOVER_PLAN_FILE` to a plan for the artifact manifest and report files you actually generated, then run `npm run handover:pack` and `npm run handover:verify`. The example plan refers to local artifacts. Replace its example artifact paths with the packages listed in your own manifest. [Example handover plan](../config/handover-evidence.example.json)
