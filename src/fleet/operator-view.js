const SAFE_TEXT = /^[a-zA-Z0-9_.:/ -]{1,256}$/;
const OUTCOME_STATUSES = new Set(['passed', 'failed', 'indeterminate', 'skipped']);
const CAMPAIGN_STATUSES = new Set(['active', 'paused', 'revoked']);
const DEVICE_STATUSES = new Set(['active', 'paused', 'revoked']);
const INTERVENTION_ACTIONS = new Set([
  'pause_campaign',
  'resume_campaign',
  'revoke_campaign',
  'pause_device',
  'resume_device',
  'take_over_device',
  'revoke_device',
]);
const BUNDLE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}){3}$/;

function optionalText(value, label) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !SAFE_TEXT.test(value)) throw new Error(`${label} is invalid`);
  return value;
}

function optionalBundleRef(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !BUNDLE_REF.test(value)) throw new Error('operator action artifactBundleRef is invalid');
  return value;
}

function date(value, label, optional = false) {
  if (optional && value === null) return null;
  const time = typeof value === 'string' && value.length ? new Date(value).getTime() : Number.NaN;
  if (!Number.isFinite(time)) throw new Error(`${label} is invalid`);
  return new Date(time).toISOString();
}

function actionSummary(reference) {
  if (!reference || typeof reference !== 'object') throw new Error('operator action reference is invalid');
  return {
    operation: optionalText(reference.operation, 'operator action operation'),
    recordId: optionalText(reference.recordId, 'operator action recordId'),
    evidenceId: optionalText(reference.evidenceId, 'operator action evidenceId'),
    findingId: optionalText(reference.findingId, 'operator action findingId'),
    artifactBundleRef: optionalBundleRef(reference.artifactBundleRef),
    timing: reference.timing ? {
      scheduledAt: date(reference.timing.scheduledAt, 'operator action scheduledAt'),
      sampledDelayMs: Number.isSafeInteger(reference.timing.sampledDelayMs) ? reference.timing.sampledDelayMs : null,
      observedDelayFromScheduleMs: Number.isFinite(reference.timing.observedDelayFromScheduleMs)
        ? reference.timing.observedDelayFromScheduleMs : null,
      scheduleBound: typeof reference.timing.scheduleBound === 'boolean' ? reference.timing.scheduleBound : null,
      dispatchWithinCapabilityWindow: typeof reference.timing.dispatchWithinCapabilityWindow === 'boolean'
        ? reference.timing.dispatchWithinCapabilityWindow : null,
    } : null,
  };
}

