import { createHmac } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import type { ExportTurn } from '../../contracts/enhancements.ts';
import type { QuotaOwner } from '../../contracts/quota.ts';
import { followsHistory, historyChunks, type HistorySlice } from './rollout-history.ts';
import { resolveThread, type Workspace } from './thread-index.ts';
import { localOwner, ownedRollout } from './usage-index.ts';

type Row = Record<string, unknown>;

function check(value: unknown): asserts value {
  if (!value) throw new Error('Unverified chat export');
}

function record(value: unknown): Row {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as Row;
}

function text(value: unknown): string {
  check(typeof value === 'string' && !value.includes('\0') && value.isWellFormed());
  return value;
}

// Only display events qualify. Raw response_item messages can contain injected
// instructions even with role=user. Never recover missing content from them.
class VisibleTurn {
  readonly id: string;
  #users: string[] = [];
  #attachments: string[] = [];
  #answer?: string;
  #unphased?: string;
  #items = new Set<string>();
  #format?: 'legacy' | 'items';

  constructor(id: string) {
    this.id = id;
  }

  #attachment(kind: string) {
    check(this.#attachments.length < 128);
    this.#attachments.push(kind + ' ' + (this.#attachments.length + 1) + '（未附内容）');
  }

  #message(user: boolean, message: string, item: Row) {
    check(item.hidden !== true && item.visible !== false && item.redacted !== true);
    if (user) {
      check(this.#answer === undefined);
      this.#users.push(message);
      return;
    }
    if (item.phase === 'commentary' || item.phase === 'partial_answer' || item.delivery === 'async') return;
    if (item.moderation != null) {
      const moderation = record(item.moderation);
      check(moderation.moderated === false && moderation.display == null);
    }
    check(item.rendering == null && item.content_format == null && item.delivery == null);
    if (item.phase == null) this.#unphased = message;
    else {
      check(item.phase === 'final_answer' && this.#answer === undefined);
      this.#answer = message;
    }
  }

  add(event: Row, thread: string) {
    check(event.turn_id == null || event.turn_id === this.id);
    if (event.type === 'item_completed') {
      const item = record(event.item);
      if (item.type !== 'UserMessage' && item.type !== 'AgentMessage') return;
      check(event.thread_id === thread && event.turn_id === this.id && this.#format !== 'legacy');
      this.#format = 'items';
      const id = text(item.id);
      check(id && !this.#items.has(id) && Array.isArray(item.content));
      this.#items.add(id);
      const user = item.type === 'UserMessage';
      const parts: string[] = [];
      for (const content of item.content) {
        const part = record(content);
        if (part.type === (user ? 'text' : 'Text')) parts.push(text(part.text));
        else if (user && (part.type === 'image' || part.type === 'local_image')) this.#attachment('图片');
        else if (user && (part.type === 'audio' || part.type === 'local_audio')) this.#attachment('音频');
        else if (user && (part.type === 'mention' || part.type === 'skill')) this.#attachment('引用');
        else throw new Error('Unsupported message content');
      }
      this.#message(user, parts.join(''), item);
    } else {
      check(this.#format !== 'items');
      this.#format = 'legacy';
      const user = event.type === 'user_message';
      if (user) {
        for (const key of ['images', 'file_ids', 'local_images', 'audio', 'audio_file_ids', 'local_audio']) {
          const files = event[key] ?? [];
          check(Array.isArray(files));
          for (const _ of files) this.#attachment('附件');
        }
      }
      this.#message(user, text(event.message), event);
    }
  }

  finish(event: Row, key: string): ExportTurn | undefined {
    const user = this.#users.join('\n\n');
    // With older providers an unphased intermediate message is not a final
    // answer. Require independent confirmation from that same turn's end.
    const last = event.last_agent_message;
    const assistant = this.#answer ?? (last != null && this.#unphased === last ? this.#unphased : '');
    if (!this.#users.length) {
      check(!assistant && !last);
      return;
    }
    check(user.length || this.#attachments.length);
    check(assistant || event.type === 'turn_aborted' || event.error != null);
    check(!assistant || !last || assistant === last);
    return { key, user, assistant, ...(this.#attachments.length ? { attachments: this.#attachments } : {}) };
  }
}

async function* lines(chunks: AsyncIterable<Buffer>, current: () => boolean) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parts: Buffer[] = [];
  let length = 0;
  for await (const chunk of chunks) {
    check(current());
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf(10, start);
      const piece = chunk.subarray(start, end < 0 ? chunk.length : end);
      length += piece.length;
      check(length <= 16 * 1024 * 1024);
      parts.push(piece);
      if (end < 0) break;
      const raw = parts.length === 1 ? piece : Buffer.concat(parts, length);
      parts.length = length = 0;
      start = end + 1;
      // Large tool outputs, image payloads and prompt envelopes are not chat.
      if (/^\s*\{(?:\s*"timestamp"\s*:\s*"[^"]+",)?\s*"type"\s*:\s*"(?:response_item|token_usage_record|turn_context|compacted)"/.test(raw.toString('utf8', 0, 180))) continue;
      yield record(JSON.parse(decoder.decode(raw)));
    }
  }
  check(!parts.length);
}

async function stamp(path: string) {
  check(await realpath(path) === path);
  const s = await lstat(path, { bigint: true });
  check(s.isFile());
  return { bytes: Number(s.size), mark: [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/') };
}

// Resolve the current index independently of the caller's cached reader. A
// reverted thread retains only a prefix of each ancestor, not its whole file.
export async function visibleChat(workspace: Workspace, salt: string, owner: Required<QuotaOwner>,
    current: () => boolean, home: string, selected?: ReadonlySet<string>) {
  const { threadId, rollout, cwd } = workspace;
  async function snapshot() {
    check(current());
    const result = await resolveThread(threadId, home);
    check(result.state === 'bound' && result.workspace.cwd === cwd && result.workspace.rollout === rollout &&
      !result.workspace.historyIncomplete && current() && ownedRollout(home, salt, owner, threadId, rollout));
    return { history: result.workspace.history ?? [], ...await stamp(rollout) };
  }
  const before = await snapshot();
  check(before.bytes > 0 && before.history.reduce((n, slice) => n + slice.bytes, before.bytes) <= 256 * 1024 * 1024);
  const keys: string[] = [];
  const turns: ExportTurn[] = [];
  const seen = new Set<string>();
  let previous: HistorySlice | undefined, size = 0;
  for (const slice of [...before.history, undefined]) {
    check(current());
    const chunks = slice ? historyChunks(slice) : createReadStream(rollout, { end: before.bytes - 1 });
    let header = false, turn: VisibleTurn | undefined;
    for await (const row of lines(chunks, current)) {
      if (!header) {
        const meta = record(row.payload);
        check(row.type === 'session_meta' && meta.id === threadId && meta.account_scoped === true &&
          followsHistory(meta, previous) && !meta.forked_from_id);
        const pair = localOwner(salt, text(meta.creator_account_id), text(meta.creator_user_id));
        check(pair.binding === owner.binding && pair.member === owner.member);
        header = true;
        continue;
      }
      check(typeof row.type === 'string' && row.type !== 'session_meta');
      if (row.type !== 'event_msg') continue;
      const e = record(row.payload);
      check(typeof e.type === 'string' && (e.thread_id == null || e.thread_id === threadId));
      if (e.type === 'task_started' || e.type === 'turn_started') {
        const id = text(e.turn_id);
        check(!turn && id && !seen.has(id) && seen.size < 5000);
        seen.add(id);
        turn = new VisibleTurn(id);
      } else if (e.type === 'task_complete' || e.type === 'turn_complete' || e.type === 'turn_aborted') {
        check(turn && turn.id === e.turn_id);
        const output = turn.finish(e, String(keys.length + 1));
        if (output) keys.push(output.key);
        if (output && (!selected || selected.has(output.key))) {
          size += Buffer.byteLength(JSON.stringify(output));
          check(size <= 2 * 1024 * 1024);
          turns.push(output);
        }
        turn = undefined;
      } else if (e.type === 'user_message' || e.type === 'agent_message' || e.type === 'item_completed') {
        check(turn);
        turn.add(e, threadId);
      } else check(e.type !== 'thread_rolled_back' && e.type !== 'thread_reverted' && e.type !== 'turn_moderation_metadata');
    }
    check(header && !turn);
    previous = slice;
  }
  check(JSON.stringify(before) === JSON.stringify(await snapshot()) && keys.length && current());
  const version = createHmac('sha256', salt)
    .update(JSON.stringify([threadId, rollout, owner, before, [...seen]])).digest('hex');
  return { keys, turns, version };
}
