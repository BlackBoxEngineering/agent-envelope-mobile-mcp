#!/usr/bin/env node

import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

import { renderOperatorFindingsHtml } from '../src/fleet/operator-view.js';

const reportDirectory = resolve(process.env.AE_FLEET_REPORT_DIR?.trim() || join(process.cwd(), 'data', 'fleet', 'reports'));
const outputPath = resolve(process.env.AE_FLEET_FINDINGS_HTML?.trim() || join(process.cwd(), 'data', 'fleet', 'operator', 'index.html'));
const evidenceDirectory = resolve(process.env.AE_FLEET_EVIDENCE_DIR?.trim() || join(process.cwd(), 'data', 'fleet', 'evidence'));
let names = [];
try {
  names = (await readdir(reportDirectory)).filter((name) => name.endsWith('.json')).sort();
} catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}
if (names.length > 100) names = names.slice(-100);
const reports = [];
for (const name of names) {
  const path = join(reportDirectory, name);
  const metadata = await stat(path);
  if (metadata.size > 10 * 1024 * 1024) throw new Error(`fleet report exceeds 10 MiB: ${name}`);
  reports.push(JSON.parse(await readFile(path, 'utf8')));
}
const relativeEvidencePath = relative(dirname(outputPath), evidenceDirectory);
const evidenceBaseHref = isAbsolute(relativeEvidencePath)
  ? null
  : `${relativeEvidencePath.split(sep).map((segment) => segment === '..' ? segment : encodeURIComponent(segment)).join('/')}/`;
const html = renderOperatorFindingsHtml({ runs: reports.reverse(), evidenceBaseHref });
await mkdir(dirname(outputPath), { recursive: true });
const temporary = `${outputPath}.${process.pid}.${randomUUID()}.tmp`;
await writeFile(temporary, html, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
await rename(temporary, outputPath);
console.log(JSON.stringify({ outputPath, reportDirectory, runCount: reports.length }, null, 2));
