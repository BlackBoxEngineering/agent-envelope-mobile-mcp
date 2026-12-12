import { randomUUID } from 'node:crypto';
import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { loadPlannerEvaluationCorpus } from '../src/persona/evaluation-corpus.js';
import {
  loadPlannerHoldoutRegistration,
  sealPlannerHoldoutRegistration,
} from '../src/persona/holdout-registration.js';
import { loadPersonaProfile } from '../src/persona/profile.js';

async function existingReports(directory, corpusId) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
  let count = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const value = JSON.parse(await readFile(join(directory, entry.name), 'utf8'));
      if (value?.type === 'agentenvelope.mobileLocalPlannerBenchmark' && value.corpusId === corpusId) count += 1;
    } catch {
      // Ignore unrelated and incomplete files in the local evidence directory.
    }
  }
  return count;
}

const registrationPath = resolve(process.env.AE_LOCAL_HOLDOUT_REGISTRATION?.trim()
  || join(process.cwd(), 'config', 'evaluation', 'android-semantic-holdout-v1.registration.json'));
const corpusPath = resolve(process.env.AE_LOCAL_EVALUATION_CORPUS?.trim()
  || join(process.cwd(), 'config', 'evaluation', 'android-recorded-semantic-holdout-v1.json'));
const profilePath = resolve(process.env.AE_PERSONA_FILE?.trim()
  || join(process.cwd(), 'config', 'personas', 'routine-commuter-v1.json'));
const benchmarkDirectory = resolve(process.env.AE_LOCAL_BENCHMARK_DIR?.trim()
  || join(process.cwd(), 'data', 'local-ai', 'benchmarks'));

const [registration, corpus, profile] = await Promise.all([
  loadPlannerHoldoutRegistration(registrationPath),
  loadPlannerEvaluationCorpus(corpusPath),
  loadPersonaProfile(profilePath),
]);
const sealed = sealPlannerHoldoutRegistration({
  registration,
  corpus,
  profile,
  existingReportCount: await existingReports(benchmarkDirectory, corpus.corpusId),
});
const temporary = join(dirname(registrationPath), `.${randomUUID()}.holdout.tmp`);
await writeFile(temporary, `${JSON.stringify(sealed, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
await rename(temporary, registrationPath);
console.log(JSON.stringify({
  registrationId: sealed.registrationId,
  corpusId: sealed.corpusId,
  sealedAt: sealed.sealedAt,
  sealedCorpusDigest: sealed.sealedCorpusDigest,
  registrationPath,
}, null, 2));
