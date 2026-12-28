import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { dispatchRequest } from '../../scripts/release/dispatch.ts';
import { context, nextBeta, promotion } from '../../scripts/release/workflow.ts';

const push = {
  GITHUB_REPOSITORY: 'Libiyi0903/codex-powertools', GITHUB_SHA: 'a'.repeat(40),
  GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/dev', GITHUB_RUN_NUMBER: '22',
};
const manual = {
  ...push, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
  GITHUB_ACTOR: 'Libiyi0903', GITHUB_TRIGGERING_ACTOR: 'Libiyi0903', CONFIRM: 'true',
  BETA_TAG: 'v0.5.1-beta.2', STABLE_VERSION: '0.5.1',
};

test('only dev pushes and explicit main confirmations may reach the Windows release pipeline', () => {
  assert.deepEqual(context(push), { sha: push.GITHUB_SHA, run: '22' });
  assert.equal(context(manual).stable, '0.5.1');
  for (const target of ['main', 'biyi', 'dev-branch'])
    assert.throws(() => context({ ...push, GITHUB_REF: 'refs/heads/' + target }));
  for (const invalid of [
    { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_REF: 'refs/heads/dev' }, { CONFIRM: 'false' },
    { GITHUB_REPOSITORY: 'other/codex-powertools' }, { GITHUB_ACTOR: 'external' },
    { GITHUB_TRIGGERING_ACTOR: 'external' }, { RELEASE_PUBLISHER: 'someone-else' },
  ]) assert.throws(() => context({ ...manual, ...invalid }));
});

test('Codex dispatch selects the same tag and stable version and never accepts moving branches', () => {
  const tag = manual.BETA_TAG;
  assert.deepEqual(dispatchRequest([tag, 'v0.5.1', '--confirm']), {
    ref: 'main', inputs: { beta_tag: tag, stable_version: '0.5.1', confirm: true },
  });
  for (const value of ['dev', 'main', 'v0.5.1', 'v0.5.1-beta.0', 'v0.5.1-beta.2\nbad', tag + '/other'])
    assert.throws(() => promotion(value, '0.5.1'));
  assert.throws(() => dispatchRequest([tag, '0.5.1']));
  assert.throws(() => dispatchRequest([tag, '0.5.2', '--confirm']));
  assert.throws(() => dispatchRequest([tag, '0.5.1-beta.2', '--confirm']));
});

test('beta versions follow the latest stable patch, not the lexicographically last name', () => {
  assert.equal(nextBeta('0.5.0', [], '22'), '0.5.1-beta.22');
  assert.equal(nextBeta('0.5.0', ['0.5.10', '0.5.2', '0.5.13-beta.48', 'bad'], '49'), '0.5.11-beta.49');
});

test('an explicit release bump keeps its exact target until that version is stable', () => {
  const tags = ['0.5.2', '0.5.1', '0.5.3-beta.7'];
  assert.equal(nextBeta('0.6.0', tags, '8'), '0.6.0-beta.8');
  assert.equal(nextBeta('0.6.0', [...tags, '0.6.0-beta.8'], '9'), '0.6.0-beta.9');
  assert.equal(nextBeta('0.6.0', [...tags, '0.6.0'], '10'), '0.6.1-beta.10');
  assert.throws(() => nextBeta('0.6.0-beta.8', tags, '9'), /Invalid stable version/);
  assert.throws(() => nextBeta('0.6.0', tags, '0'), /Invalid beta/);
});

test('workflow separates regression and publishing and pins the tested commit', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/windows-release.yml', import.meta.url), 'utf8');
  assert.match(workflow, /push:\s+branches: \[dev\]\s+workflow_dispatch:/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main' && inputs\.confirm/);
  assert.match(workflow, /ref: \${{ needs.plan.outputs.commit }}/);
  assert.match(workflow, /needs: \[plan, regression, ubuntu\]/);
  assert.match(workflow, /runs-on: ubuntu-22\.04/);
  assert.match(workflow, /TESTED_SHA256: \${{ needs\.plan\.outputs\.linux_sha256 }}/);
  assert.match(workflow, /node scripts\/release\/workflow\.ts build-linux/);
  assert.match(workflow, /TESTED_LINUX_SHA256: \${{ needs\.ubuntu\.outputs\.sha256 }}/);
  assert.equal(workflow.match(/contents: write/g)?.length, 1);
  assert.equal(workflow.match(/uses: actions\/[a-z-]+@[0-9a-f]{40}/g)?.length, 8);
  assert.match(workflow, /node scripts\/release\/performance.ts/);
});
