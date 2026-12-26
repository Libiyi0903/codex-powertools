import { createHmac, randomBytes } from 'node:crypto';
import { localOwner } from '../../adapters/local-session/usage-index.ts';
import { usageRecord, projectRef, combineProject } from '../../adapters/local-session/usage-records.ts';
import type { Creator, ProjectRef } from '../../adapters/local-session/usage-records.ts';
import { UsageTrace } from '../../adapters/local-session/usage-trace.ts';
import type { QuotaOwner } from '../../contracts/quota.ts';

// Process-private join keys allow a union across related tasks without
// passing a provider identifier to the task service or persisting a mapping.
const usageKey = randomBytes(32);
type Row = Record<string, unknown>;
function key(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.length <= 192 && !/\s/.test(value);
}

// The reader already validated the thread pointer. Verify the two additional
// fields in this same file, rather than re-opening its path on a later tick.
export class MetricsEvidence {
  readonly #thread: string;
  readonly #projects = new Map<string, ProjectRef | null>();
  #creator?: Creator;
  #trace = new UsageTrace();
  #denied = false;
  #turn?: string;
  #incomplete = false;

  constructor(thread: string) {
    this.#thread = thread;
  }

  matches(salt: string, owner: QuotaOwner) {
    if (this.#denied || !this.#creator || !salt || !owner?.binding || !owner.member) return false;
    const verified = localOwner(salt, this.#creator.account, this.#creator.user);
    return owner.binding === verified.binding && owner.member === verified.member;
  }

  waitPartition(salt: string, owner: QuotaOwner, installKey: Buffer) {
    if (!this.matches(salt, owner) || !this.#creator || !Buffer.isBuffer(installKey) || !installKey.length) return;
    return createHmac('sha256', installKey)
      .update(JSON.stringify(['wait-v1', this.#creator.account, this.#creator.user])).digest('hex');
  }

  deny() { this.#denied = true; }

  revision() {
    this.#turn = undefined;
  }

  skipped() {
    this.#incomplete = true;
  }

  add(row: { type?: unknown; payload?: Row; timestamp?: unknown } | undefined) {
    if (this.#denied) return;
    const p = row?.payload;
    if (!p || !row) { this.skipped(); return; }
    if (row.type === 'session_meta') {
      const account = p.creator_account_id, user = p.creator_user_id;
      if (p.id !== this.#thread || p.account_scoped !== true || !key(account) || !key(user) ||
          (this.#creator && (account !== this.#creator.account || user !== this.#creator.user))) {
        this.deny();
      } else this.#creator = { account, user };
      return;
    }
    if (!this.#creator) return;
    if (p.thread_id != null && p.thread_id !== this.#thread) {
      if (row.type === 'token_usage_record' || row.type === 'compacted') this.skipped();
      return;
    }
    if (row.type === 'event_msg' && (p.type === 'task_started' || p.type === 'turn_started')) {
      if (this.#turn !== p.turn_id) this.#trace = new UsageTrace();
      this.#turn = key(p.turn_id) ? p.turn_id : undefined;
      this.#incomplete = false;
    }
    if (row.type === 'turn_context' && key(p.turn_id) && p.cwd != null &&
        this.#projects.size < 32768) {
      this.#projects.set(p.turn_id, combineProject(this.#projects.get(p.turn_id), projectRef(p.cwd, this.#creator)));
    }
    if (row.type === 'event_msg' && p.type === 'raw_response_completed' && key(p.response_id) &&
        p.guardian && typeof p.guardian === 'object' && !Array.isArray(p.guardian)) {
      this.#trace.guardian(p.response_id);
    }
    if (row.type !== 'token_usage_record') return;
    const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
    const usage = usageRecord(p, this.#thread, at, 0, false);
    if (!usage) { this.skipped(); return; }
    if (usage.turn === this.#turn) this.#trace.record(usage);
  }

  taskProject(turn: string) {
    if (this.#turn === turn && !this.#denied) return this.#projects.get(turn)?.name;
  }

  turnUsage(turn: string) {
    if (this.#denied || this.#incomplete || turn !== this.#turn) return;
    return this.#trace.turnUsage(turn, id => createHmac('sha256',usageKey).update(id).digest('hex'));
  }
}
