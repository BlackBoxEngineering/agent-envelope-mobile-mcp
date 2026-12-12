# AgentEnvelope Mobile MCP

AgentEnvelope Mobile MCP gives test agents six tools for interacting with Android devices. A persona can open an approved website, for example, and an independent observer checks which app and URL actually appeared. If the result differs from the expected state, the run returns a finding linked to the action and its evidence.

The mobile gateway uses `agent-envelope-mcp` to check delegated authority before it lets a device act. The Android adapter, persona scheduler, observer and fleet controls run on the test host. [Documentation and reading order](docs/README.md)

## Try the simulated device

From the repository root with Node.js 20 or later, run:

```sh
npm ci
npm run demo
```

The demo uses an in-memory device and governance service. It opens two destinations and prints one passing observation and one deliberately triggered finding. You can run it without Android, a model or an AgentEnvelope account.

| To exercise | Command |
|---|---|
| Unit and integration tests | `npm test` |
| Six simulated checks for denied or altered actions and evidence | `npm run assurance:adversarial` |
| Scenario selection across personas and device profiles | `npm run coverage:plan` |
| Fleet dispatch on simulated devices | `npm run acceptance:fleet:simulated` |

## Android tools

Each call names an assigned device. The gateway resolves resource IDs against operator-configured profiles. See the [tool reference](docs/mcp-tool-reference.md) for arguments, example values and result handling.

| MCP tool | What the observer checks |
|---|---|
| `phone_open_destination` | The foreground browser and visible URL match the approved destination. |
| `phone_capture_state` | The observation profile collects device diagnostics and returns a bounded state summary. |
| `phone_use_map_route` | Maps opened the configured route and the device is within the assigned start area. |
| `phone_connect_network` | Wi-Fi identity, Android network validation and reachability match the profile. |
| `phone_set_vpn` | Android reports the configured direct or VPN state. |
| `phone_send_sms` | Messages shows the outgoing lab template and the Android provider recorded it as sent. Recipient delivery requires a separate observation. |

## Connect an MCP client to Android

1. Install Android SDK Platform-Tools and start a configured emulator. Check its serial with `adb devices`.
2. Run `npm run setup:prepare` to create the local configuration, observer key and evidence directories.
3. In `.env.local`, set the Android serial, campaign ID, device ID and approved destinations file. The repository includes a [destination map](config/destinations.example.json).
4. Configure the Portal-issued device delegate, owner ID, API key, bot key and mint material. Export a handoff with the domain summary and configure required, delegate-scoped legitimacy for the campaign. See the [environment template](.env.example) and [legitimacy model](docs/device-authority-and-legitimacy.md).
5. Leave `AE_MCP_SERVER_URL` blank to load the governance adapter in-process, or set it to the Streamable HTTP endpoint of a running governance server. Both configurations use hosted governance for real device actions.

Configure your MCP client to launch `node --env-file=.env.local bin/agent-envelope-mobile-mcp.js` over stdio with the repository root as its working directory. For a manual launch, use `npm run start:hosted`. This starts the server and waits for a client request.

## Personas and fleets

Five persona profiles set activity weights, pacing and interruptions. The scheduler keeps the timing reproducible from a seed. A deterministic planner, local model or Amazon Bedrock can select the next action within the configured choices. Fleet dispatch runs devices concurrently and gives each device a serial queue. Operators can pause a campaign or take over one device. [Planner evaluation](docs/persona-planner-evaluation.md) · [Local model runbook](docs/local-model-runbook.md)

Android emulator trials have exercised five devices together. The [operations guide](docs/android-test-operations.md) covers emulator setup, fleet dispatch and recovery. The ten- and twenty-device configurations are available for larger hosts. Full runs at those sizes, physical handset testing and the two-hour soak remain unverified. The [Android fault fixture](fixtures/android-fault-app/README.md) and [assurance guide](docs/adversarial-assurance.md) describe how to reproduce and inspect individual outcomes.
