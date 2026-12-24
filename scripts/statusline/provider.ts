import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { record } from '../../src/backend/quota/quota-model.ts';
import { density, render, snapshot } from './render.ts';
import { Workspace } from './workspace.ts';

export const serverName = 'codex_powertools';
export const toolName = 'powertools_statusline';
export const footer = 'ui://codex-powertools/footer';
const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const entrypoint = {
  name: toolName, title: 'Codex Powertools',
  description: 'Codex CLI 本地底栏，仅用于状态显示。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: footer }] } },
};

export async function currentDensity(root: string) {
  const setting = await readFile(join(root, '.runtime', 'cli-density'), 'utf8').catch(() => '');
  return density(setting.trim()) ?? 'standard';
}

// The first actual TUI footer read is the startup signal. SessionStart hooks
// also run during non-interactive tasks, so never emit text from those hooks.
function requestHint(root: string): Promise<string> {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [join(root, 'scripts', 'codex-pt.ts'), 'update', '--hint'], {
      cwd: root, encoding: 'utf8', timeout: 8000, maxBuffer: 2048, windowsHide: true, shell: false,
    }, (error, output) => {
      const value = output.trim();
      resolve(!error && value.length <= 220 && !/\p{Cc}/u.test(value) ? value : '');
    });
    child.stdin?.end();
  });
}

export function provider(root: string, hint = requestHint) {
  const git = new Workspace();
  let started = false, notice = '', expires = 0;
  async function read(params: Record<string, unknown>) {
    const input = record(params._meta)?.['com.openai/codex-statusline-state'];
    const view = snapshot(input);
    if (!view) { git.close(); return null; }
    const app = record(view.state.app);
    if (!started && app?.display_mode === 'standard') {
      started = true;
      void hint(root).then(message => {
        notice = message;
        expires = Date.now() + 8000;
      }).catch(() => {});
    }
    const mode = await currentDensity(root);
    const branch = await git.read(view.id, view.cwd, mode);
    // Stdio providers normally have no TTY. Use a verified width if one
    // exists and otherwise let the host wrap each independent UI field.
    const columns = process.stdout.columns ?? process.stderr.columns ?? Number(process.env.COLUMNS);
    return render(input, mode, branch, columns, expires > Date.now() ? notice : undefined);
  }

  async function dispatch(message: unknown) {
    const rpc = record(message);
    if (!rpc || !('id' in rpc)) return; // notifications, including initialized
    const { id, method } = rpc;
    if (typeof id !== 'number' && typeof id !== 'string') return;
    const reply = { jsonrpc: '2.0', id };
    const params = record(rpc.params) ?? {};
    const error = (code: number, message: string) => ({ ...reply, error: { code, message } });
    let result: unknown;
    switch (method) {
      case 'initialize': {
        const requested = params.protocolVersion;
        result = {
          protocolVersion: typeof requested === 'string' && protocols.includes(requested) ? requested : protocols[0],
          capabilities: { tools: {}, resources: {} }, serverInfo: { name: serverName, version: '1.0.0' },
        };
        break;
      }
      case 'ping': result = {}; break;
      case 'tools/list': result = { tools: [entrypoint] }; break;
      case 'resources/list': result = { resources: [] }; break;
      case 'resources/templates/list': result = { resourceTemplates: [] }; break;
      case 'resources/read':
        if (params.uri !== footer) return error(-32602, 'Unknown resource');
        result = { contents: [{ uri: footer, mimeType: 'application/json', text: JSON.stringify(await read(params)) }] };
        break;
      case 'tools/call': return error(-32602, 'Statusline is available only via resources/read');
      default: return error(-32601, 'Method not found');
    }
    return { ...reply, result };
  }
  return { dispatch, close: () => git.close() };
}

export async function serve(root: string) {
  const service = provider(root);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let output: unknown;
      try { output = await service.dispatch(JSON.parse(line)); }
      catch {
        output = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid request' } };
      }
      if (output) process.stdout.write(JSON.stringify(output) + '\n');
    }
  } finally { service.close(); }
}
