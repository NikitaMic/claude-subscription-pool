// Persistence for a pool's readings and limit stops: one small JSON document.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * A store that keeps the pool's state in a JSON file, written atomically and readable only by you.
 * It holds account ids, usage readings and limit stops, never credentials. One process per file.
 */
export function fileStore(path) {
  if (typeof path !== 'string' || !path) throw new TypeError('fileStore needs a file path');
  return {
    load() {
      let raw;
      try { raw = readFileSync(path, 'utf8'); } catch (error) {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      }
      try { return JSON.parse(raw); } catch { return undefined; } // a damaged file starts over
    },
    save(state) {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(state, null, 1)}\n`, { mode: 0o600 });
      renameSync(tmp, path);
    },
  };
}
