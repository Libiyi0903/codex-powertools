import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { localPath } from '../../src/backend/session/session-activity.ts';
import { serverName, toolName } from './provider.ts';

export interface StatuslineState {
  state: 'available' | 'custom' | 'registered' | 'blocked' | 'conflict';
  reason: string;
}
const available: StatuslineState = { state: 'available', reason: '可启用 Powertools 底栏' };
const custom: StatuslineState = { state: 'custom', reason: '已有自定义底栏。保留现有设置，确认替换后可运行 codex-pt statusline enable --replace。' };
const registered: StatuslineState = { state: 'registered', reason: '已注册并设置为首选。请在新开的 codex 中核验底栏，必要时通过 /statusline 选择 Codex Powertools。' };
const blocked: StatuslineState = { state: 'blocked', reason: '当前配置关闭了自定义底栏，未更改策略。' };
const conflict: StatuslineState = { state: 'conflict', reason: '底栏配置存在冲突或不可访问，已保留原有配置。请检查 /statusline 和 MCP 注册。' };
const begin = '# >>> codex-powertools statusline ';
const end = '# <<< codex-powertools statusline';
const saved = '# codex-powertools previous: ';
const table = 'mcp_servers.' + serverName;
const selection = 'tui.status_line_provider';

function fail(): never { throw new Error('Unsupported or conflicting Codex configuration'); }
function lines(body: string) { return body.split(/(?<=\n)/); }

