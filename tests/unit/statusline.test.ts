import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editStatusline } from '../../scripts/statusline/configure.ts';
import { render } from '../../scripts/statusline/render.ts';
import { changedFiles } from '../../scripts/statusline/workspace.ts';

const thread = {
  id: 'thread-should-not-be-output', model: { display_name: 'Astra' }, workspace: { cwd: 'D:\\private\\robot_ws' },
  usage: { context: { used_percentage: 54 }, total: { total_input_tokens: 127600, output_tokens: 12000, cache_read_input_tokens: 86000 } },
};
const codex = {
  limit_id: 'codex', primary_limit: { window_minutes: 10080, used_percent: 100, resets_at: null },
  secondary_limit: { window_minutes: 300, used_percent: 13.6 },
};
const input = { app: { ui_extensions_version: 1 }, thread, account: { rate_limits: [codex] } };
const branch = { kind: 'branch', name: 'feature/sensors', changed: 2 } as const;
test('CLI footer keeps real zeroes, uses the matching meter and forgets missing snapshots', () => {
  const value = JSON.stringify(render(input, 'standard', branch));
  assert.match(value, /Astra/);
  assert.match(value, /robot_ws/);
  assert.match(value, /上下文 54%/);
  assert.match(value, /5h 余 86.4%/);
  assert.match(value, /周余 0%/);
  assert.match(value, /sensors ●/);
  assert.match(value, /输出 12k/);
  assert.doesNotMatch(value, /private|thread-should|缓存读取|background/);
  const one = { ...codex, secondary_limit: null };
  const second = JSON.stringify(render({ thread, account: { rate_limits: [{ ...codex, limit_id: 'other' }, one] } }, 'standard', null));
  assert.match(second, /周余 0%/);
  assert.doesNotMatch(second, /5h|⎇|sensors/);
  const expired = { ...one, primary_limit: { ...one.primary_limit, resets_at: 1 } };
  assert.doesNotMatch(JSON.stringify(render({ thread, account: { rate_limits: [expired] } }, 'detail', null)), /周余/);
  assert.equal(render({}, 'compact', branch), null);
  assert.equal(render(undefined, 'detail', null), null);
});

test('three densities, narrow display, non-Git and missing counters stay distinct', () => {
  const compact = JSON.stringify(render(input, 'compact', branch));
  assert.match(compact, /sensors/);
  assert.doesNotMatch(compact, /Astra|robot_ws|文件|●|输出/);
  const detail = JSON.stringify(render(input, 'detail', branch));
  assert.match(detail, /sensors · 2 个文件/);
  assert.match(detail, /输入 127\.6k/);
  assert.match(detail, /缓存读取 86k/);
  assert.doesNotMatch(detail, /213\.6/);
  const long = { ...branch, name: 'feature/robot-arm/校准机器人的左侧关节' };
  const narrow = JSON.stringify(render(input, 'standard', long, 45));
  assert.match(narrow, /featu.*….*关节 ●/);
  assert.doesNotMatch(narrow, /Astra|输出|robot-arm/);
  assert.match(JSON.stringify(render(input, 'standard', long, 140)), /校准机器人的左侧关节/);
  assert.match(JSON.stringify(render(input, 'detail', { ...branch, changed: 0 })), /0 个文件/);
  assert.doesNotMatch(JSON.stringify(render(input, 'standard', { ...branch, changed: 0 })), /●/);
  assert.match(JSON.stringify(render(input, 'detail', { ...branch, changed: undefined })), /sensors —/);
  assert.match(JSON.stringify(render(input, 'standard', { kind: 'detached', oid: 'abcdef12' })), /提交 abcdef12/);
  assert.doesNotMatch(JSON.stringify(render(input, 'standard', null)), /⎇/);
  assert.match(JSON.stringify(render(input, 'standard', { kind: 'unknown' })), /⎇ —/);
  assert.equal(typeof render({ thread, app: { ui_extensions_version: 0 } }, 'standard', branch), 'string');
});

test('porcelain parser counts one record for a rename and staged+unstaged changes', () => {
  assert.equal(changedFiles(''), 0);
  assert.equal(changedFiles('MM a\0R  new name\0old name\0?? inner/a\0?? inner/b\0'), 4);
  assert.equal(changedFiles('R  partial\0'), undefined);
  assert.equal(changedFiles('?? x'), undefined);
  assert.equal(changedFiles('garbage\0'), undefined);
});

test('default statusline installs once and removes exactly its own config', () => {
  const root = 'D:\\开发 目录\\powertools';
  for (const original of ['', 'model = "sample"', '[tui]\r\nanimations = false\r\n', '[mcp_servers.other]\ncommand = "custom"\n',
    '[profiles.lab]\nname = """\n[tui]\nstatus_line = []\n"""\n']) {
    const enabled = editStatusline(original, root, 'enable');
    assert.equal(enabled.result.state, 'registered');
    assert.match(enabled.body, /\[mcp_servers\.codex_powertools\]/);
    assert.match(enabled.body, /\[tui\.status_line_provider\]/);
    assert.deepEqual(editStatusline(enabled.body, root, 'enable'), enabled);
    assert.equal(editStatusline(enabled.body, root, 'disable').body, original);
  }
});

test('explicit customization requires opt-in and round-trips exact settings', () => {
  for (const raw of [
    '[tui]\nstatus_line = ["model", "git-branch"]\n',
    '[tui]\nstatus_line_provider = "default" # preserve this\n',
    '[tui]\r\nstatus_line_provider = { server="another", tool="x" }\r\n',
    '[tui.status_line_provider]\nserver = "third"\ntool = "tool"\n',
    'tui.status_line_provider = "default"',
  ]) {
    const optOut = editStatusline(raw, 'root', 'enable');
    assert.equal(optOut.result.state, 'custom');
    assert.equal(optOut.body, raw);
    const changed = editStatusline(raw, 'root', 'enable', true).body;
    assert.equal(editStatusline(changed, 'root', 'inspect').result.state, 'registered');
    assert.equal(editStatusline(changed, 'root', 'disable').body, raw);
  }
});

test('respects feature policy and refuses to overwrite conflicting registrations or user edits', () => {
  const policy = '[features]\ntui_extensions_statusline = false\n';
  assert.equal(editStatusline(policy, 'root', 'enable', true).result.state, 'blocked');
  assert.throws(() => editStatusline('[mcp_servers."codex_powertools"]\ncommand = "other"\n', 'root', 'enable', true));
  const registered = editStatusline('[tui]\nstatus_line = []\n', 'root', 'enable', true).body;
  assert.throws(() => editStatusline(registered, 'other', 'disable'));
  assert.throws(() => editStatusline(registered.replace('tool = "powertools_statusline"', 'tool = "other"'), 'root', 'disable'));
  assert.equal(editStatusline(registered + '[projects]\n', 'root', 'disable').body, '[tui]\nstatus_line = []\n[projects]\n');
});
