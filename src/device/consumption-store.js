import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export class InMemoryConsumptionStore {
  constructor() {
    this.keys = new Set();
  }

  async consume(key) {
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    return true;
  }
}

export class FileConsumptionStore {
  constructor({ path }) {
    if (!path?.trim()) throw new Error('consumption store path is required');
    this.path = resolve(path);
    this.keys = new Set();
    this.initialized = null;
  }

  async consume(key) {
    await this.#initialize();
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    try {
      await appendFile(this.path, `${JSON.stringify({ key, consumedAt: new Date().toISOString() })}\n`, {
        encoding: 'utf8',
        flag: 'a',
      });
      return true;
    } catch (error) {
      this.keys.delete(key);
      throw error;
    }
  }

  async #initialize() {
    if (!this.initialized) this.initialized = this.#load();
    return this.initialized;
  }

  async #load() {
    await mkdir(dirname(this.path), { recursive: true });
    let content;
    try {
      content = await readFile(this.path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const [index, line] of content.split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        throw new Error(`consumption store contains invalid JSON on line ${index + 1}`);
      }
      if (typeof entry.key !== 'string' || !entry.key) {
        throw new Error(`consumption store contains an invalid key on line ${index + 1}`);
      }
      this.keys.add(entry.key);
    }
  }
}
