import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const STATE_TYPE = 'agentenvelope.mobileActionIndexState';
const pathOperations = new Map();

function validateRequest({ delegateId, min, max }) {
  if (typeof delegateId !== 'string' || !delegateId.trim()) throw new Error('delegateId is required');
  if (!Number.isSafeInteger(min) || min < 0) throw new Error('action index minimum must be a non-negative safe integer');
  if (!Number.isSafeInteger(max) || max < min) throw new Error('action index maximum must be a safe integer at or above the minimum');
}

function nextIndex(lastAllocated, min, max) {
  if (lastAllocated === undefined) return min;
  if (!Number.isSafeInteger(lastAllocated) || lastAllocated < 0) throw new Error('stored action index is invalid');
  if (lastAllocated >= max) return null;
  return Math.max(min, lastAllocated + 1);
}

function emptyState() {
  return { type: STATE_TYPE, version: 1, delegates: [] };
}

function parseState(content) {
  let state;
  try {
    state = JSON.parse(content);
  } catch {
    throw new Error('action index store contains invalid JSON');
  }
  if (state?.type !== STATE_TYPE || state.version !== 1 || !Array.isArray(state.delegates)) {
    throw new Error('action index store has an unsupported format');
  }
  const seen = new Set();
  for (const entry of state.delegates) {
    if (typeof entry?.delegateId !== 'string' || !entry.delegateId) {
      throw new Error('action index store contains an invalid delegate id');
    }
    if (seen.has(entry.delegateId)) throw new Error('action index store contains a duplicate delegate id');
    if (!Number.isSafeInteger(entry.lastAllocated) || entry.lastAllocated < 0) {
      throw new Error('action index store contains an invalid allocated index');
    }
    seen.add(entry.delegateId);
  }
  return state;
}

async function serializeForPath(path, operation) {
  const previous = pathOperations.get(path) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  const tail = current.catch(() => {});
  pathOperations.set(path, tail);
  try {
    return await current;
  } finally {
    if (pathOperations.get(path) === tail) pathOperations.delete(path);
  }
}

export class InMemoryActionIndexStore {
  constructor() {
    this.lastAllocated = new Map();
  }

  async reserve(request) {
    validateRequest(request);
    const { delegateId, min, max } = request;
    const actionIndex = nextIndex(this.lastAllocated.get(delegateId), min, max);
    if (actionIndex === null || actionIndex > max) return null;
    this.lastAllocated.set(delegateId, actionIndex);
    return actionIndex;
  }
}

export class FileActionIndexStore {
  constructor({ path }) {
    if (!path?.trim()) throw new Error('action index store path is required');
    this.path = resolve(path);
  }

  async reserve(request) {
    validateRequest(request);
    return serializeForPath(this.path, async () => {
      const state = await this.#read();
      const entry = state.delegates.find((item) => item.delegateId === request.delegateId);
      const actionIndex = nextIndex(entry?.lastAllocated, request.min, request.max);
      if (actionIndex === null || actionIndex > request.max) return null;

      if (entry) {
        entry.lastAllocated = actionIndex;
        entry.updatedAt = new Date().toISOString();
      } else {
        state.delegates.push({
          delegateId: request.delegateId,
          lastAllocated: actionIndex,
          updatedAt: new Date().toISOString(),
        });
      }
      await this.#write(state);
      return actionIndex;
    });
  }

  async #read() {
    let content;
    try {
      content = await readFile(this.path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyState();
      throw error;
    }
    return parseState(content);
  }

  async #write(state) {
    await mkdir(dirname(this.path), { recursive: true });
    const temporaryPath = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      await rename(temporaryPath, this.path);
    } finally {
      await rm(temporaryPath, { force: true });
    }
  }
}
