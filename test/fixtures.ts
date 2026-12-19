import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';

export const threadA = '019cf000-0000-7000-8000-000000000001';
export const threadB = '019cf000-0000-7000-8000-000000000002';

// Synthetic only. The same rollup drives the click-through preview and the
// disposable desktop test, without reading any real session or account.
export function exampleRows() {
  const rows: unknown[] = [];
  const event = (type: string, data = {}) => rows.push({ type: 'event_msg', payload: { type, ...data } });
  const content = (type: string, data = {}) => rows.push({ type: 'response_item', payload: { type, ...data } });
  const speeds = [31, 37, 34, 43, 47, 32, 39, 46, 49, 44, 39, 43, 54, 51, 45, 48];
  const ratios = [64, 73, 86, 82, 80, 90, 87, 80, 68, 73, 82, 91, 79, 86, 91, 88];
  let inputs = 0, outputs = 0, cached = 0;
  for (const [i, speed] of speeds.entries()) {
    const turn_id = 'turn-' + i;
    const time = 100000 * (i + 1);
    event('task_started', { turn_id, model_context_window: 258400 });
    if (i === 4) event('item_completed', { item: { type: 'ContextCompaction', id: 'c1' } });
    rows.push({ type: 'turn_context', payload: { turn_id, model: 'gpt-6' } });
    event('item_completed', { turn_id, item: { type: 'UserMessage', id: 'u' + i }, completed_at_ms: time });
    if (i === 4) {
      content('message', { role: 'developer', content: 'a'.repeat(4 * 18240) });
      content('message', { role: 'user', content: 'b'.repeat(4 * 32400) });
      content('message', { role: 'user', content: '<skill>' + 'e'.repeat(4 * 6400) + '</skill>' });
      content('function_call', { arguments: 'c'.repeat(4 * 9650) });
      content('function_call_output', { output: 'd'.repeat(4 * 48320) });
    }
    event('item_completed', { turn_id, item: { type: 'AgentMessage', id: 'a' + i },
      started_at_ms: time + 1650, completed_at_ms: time + 5650, content_token_count: speed * 4 });
    const input = 6400 + i * 8750;
    const hit = Math.floor(input * ratios[i]! / 100);
    const output = i === speeds.length - 1 ? 594 : speed * 9;
    inputs += input;
    cached += hit;
    outputs += output;
    event('token_count', { info: {
      model_context_window: 258400,
      last_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: hit, total_tokens: input + output },
      total_token_usage: { input_tokens: inputs, output_tokens: outputs, cached_input_tokens: cached, total_tokens: inputs + outputs },
    } });
    event('task_complete', { turn_id, time_to_first_token_ms: 831 });
  }
  return rows;
}

export async function tempdir(t: TestContext) {
  const parent = await realpath(tmpdir());
  const path = await mkdtemp(join(parent, 'powertools-unit-'));
  t.after(async () => {
    const target = await realpath(path);
    if (target !== path || dirname(target) !== parent || !basename(target).startsWith('powertools-unit-')) {
      throw new Error('Unexpected cleanup target');
    }
    await rm(target, { recursive: true, force: true });
  });
  return path;
}

export async function makeSession(home: string, id: string, folder: string, time = '12-00-00') {
  const date = new Date(parseInt(id.replaceAll('-', '').slice(0, 12), 16));
  const day = date.toISOString().slice(0, 10);
  const directory = join(home, 'sessions', ...day.split('-'));
  await mkdir(directory, { recursive: true });
  const file = join(directory, 'rollout-' + day + 'T' + time + '-' + id + '.jsonl');
  const cwd = join(home, folder);
  const meta = { type: 'session_meta', payload: { id, cwd, other: 'not-for-output' } };
  await writeFile(file, JSON.stringify(meta) + '\n' + '{"type":"test","payload":"private"}\n');
  return { file, cwd };
}
