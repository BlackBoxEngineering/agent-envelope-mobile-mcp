# Mobile MCP tool reference

The stdio server exposes six tools. Each takes a JSON object with a required `deviceId` plus the fields below. IDs are 1–128 characters from the set of letters, digits, underscores, periods, colons and hyphens. The gateway looks up the supplied IDs in its device assignment and configured profiles. [Tool schemas](../src/mcp-server.js)

| Tool | Additional required fields | Values from the supplied profiles |
|---|---|---|
| `phone_open_destination` | `destinationId` | `home` |
| `phone_capture_state` | `observationProfileId` | `ui-state-v1` |
| `phone_use_map_route` | `routeId` | `mk-central-to-bletchley-park` |
| `phone_connect_network` | `networkId` | `wifi-nominal` |
| `phone_set_vpn` | `exitNodeId` | `direct` |
| `phone_send_sms` | `contactId`, `templateId` | `emulator-self`, `routine-check-in` |

For example, with the sample destination map and a delegate scoped to the device and destination, an MCP client can issue this `tools/call` request body:

```json
{
  "name": "phone_open_destination",
  "arguments": {
    "deviceId": "device-01",
    "destinationId": "home"
  }
}
```

## Interpret the result

Read the MCP response's `structuredContent` for the machine-readable outcome. An observed result includes `admitted`, `passed`, `recordId`, `deviceId` and the operation. The public action record identifies the admitted request. The evidence identifies what the observer saw.

- **Passed** — `admitted: true` and `passed: true`. The observer matched the expected state.
- **Finding** — `admitted: true` and `passed: false`. Inspect `finding.classification` and the evidence reference. For example, `observation_unavailable` means the result could not be established. Check the device and observer before repeating an action that may already have run.
- **Tool error** — the handler returns `isError: true` with `code` and `message` in `structuredContent`. For example, an unknown destination returns `destination_not_allowed` before dispatch. MCP input validation can also reject a malformed request before the handler runs.

The fault fixture and fleet intervention commands are available to the operator through the project scripts. [Gateway handlers](../src/gateway.js) · [Fleet operations](android-test-operations.md)
