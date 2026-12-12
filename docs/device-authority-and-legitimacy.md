# Device authority and legitimacy

A device delegate grants authority for a set of operations, resources, action indices and times. A legitimacy reference on the signed delegate pins that authority to a governance state. Configure each hosted device delegate for the campaign with a required, delegate-scoped reference. The mobile runtime passes the legitimacy ID from the handoff into the signed mint request. Enforcement of the hosted decision belongs to the governance service. [Action authority](../src/action-authority.js)

| Question | Where to look |
|---|---|
| Which operation and resources did the runtime request? | Signed mint request and action envelope |
| Did governance admit it? | Mint receipt, registered public action record and verification result |
| Could that device still execute it? | Device binding, local pause or revocation, action window and one-use consumption at the executor |
| What did Android do? | Independent observer result, signed evidence and any finding |

## Delegate configuration

The hosted runtime loads a signed delegate handoff from `AE_DELEGATE_FILE`. Its `domainSummary` describes the issuing domain. The delegate includes the permitted operations and resources, its time window and its action-index range. For a browser test, scope the delegate to `phone.open_destination`, the assigned device and the intended destination. The operator configures those resources in the gateway as well. [Runtime loader](../src/runtime-config.js)

The demo creates a delegate whose `legitimacyRef` includes `legitimacyId`, `stateVersion`, `stateHash`, `policyId` and `required: true`. Its in-memory governance client checks the referenced state at mint time. Mismatched scope, a stale pin, expiry or an inactive state rejects the request. The demo provides a runnable example of the expected handoff relationships. [Demo setup](../src/demo-runtime.js) · [In-memory checks](../src/governance/in-memory-client.js)

## Execution and observation

The runtime reserves an action index before minting. After a successful mint it signs the action payload, registers the record and asks the governance service to verify it. The private executor verifies the signed record again, checks that the device, operation, resources and argument hash match, checks the local admission state and consumes the execution nonce before calling the adapter. [Executor](../src/device/capability-executor.js)

A separate observer can sign the evidence using a key held by its worker process. Screenshots and other device artifacts stay on the host. The tool response carries the action record ID and the observer's outcome. If the observer is unavailable after dispatch, the gateway reports a finding and the device outcome is indeterminate. [Tool results](mcp-tool-reference.md)
