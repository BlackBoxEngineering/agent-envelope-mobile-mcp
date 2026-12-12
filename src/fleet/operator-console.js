import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const LOOPBACK_HOST = '127.0.0.1';
const SAFE_DEVICE_ID = /^[a-zA-Z0-9_.:-]{1,128}$/;
const MAX_BODY_BYTES = 4 * 1024;
const MAX_EVENTS = 256;
const CONTROL_ACTIONS = new Set([
  'pause_campaign',
  'resume_campaign',
  'revoke_campaign',
  'pause_device',
  'resume_device',
  'take_over_device',
  'revoke_device',
]);

function json(response, statusCode, body) {
  response.writeHead(statusCode, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
  });
  response.end(`${JSON.stringify(body)}\n`);
}

function boundedStatus(dispatcher) {
  const status = dispatcher.getStatus();
  return {
    campaignStatus: status.campaignStatus,
    running: status.running,
    devices: status.devices.map(({ deviceId, status: deviceStatus, reason, activeScenarioId }) => ({
      deviceId,
      status: deviceStatus,
      reason,
      activeScenarioId,
    })),
  };
}

async function readJson(request) {
  const contentType = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw Object.assign(new Error('content type is invalid'), { statusCode: 415 });
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('request body is too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('request body is invalid'), { statusCode: 400 });
  }
}

function applyControl(dispatcher, command) {
  if (!command || typeof command !== 'object' || Array.isArray(command)
    || !CONTROL_ACTIONS.has(command.action)
    || Object.keys(command).some((key) => !['action', 'deviceId'].includes(key))) {
    throw Object.assign(new Error('operator command is invalid'), { statusCode: 400 });
  }
  const deviceAction = command.action.endsWith('_device') || command.action === 'take_over_device';
  if (deviceAction !== (command.deviceId !== undefined)) {
    throw Object.assign(new Error('operator command target is invalid'), { statusCode: 400 });
  }
  if (deviceAction && !SAFE_DEVICE_ID.test(command.deviceId)) {
    throw Object.assign(new Error('operator device id is invalid'), { statusCode: 400 });
  }
  switch (command.action) {
    case 'pause_campaign': dispatcher.pauseCampaign(); break;
    case 'resume_campaign': dispatcher.resumeCampaign(); break;
    case 'revoke_campaign': dispatcher.revokeCampaign(); break;
    case 'pause_device': dispatcher.pauseDevice(command.deviceId); break;
    case 'resume_device': dispatcher.resumeDevice(command.deviceId); break;
    case 'take_over_device': dispatcher.takeOverDevice(command.deviceId); break;
    case 'revoke_device': dispatcher.revokeDevice(command.deviceId); break;
    default: throw Object.assign(new Error('operator command is invalid'), { statusCode: 400 });
  }
}