export function buildOperatorRunSummary(report) {
  if (report?.type !== 'agentenvelope.mobileAndroidFleetAcceptance' || report.version !== 1
    || report.fleet?.type !== 'agentenvelope.mobileFleetRunReport' || report.fleet.version !== 1
    || !Array.isArray(report.fleet.outcomes) || !Array.isArray(report.fleetConfig)) {
    throw new Error('operator fleet report has an unsupported format');
  }
  const scenarios = report.fleet.outcomes.map((outcome) => {
    if (!OUTCOME_STATUSES.has(outcome?.status) || !Array.isArray(outcome.actionRefs)) {
      throw new Error('operator fleet outcome is invalid');
    }
    return {
      scenarioId: optionalText(outcome.scenarioId, 'operator scenarioId'),
      deviceId: optionalText(outcome.deviceId, 'operator deviceId'),
      status: outcome.status,
      reason: optionalText(outcome.reason, 'operator outcome reason'),
      startedAt: date(outcome.startedAt, 'operator outcome startedAt'),
      completedAt: date(outcome.completedAt, 'operator outcome completedAt'),
      actions: outcome.actionRefs.map(actionSummary),
    };
  });
  const findings = [];
  const counts = { assigned: scenarios.length, passed: 0, failed: 0, indeterminate: 0, skipped: 0 };
  for (const scenario of scenarios) {
    counts[scenario.status] += 1;
    if (scenario.status !== 'passed') {
      findings.push({
        severity: scenario.status === 'failed' ? 'failure' : 'review',
        scenarioId: scenario.scenarioId,
        deviceId: scenario.deviceId,
        classification: scenario.reason ?? scenario.status,
        findingId: null,
        evidenceId: scenario.actions.find((action) => action.evidenceId)?.evidenceId ?? null,
      });
    }
    for (const action of scenario.actions.filter((item) => item.findingId)) {
      findings.push({
        severity: 'finding',
        scenarioId: scenario.scenarioId,
        deviceId: scenario.deviceId,
        classification: action.operation ?? 'governed_action',
        findingId: action.findingId,
        evidenceId: action.evidenceId,
      });
    }
  }
  const sourceInterventions = report.operatorInterventions ?? [];
  if (!Array.isArray(sourceInterventions) || sourceInterventions.length > 256) {
    throw new Error('operator intervention list is invalid');
  }
  const interventions = sourceInterventions.map((event, index) => {
    const deviceAction = event?.action?.endsWith('_device') || event?.action === 'take_over_device';
    if (event?.type !== 'agentenvelope.mobileOperatorIntervention'
      || event.version !== 1
      || event.sequence !== index
      || !INTERVENTION_ACTIONS.has(event.action)
      || !CAMPAIGN_STATUSES.has(event.resultingCampaignStatus)
      || deviceAction !== (typeof event.deviceId === 'string')
      || deviceAction !== (typeof event.resultingDeviceStatus === 'string')
      || (event.resultingDeviceStatus !== null && !DEVICE_STATUSES.has(event.resultingDeviceStatus))) {
      throw new Error('operator intervention is invalid');
    }
    return {
      sequence: event.sequence,
      at: date(event.at, 'operator intervention time'),
      action: event.action,
      deviceId: optionalText(event.deviceId, 'operator intervention deviceId'),
      resultingCampaignStatus: event.resultingCampaignStatus,
      resultingDeviceStatus: event.resultingDeviceStatus,
      resultingDeviceReason: optionalText(event.resultingDeviceReason, 'operator intervention device reason'),
    };
  });
  return {
    runId: optionalText(report.runId, 'operator runId'),
    executionMode: optionalText(report.executionMode, 'operator executionMode'),
    status: optionalText(report.fleet.status, 'operator fleet status'),
    startedAt: date(report.fleet.startedAt, 'operator fleet startedAt'),
    completedAt: date(report.fleet.completedAt, 'operator fleet completedAt', true),
    matrixId: optionalText(report.fleet.matrixId, 'operator matrixId'),
    counts,
    devices: report.fleetConfig.map((device) => ({
      deviceId: optionalText(device.deviceId, 'operator deviceId'),
      avdName: optionalText(device.avdName, 'operator avdName'),
      serial: optionalText(device.serial, 'operator serial'),
      personaId: optionalText(device.personaId, 'operator personaId'),
      deviceProfileId: optionalText(device.deviceProfileId, 'operator deviceProfileId'),
    })),
    witnessHeight: Number.isSafeInteger(report.localWitness?.height) ? report.localWitness.height : null,
    coverageCompletionRatio: Number.isFinite(report.coverage?.completionRatio) ? report.coverage.completionRatio : null,
    interventions,
    findings,
    scenarios,
  };
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function badge(status) {
  return `<span class="badge ${escapeHtml(status)}">${escapeHtml(status)}</span>`;
}

function evidenceHref(base, bundleRef, file) {
  if (!base || !bundleRef) return null;
  const path = bundleRef.split('/').map(encodeURIComponent).join('/');
  return `${base}${path}/${file}`;
}

function evidenceLinks(action, evidenceBaseHref) {
  if (!action.artifactBundleRef || !evidenceBaseHref) return '';
  const links = [
    ['Bundle', 'bundle.json'],
    ['Signed evidence', 'evidence.json'],
    ...(action.findingId ? [['Finding and replay', 'finding.json']] : []),
  ];
  return `<div class="evidence-links">${links.map(([label, file]) => `<a href="${escapeHtml(evidenceHref(evidenceBaseHref, action.artifactBundleRef, file))}">${escapeHtml(label)}</a>`).join('')}</div>`;
}

function renderActions(actions, evidenceBaseHref) {
  if (!actions.length) return '<span class="muted">No action references</span>';
  return actions.map((action) => {
    const timing = action.timing
      ? `<div class="timing">delay ${escapeHtml(action.timing.sampledDelayMs)} ms, observed ${escapeHtml(action.timing.observedDelayFromScheduleMs)} ms, bound ${escapeHtml(action.timing.scheduleBound)}</div>`
      : '';
    return `<div class="action"><strong>${escapeHtml(action.operation)}</strong><div>record ${escapeHtml(action.recordId)}</div><div>evidence ${escapeHtml(action.evidenceId)}</div>${timing}${evidenceLinks(action, evidenceBaseHref)}</div>`;
  }).join('');
}

export function renderOperatorFindingsHtml({ runs, generatedAt = new Date().toISOString(), evidenceBaseHref = null }) {
  if (!Array.isArray(runs)) throw new Error('operator runs must be an array');
  if (evidenceBaseHref !== null
    && (typeof evidenceBaseHref !== 'string' || !/^[A-Za-z0-9_.~%/-]+\/$/.test(evidenceBaseHref))) {
    throw new Error('operator evidence base href is invalid');
  }
  const summaries = runs.map((run) => buildOperatorRunSummary(run));
  const findingCount = summaries.reduce((count, run) => count + run.findings.length, 0);
  const runMarkup = summaries.map((run) => `
    <section class="run">
      <header><div><h2>${escapeHtml(run.runId)}</h2><div class="muted">${escapeHtml(run.startedAt)} | ${escapeHtml(run.executionMode)}</div></div>${badge(run.status)}</header>
      <div class="metrics">
        <div><strong>${run.counts.passed}</strong><span>Passed</span></div>
        <div><strong>${run.counts.failed}</strong><span>Failed</span></div>
        <div><strong>${run.counts.indeterminate}</strong><span>Review</span></div>
        <div><strong>${run.witnessHeight ?? 'n/a'}</strong><span>Witness height</span></div>
      </div>
      <h3>Operator interventions</h3>
      ${run.interventions.length ? `<table><thead><tr><th>Time</th><th>Action</th><th>Target</th><th>Result</th></tr></thead><tbody>${run.interventions.map((event) => `<tr><td>${escapeHtml(event.at)}</td><td>${escapeHtml(event.action)}</td><td>${escapeHtml(event.deviceId ?? 'campaign')}</td><td>campaign ${badge(event.resultingCampaignStatus)}${event.resultingDeviceStatus ? ` device ${badge(event.resultingDeviceStatus)}` : ''}${event.resultingDeviceReason ? `<div class="muted">${escapeHtml(event.resultingDeviceReason)}</div>` : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="empty">No operator intervention was recorded for this run.</p>'}
      <h3>Findings</h3>
      ${run.findings.length ? `<table><thead><tr><th>Severity</th><th>Scenario</th><th>Device</th><th>Classification</th><th>Evidence</th></tr></thead><tbody>${run.findings.map((finding) => `<tr><td>${badge(finding.severity)}</td><td>${escapeHtml(finding.scenarioId)}</td><td>${escapeHtml(finding.deviceId)}</td><td>${escapeHtml(finding.classification)}</td><td>${escapeHtml(finding.evidenceId)}</td></tr>`).join('')}</tbody></table>` : '<p class="empty">No failed, indeterminate, skipped, or action-level findings in this run.</p>'}
      <h3>Scenario evidence</h3>
      <table><thead><tr><th>Scenario</th><th>Device</th><th>Status</th><th>Governed actions</th></tr></thead><tbody>${run.scenarios.map((scenario) => `<tr><td>${escapeHtml(scenario.scenarioId)}</td><td>${escapeHtml(scenario.deviceId)}</td><td>${badge(scenario.status)}</td><td>${renderActions(scenario.actions, evidenceBaseHref)}</td></tr>`).join('')}</tbody></table>
    </section>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AgentEnvelope Mobile MCP findings</title>
<style>:root{color-scheme:dark;font-family:Inter,system-ui,sans-serif;background:#07111f;color:#e7f4ff}body{margin:0;padding:32px;max-width:1500px;margin-inline:auto}h1{margin:0 0 8px}h2{margin:0;font-size:1.15rem}h3{margin-top:28px}.muted{color:#8fa9be;font-size:.85rem}.summary{margin:24px 0;padding:18px;border:1px solid #214463;border-radius:12px;background:#0b1b2c}.run{margin:24px 0;padding:22px;border:1px solid #285579;border-radius:14px;background:#0a1828}.run header{display:flex;justify-content:space-between;gap:16px;align-items:flex-start}.metrics{display:grid;grid-template-columns:repeat(4,minmax(110px,1fr));gap:12px;margin:20px 0}.metrics div{padding:14px;background:#10263b;border-radius:9px}.metrics strong,.metrics span{display:block}.metrics strong{font-size:1.4rem}.metrics span{color:#8fa9be;font-size:.78rem;margin-top:3px}.badge{display:inline-block;padding:3px 8px;border-radius:999px;background:#24445d;font-size:.75rem}.passed,.completed{background:#16523c}.failed,.failure{background:#7a2532}.indeterminate,.review,.skipped{background:#70531d}.finding{background:#533683}table{width:100%;border-collapse:collapse;font-size:.85rem}th,td{text-align:left;vertical-align:top;padding:10px;border-bottom:1px solid #21415d}th{color:#8fcff2}.action{margin-bottom:8px}.action div{color:#a9bfd0;overflow-wrap:anywhere}.timing{font-size:.75rem}.evidence-links{display:flex;gap:10px;flex-wrap:wrap;margin-top:5px}.evidence-links a{color:#7dd3fc}.empty{padding:14px;background:#10263b;border-radius:8px}@media(max-width:800px){body{padding:16px}.metrics{grid-template-columns:repeat(2,1fr)}table{display:block;overflow-x:auto}}</style></head>
<body><h1>AgentEnvelope Mobile MCP</h1><div class="muted">Operator findings and evidence view, generated ${escapeHtml(date(generatedAt, 'operator generatedAt'))}</div><div class="summary">${summaries.length} retained fleet run(s), ${findingCount} item(s) requiring attention.</div>${runMarkup || '<p class="empty">No fleet reports found.</p>'}</body></html>`;
}
