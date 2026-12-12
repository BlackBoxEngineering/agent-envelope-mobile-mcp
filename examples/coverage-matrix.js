import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  assignCoverageMatrix,
  createCoverageMatrix,
  selectCoveragePlan,
  summarizeCoverage,
} from '../src/coverage/matrix.js';

function selectedPersonaIds() {
  const configured = process.env.AE_COVERAGE_PERSONA_IDS?.trim();
  return configured ? configured.split(',').map((value) => value.trim()) : null;
}

const sourcePlan = JSON.parse(await readFile(join(process.cwd(), 'config', 'coverage', 'android-browser-v1.json'), 'utf8'));
const personaIds = selectedPersonaIds();
const plan = selectCoveragePlan({
  plan: sourcePlan,
  selections: personaIds ? { persona: personaIds } : {},
});
const matrix = createCoverageMatrix({
  plan,
  seed: process.env.AE_COVERAGE_SEED?.trim() || 'coverage-seed-01',
});
const assignments = assignCoverageMatrix({ matrix, deviceIds: ['device-01'] });
const report = summarizeCoverage({ matrix });

console.log(JSON.stringify({
  matrixId: matrix.matrixId,
  scenarioCount: matrix.scenarioCount,
  executableCount: matrix.executableCount,
  plannedCount: matrix.plannedCount,
  selectedPersonas: matrix.dimensionValues.persona,
  highestRiskScenario: matrix.scenarios[0],
  assignmentCounts: assignments.assignments.map(({ deviceId, scenarios }) => ({ deviceId, count: scenarios.length })),
  statusCounts: report.statusCounts,
}, null, 2));
