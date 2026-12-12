import { createDemoRuntime } from '../src/demo-runtime.js';

const { gateway, governance } = createDemoRuntime();
const success = await gateway.openDestination({ deviceId: 'device-01', destinationId: 'home' });
const failure = await gateway.openDestination({ deviceId: 'device-01', destinationId: 'crash' });

console.log(JSON.stringify({
  successfulAction: {
    passed: success.passed,
    recordId: success.recordId,
    evidenceId: success.evidence.evidenceId,
  },
  detectedFinding: {
    passed: failure.passed,
    recordId: failure.recordId,
    finding: failure.finding,
  },
  witness: governance.getWitnessStatus(),
}, null, 2));
