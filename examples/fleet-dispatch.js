import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  assignCoverageMatrix,
  createCoverageMatrix,
  selectCoveragePlan,
  summarizeCoverage,
} from '../src/coverage/matrix.js';
import { createDemoRuntime } from '../src/demo-runtime.js';
import { SimulatedAndroidDevice } from '../src/device/simulated-android.js';
import { GovernedBrowserScenarioWorker } from '../src/fleet/browser-scenario-worker.js';
import { FleetDispatcher } from '../src/fleet/dispatcher.js';

const sourcePlan = JSON.parse(await readFile(join(process.cwd(), 'config', 'coverage', 'android-browser-v1.json'), 'utf8'));
const configuredPersonas = process.env.AE_COVERAGE_PERSONA_IDS?.trim();
const personaIds = configuredPersonas ? configuredPersonas.split(',').map((value) => value.trim()) : null;
const plan = selectCoveragePlan({
  plan: sourcePlan,
  selections: personaIds ? { persona: personaIds } : {},
});
const matrix = createCoverageMatrix({ plan, seed: 'fleet-dispatch-acceptance-01' });
const deviceIds = ['device-01', 'device-02', 'device-03'];
const assignments = assignCoverageMatrix({ matrix, deviceIds });
const runtimes = new Map(deviceIds.map((deviceId) => [deviceId, createDemoRuntime({
  device: new SimulatedAndroidDevice({ deviceId }),
})]));
const workers = new Map([...runtimes].map(([deviceId, runtime]) => [
  deviceId,
  new GovernedBrowserScenarioWorker({ gateway: runtime.gateway }),
]));
const dispatcher = new FleetDispatcher({ workers });
const report = await dispatcher.run({ assignments });
const coverage = summarizeCoverage({ matrix, outcomes: report.outcomes.map(({ scenarioId, status }) => ({ scenarioId, status })) });

console.log(JSON.stringify({
  executionMode: 'simulated-devices-with-local-demo-governance',
  matrixId: matrix.matrixId,
  selectedPersonas: matrix.dimensionValues.persona,
  fleet: {
    status: report.status,
    deviceCount: report.deviceCount,
    assignedScenarioCount: report.assignedScenarioCount,
    outcomeCounts: report.outcomeCounts,
    outcomes: report.outcomes,
  },
  coverage: {
    statusCounts: coverage.statusCounts,
    completionRatio: coverage.completionRatio,
  },
  localWitnesses: [...runtimes].map(([deviceId, runtime]) => ({
    deviceId,
    witness: runtime.governance.getWitnessStatus(),
  })),
}, null, 2));