function renderConsole({ token, nonce }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AgentEnvelope Mobile MCP operator console</title>
<style nonce="${nonce}">:root{color-scheme:dark;font-family:Inter,system-ui,sans-serif;background:#07111f;color:#e7f4ff}body{margin:0 auto;padding:32px;max-width:1100px}h1{margin:0 0 8px}.muted{color:#8fa9be}.panel{margin:24px 0;padding:20px;border:1px solid #285579;border-radius:14px;background:#0a1828}.status{display:inline-block;padding:4px 10px;border-radius:999px;background:#24445d}.active{background:#16523c}.paused{background:#70531d}.revoked{background:#7a2532}.controls{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px}button{padding:9px 13px;border:1px solid #4b83aa;border-radius:7px;background:#123451;color:#e7f4ff;cursor:pointer}button.danger{border-color:#a74958;background:#5c1d28}.devices{display:grid;gap:12px}.device{padding:14px;background:#10263b;border-radius:9px}.device header{display:flex;justify-content:space-between;gap:12px}.detail{font-size:.85rem;color:#a9bfd0;margin-top:5px}#message{min-height:1.4em;margin-top:12px;color:#8fcff2}@media(max-width:700px){body{padding:16px}.device header{display:block}}</style></head>
<body><h1>AgentEnvelope Mobile MCP</h1><div class="muted">Live, loopback-only fleet controls. Closing this run closes the console.</div>
<section class="panel"><h2>Campaign <span id="campaign-status" class="status">loading</span></h2><div id="run-state" class="detail"></div><div class="controls"><button data-action="pause_campaign">Pause campaign</button><button data-action="resume_campaign">Resume campaign</button><button class="danger" data-action="revoke_campaign">Revoke campaign</button></div><div id="message"></div></section>
<section class="panel"><h2>Devices</h2><div id="devices" class="devices"></div></section>
<script nonce="${nonce}">const token=${JSON.stringify(token)};history.replaceState(null,'',location.pathname);const message=document.querySelector('#message');function statusBadge(value){const element=document.createElement('span');element.className='status '+value;element.textContent=value;return element}async function request(path,options={}){const response=await fetch(path,{...options,headers:{...options.headers,'x-ae-operator-token':token}});const body=await response.json();if(!response.ok)throw new Error(body.error||'request_failed');return body}async function control(action,deviceId){if(action.startsWith('revoke_')&&!confirm('Revoke this target for the rest of the run?'))return;message.textContent='Applying '+action.replaceAll('_',' ')+'...';try{await request('/api/control',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(deviceId?{action,deviceId}:{action})});message.textContent='Control applied.';await refresh()}catch(error){message.textContent='Control failed: '+error.message}}function button(label,action,deviceId,danger=false){const element=document.createElement('button');element.textContent=label;element.dataset.action=action;if(deviceId)element.dataset.deviceId=deviceId;if(danger)element.className='danger';return element}async function refresh(){try{const state=await request('/api/status');const campaign=document.querySelector('#campaign-status');campaign.replaceWith(statusBadge(state.campaignStatus));document.querySelector('.panel .status').id='campaign-status';document.querySelector('#run-state').textContent=state.running?'Fleet run active':'Fleet run idle';const devices=document.querySelector('#devices');devices.replaceChildren(...state.devices.map(device=>{const item=document.createElement('article');item.className='device';const header=document.createElement('header');const title=document.createElement('strong');title.textContent=device.deviceId;header.append(title,statusBadge(device.status));const detail=document.createElement('div');detail.className='detail';detail.textContent=(device.activeScenarioId?'Active scenario: '+device.activeScenarioId:'No active scenario')+(device.reason?' | '+device.reason:'');const controls=document.createElement('div');controls.className='controls';controls.append(button('Pause','pause_device',device.deviceId),button('Take over','take_over_device',device.deviceId),button('Resume','resume_device',device.deviceId),button('Revoke','revoke_device',device.deviceId,true));item.append(header,detail,controls);return item}))}catch(error){message.textContent='Status unavailable: '+error.message}}document.addEventListener('click',event=>{const target=event.target.closest('button[data-action]');if(target)control(target.dataset.action,target.dataset.deviceId)});refresh();setInterval(refresh,1000);</script></body></html>`;
}

export function createFleetOperatorConsole({
  dispatcher,
  host = LOOPBACK_HOST,
  port = 0,
  token = randomBytes(32).toString('hex'),
  clock = () => Date.now(),
} = {}) {
  if (!dispatcher
    || typeof dispatcher.getStatus !== 'function'
    || typeof dispatcher.pauseCampaign !== 'function'
    || typeof dispatcher.resumeCampaign !== 'function'
    || typeof dispatcher.revokeCampaign !== 'function'
    || typeof dispatcher.pauseDevice !== 'function'
    || typeof dispatcher.resumeDevice !== 'function'
    || typeof dispatcher.takeOverDevice !== 'function'
    || typeof dispatcher.revokeDevice !== 'function') throw new Error('fleet operator dispatcher is invalid');
  if (host !== LOOPBACK_HOST) throw new Error('fleet operator console must bind to IPv4 loopback');
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('fleet operator console port is invalid');
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new Error('fleet operator console token is invalid');
  if (typeof clock !== 'function') throw new Error('fleet operator console clock is invalid');
  const nonce = randomUUID().replaceAll('-', '');
  const events = [];
  let started = false;
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', `http://${LOOPBACK_HOST}`);
      const suppliedToken = request.headers['x-ae-operator-token'] ?? url.searchParams.get('token');
      if (suppliedToken !== token) return json(response, 401, { error: 'unauthorized' });
      if (request.method === 'GET' && url.pathname === '/') {
        response.writeHead(200, {
          'cache-control': 'no-store',
          'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
          'content-type': 'text/html; charset=utf-8',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'DENY',
        });
        response.end(renderConsole({ token, nonce }));
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/status') return json(response, 200, boundedStatus(dispatcher));
      if (request.method === 'POST' && url.pathname === '/api/control') {
        if (events.length >= MAX_EVENTS) return json(response, 429, { error: 'control_limit_reached' });
        const command = await readJson(request);
        applyControl(dispatcher, command);
        const status = boundedStatus(dispatcher);
        const eventTime = new Date(clock());
        if (!Number.isFinite(eventTime.getTime())) throw new Error('fleet operator console time is invalid');
        const device = command.deviceId
          ? status.devices.find((item) => item.deviceId === command.deviceId)
          : null;
        events.push({
          type: 'agentenvelope.mobileOperatorIntervention',
          version: 1,
          sequence: events.length,
          at: eventTime.toISOString(),
          action: command.action,
          deviceId: command.deviceId ?? null,
          resultingCampaignStatus: status.campaignStatus,
          resultingDeviceStatus: device?.status ?? null,
          resultingDeviceReason: device?.reason ?? null,
        });
        return json(response, 200, status);
      }
      return json(response, 404, { error: 'not_found' });
    } catch (error) {
      return json(response, error?.statusCode ?? 400, { error: 'invalid_request' });
    }
  });
  return {
    async start() {
      if (started) throw new Error('fleet operator console is already started');
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      started = true;
      const address = server.address();
      return {
        host,
        port: address.port,
        url: `http://${host}:${address.port}/?token=${token}`,
      };
    },
    async close() {
      if (!started) return;
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      started = false;
    },
    getEvents() {
      return structuredClone(events);
    },
  };
}
