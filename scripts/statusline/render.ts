import { basename, win32 } from 'node:path';
import { record } from '../../src/backend/quota/quota-model.ts';
import type { BranchInfo } from './workspace.ts';

export const densities = ['compact', 'standard', 'detail'] as const;
export type Density = typeof densities[number];
export function density(value: unknown): Density | undefined {
  return densities.find(mode => mode === value);
}

// Render the public Codex statusline v1 snapshot. No history or account lookup.
// https://github.com/openai/codex/tree/main/codex-rs/skills/src/assets/samples/create-statusline
export function snapshot(input: unknown) {
  const state = record(input), thread = record(state?.thread);
  if (!state || !thread || typeof thread.id !== 'string' || !thread.id) return;
  const cwd = record(thread.workspace)?.cwd;
  return { state, thread, id: thread.id, cwd: typeof cwd === 'string' ? cwd : undefined };
}

function clean(value: unknown) {
  if (typeof value !== 'string' || value.length > 1024) return '';
  return value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').trim();
}
function valid(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
function metric(value: unknown) {
  if (!valid(value) || !Number.isSafeInteger(value)) return '—';
  const scale = value >= 1e6 ? 1e6 : value >= 1e3 ? 1e3 : 1;
  return String(Math.round(value / scale * 10) / 10) + (scale === 1e6 ? 'M' : scale === 1e3 ? 'k' : '');
}
function percent(value: number) {
  if (value > 0 && value < .1) return '<0.1%';
  if (value > 99.9 && value < 100) return '>99.9%';
  return Math.round(value * 10) / 10 + '%';
}
function quotas(account: unknown, now: number) {
  const buckets = record(account)?.rate_limits;
  if (!Array.isArray(buckets)) return [];
  const codex = buckets.map(record).filter(item => item?.limit_id === 'codex');
  if (codex.length !== 1) return [];
  const fields: string[] = [];
  for (const minutes of [300, 10080]) {
    const windows = [codex[0]?.primary_limit, codex[0]?.secondary_limit].map(record)
      .filter(item => item?.window_minutes === minutes);
    const item = windows[0], used = item?.used_percent;
    if (windows.length !== 1 || !valid(used)) continue;
    if (item?.resets_at != null && (!valid(item.resets_at) || item.resets_at * 1000 <= now)) continue;
    fields.push((minutes === 300 ? '5h 余 ' : '周余 ') + percent(Math.max(0, 100 - used)));
  }
  return fields;
}

// Preserve grapheme clusters at both edges, including combining marks and emoji.
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function narrowBranch(name: string, budget: number) {
  const units = Array.from(segmenter.segment(name), ({ segment }) => ({
    segment, columns: /^[\x20-\x7e]$/.test(segment) ? 1 : 2,
  }));
  if (units.reduce((sum, part) => sum + part.columns, 0) <= budget) return name;
  function take(sequence: typeof units, remaining: number) {
    const out: string[] = [];
    for (const part of sequence) {
      remaining -= part.columns;
      if (remaining < 0) break;
      out.push(part.segment);
    }
    return out;
  }
  const first = Math.floor((budget - 1) * .42);
  return take(units, first).join('') + '…' + take(units.reverse(), budget - 1 - first).reverse().join('');
}

const text = (label: string, color = 'primary') => ({ type: 'text', props: { color }, children: [label] });
export function render(input: unknown, mode: Density, git: BranchInfo, columns?: number, hint?: string, now = Date.now()) {
  const view = snapshot(input);
  if (!view) return null;
  const { state, thread, cwd } = view;
  const model = record(thread.model), usage = record(thread.usage), context = record(usage?.context);
  const totals = record(usage?.total), pct = context?.used_percentage;
  const narrow = valid(columns) && columns > 0 && columns < 80;
  const fields: string[] = [];
  if (!narrow && mode !== 'compact') {
    const dir = cwd && (/^[a-z]:\\/i.test(cwd) ? win32.basename(cwd) : basename(cwd));
    fields.push(clean(model?.display_name) || clean(model?.id) || '—', clean(dir));
  }
  if (git?.kind === 'branch') {
    const name = clean(git.name);
    const label = !name ? '—' : narrow ? narrowBranch(name, Math.max(8, Math.min(22, Math.floor(columns / 3)))) : name;
    const extra = mode === 'compact' ? '' : git.changed == null ? ' —' :
      mode === 'standard' ? (git.changed > 0 ? ' ●' : '') : ' · ' + git.changed + ' 个文件';
    fields.push('⎇ ' + label + extra);
  } else if (git?.kind === 'detached') fields.push('提交 ' + git.oid);
  else if (git?.kind === 'unknown') fields.push('⎇ —');
  const hasContext = valid(pct) && pct <= 100;
  fields.push('上下文 ' + (hasContext ? percent(pct) : '—'), ...quotas(state.account, now));
  if (!narrow && mode === 'standard' && totals) fields.push('输出 ' + metric(totals.output_tokens));
  const extra = !narrow && mode === 'detail' && totals ?
    ['输入 ' + metric(totals.total_input_tokens), '输出 ' + metric(totals.output_tokens),
      '缓存读取 ' + metric(totals.cache_read_input_tokens)] : [];
  const ring = hasContext ? ['○', '◔', '◑', '◕', '●'][Math.round(pct / 25)]! : '';
  const version = record(state.app)?.ui_extensions_version ?? 1;
  const notice = clean(hint);
  if (!valid(version) || version < 1) return [ring, ...fields, ...extra, notice].filter(Boolean).join(' · ');
  const row = (items: string[], marker?: string) => ({
    type: 'row', props: { gap: 2, rowGap: 0, wrap: 'wrap' },
    children: [...(marker ? [text(marker, '#a1a2a3')] : []), ...items.filter(Boolean).map(item => text(item))],
  });
  const lines = [row(fields, ring), ...(extra.length ? [row(extra)] : [])];
  if (!notice && lines.length === 1) return lines[0];
  return { type: 'col', props: { gap: 0 }, children: [...lines, ...(notice ? [text(notice)] : [])] };
}
