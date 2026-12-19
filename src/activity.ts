import { isAbsolute, normalize } from 'node:path';

export type Task = 'unknown' | 'busy' | 'idle';
export type Activity = { cwd: string; roots: string[]; task: Task; epoch: number };

export function localPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(value)) return;
  const path = normalize(value);
  if (process.platform !== 'win32') return isAbsolute(path) ? path : undefined;
  const plain = path.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
  if (/^[a-z]:\\[^:"*?<>|]*$/i.test(plain)) return plain;
}

// Consume only binding and lifecycle fields from the existing incremental reader.
// An arbitrary last event (or the absence of a stop button) cannot prove idle.
export class SessionActivity {
  #active = new Set<string>();
  #cwd: string;
  #roots: string[] = [];
  #task: Task = 'unknown';
  #epoch = 0;

  constructor(cwd: string) { this.#cwd = localPath(cwd) ?? ''; }

  snapshot(complete: boolean): Activity {
    return { cwd: this.#cwd, roots: [...this.#roots], task: complete ? this.#task : 'unknown', epoch: this.#epoch };
  }

  skipped() {
    this.#task = 'unknown';
    this.#active.clear();
    this.#epoch++;
  }

  add(row: { type?: string; payload?: Record<string, unknown> } | undefined) {
    if (!row?.type) return this.skipped();
    const p = row.payload;
    if (row.type === 'session_meta' || row.type === 'turn_context') {
      if (p && typeof p === 'object' && 'cwd' in p) {
        const cwd = localPath(p.cwd) ?? '';
        if (cwd !== this.#cwd) {
          this.#cwd = cwd;
          if (this.#task === 'idle') this.skipped();
          else this.#epoch++;
        }
      }
      if (Array.isArray(p?.runtime_workspace_roots)) {
        this.#roots = [...new Set(p.runtime_workspace_roots.map(localPath).filter((v): v is string => !!v))];
      }
      return;
    }
    if (row.type !== 'event_msg') return;
    if (typeof p?.type !== 'string') return this.skipped();
    const id = p.turn_id;
    if (p.type === 'task_started') {
      if (typeof id !== 'string' || !id || this.#active.size >= 32) return this.skipped();
      this.#epoch++;
      this.#active.add(id);
      this.#task = 'busy';
    } else if (p.type === 'task_complete' || p.type === 'turn_aborted') {
      if (typeof id !== 'string' || !this.#active.delete(id)) return this.skipped();
      this.#task = this.#active.size ? 'busy' : 'idle';
      this.#epoch++;
    } else if (p.type === 'user_message' && this.#task !== 'busy') {
      this.skipped();
    }
  }
}