// Scan TOML statement boundaries, without parsing unrelated values or rewriting
// the user's file. Never treat text inside multi-line strings/arrays as a key.
function statements(body: string) {
  const rows = lines(body);
  const entries: Array<{ path: string; line: number; header: boolean; value: string }> = [];
  let section = '', quoted = '', depth = 0, first = 0, fragment = '';
  for (let line = 0; line < rows.length; line++) {
    const row = rows[line]!;
    let clean = '';
    for (let i = 0; i < row.length; i++) {
      const c = row[i]!;
      if (quoted) {
        if (c === '\\' && quoted[0] === '"') { clean += c + (row[++i] ?? ''); continue; }
        if (row.startsWith(quoted, i)) {
          clean += quoted;
          i += quoted.length - 1;
          quoted = '';
        } else clean += c;
      } else if (c === '#') break;
      else if (c === '"' || c === "'") {
        quoted = row.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
        clean += quoted;
        i += quoted.length - 1;
      } else {
        if (c === '[' || c === '{') depth++;
        if (c === ']' || c === '}') depth--;
        if (depth < 0) fail();
        clean += c;
      }
    }
    if (quoted.length === 1) fail();
    fragment += clean;
    if (depth || quoted) continue;
    const current = fragment.trim();
    if (current) {
      const header = current.startsWith('[');
      const split = current.indexOf('=');
      if (!header && split < 1) fail();
      const key = header ? current.replace(/^\[\[?|\]\]?$/g, '') : current.slice(0, split);
      const nested = key.trim().replace(/['"]/g, '').replace(/\s*\.\s*/g, '.');
      if (header) section = nested;
      const path = header || !section ? nested : section + '.' + nested;
      // Duplicating an existing table/inline map would break the whole config.
      if (path === table || path.startsWith(table + '.') || (!header && ['tui', 'mcp_servers', 'features'].includes(path))) fail();
      if (path === selection || path.startsWith(selection + '.')) {
        if (first !== line || ![selection, selection + '.server', selection + '.tool'].includes(path)) fail();
      }
      entries.push({ path, line: first, header, value: header ? '' : current.slice(split + 1).trim() });
    }
    first = line + 1;
    fragment = '';
  }
  if (quoted || depth) fail();
  return entries;
}

function plan(body: string) {
  if (body.includes(begin) || body.includes(end) || body.includes(saved)) fail();
  const items = statements(body);
  const off = items.some(item => item.path === 'features.tui_extensions_statusline' && item.value === 'false');
  const previous = items.filter(item => item.path === selection || item.path.startsWith(selection + '.'));
  const configured = previous.length > 0 || items.some(item => item.path === 'tui.status_line');
  return { state: off ? blocked : configured ? custom : available, previous: new Set(previous.map(item => item.line)) };
}

// Keep only the original provider statements commented in place. No copy of
// config.toml (which may contain credentials) is stored in the project.
function managedBlock(root: string, previous: string[], separator: boolean, nl: string) {
  const entry = join(root, 'scripts', 'codex-pt.ts');
  const digest = createHash('sha256').update(previous.join('\n')).digest('hex');
  return [
    begin + Number(separator) + ' ' + digest,
    '[' + table + ']',
    'command = ' + JSON.stringify(process.execPath),
    'args = ' + JSON.stringify([entry, 'statusline', 'serve']),
    '[' + selection + ']',
    'server = ' + JSON.stringify(serverName),
    'tool = ' + JSON.stringify(toolName),
    end, '',
  ].join(nl);
}

export function editStatusline(body: string, root: string, action: 'inspect' | 'enable' | 'disable', replace = false) {
  const nl = body.includes('\r\n') ? '\r\n' : '\n';
  const start = body.indexOf(begin);
  if (start !== -1) {
    const separator = body[start + begin.length] === '1';
    const previous = lines(body).filter(line => line.startsWith(saved)).map(line => line.slice(saved.length).trimEnd());
    const expected = managedBlock(root, previous, separator, nl);
    if (!body.startsWith(expected, start) || (start > 0 && body[start - 1] !== '\n')) fail();
    const tail = body.slice(start + expected.length);
    const unmarked = body.slice(0, start - (separator && !tail ? nl.length : 0)) + tail;
    const source = lines(unmarked).map(line => line.startsWith(saved) ? line.slice(saved.length) : line).join('');
    const prior = plan(source);
    // An owner edit or another installation must never be silently undone.
    const restored = lines(source).filter((_, i) => prior.previous.has(i)).map(line => line.trimEnd());
    if (JSON.stringify(restored) !== JSON.stringify(previous)) fail();
    if (action === 'disable') return { body: source, result: prior.state };
    return { body, result: prior.state.state === 'blocked' ? blocked : registered };
  }
  const prior = plan(body);
  if (action !== 'enable' || prior.state.state === 'blocked' || (prior.state.state === 'custom' && !replace)) {
    return { body, result: prior.state };
  }
  const rows = lines(body), previous: string[] = [];
  for (const i of prior.previous) {
    previous.push(rows[i]!.trimEnd());
    rows[i] = saved + rows[i];
  }
  const separator = body.length > 0 && !body.endsWith('\n');
  const output = rows.join('') + (separator ? nl : '') + managedBlock(root, previous, separator, nl);
  return { body: output, result: registered };
}

async function contents(file: string) {
  try {
    const details = await lstat(file);
    if (!details.isFile() || details.isSymbolicLink() || details.nlink !== 1 || details.size > 2 ** 21) fail();
    return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(await readFile(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

async function configure(root: string, action: 'inspect' | 'enable' | 'disable', replace = false): Promise<StatuslineState> {
  try {
    const home = localPath(process.env.CODEX_HOME || join(homedir(), '.codex'));
    if (!home || !localPath(root)) fail();
    const file = join(home, 'config.toml');
    const before = await contents(file);
    const { body, result } = editStatusline(before, root, action, replace);
    if (before === body) return result;
    await mkdir(dirname(file), { recursive: true });
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, body, { flag: 'wx', mode: 0o600 });
      if (await contents(file) !== before) fail();
      await rename(temp, file);
      if (await contents(file) !== body) fail();
    } finally { await unlink(temp).catch(() => {}); }
    return result;
  } catch { return conflict; }
}
export const inspectStatusline = (root: string) => configure(root, 'inspect');
export const enableStatusline = (root: string, replace = false) => configure(root, 'enable', replace);
export const disableStatusline = (root: string) => configure(root, 'disable');
