import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeWindows, windowDiagnostics } from '../../scripts/diagnostics/probe-quota-windows.mjs';

const weekly = { windowDurationMins: 10080, usedPercent: 12.5, resetsAt: 2_000_000_000 };
const short = { windowDurationMins: 300, usedPercent: 0, resetsAt: null };

test('prefers the Codex bucket and orders by duration rather than primary/secondary position', () => {
  const result = {
    rateLimits: { primary: { ...short, usedPercent: 75 } },
    rateLimitsByLimitId: { codex: { primary: weekly, secondary: short } },
  };
  assert.deepEqual(summarizeWindows(result), [
    { minutes: 300, remainingPercent: 100, hasResetTime: false },
    { minutes: 10080, remainingPercent: 87.5, hasResetTime: true },
  ]);
});

test('accepts a single weekly window from the legacy rate limits view', () => {
  const result = { rateLimits: { primary: weekly, secondary: null } };
  assert.deepEqual(summarizeWindows(result), [
    { minutes: 10080, remainingPercent: 87.5, hasResetTime: true },
  ]);
  assert.deepEqual(windowDiagnostics(result), {
    rawCodexWindows: 1, hasFiveHourCodexWindow: false, hasAnyFiveHourWindow: false,
  });
});

test('does not borrow a short window from another meter or stale fallback', () => {
  const other = { limitId: 'other', primary: short };
  assert.deepEqual(summarizeWindows({ rateLimits: other }), []);
  const result = {
    rateLimits: { primary: short },
    rateLimitsByLimitId: { codex: {}, other },
  };
  assert.deepEqual(summarizeWindows(result), []);
  assert.deepEqual(windowDiagnostics(result), {
    rawCodexWindows: 0, hasFiveHourCodexWindow: false, hasAnyFiveHourWindow: true,
  });
});

test('invalid readings stay unavailable, valid zero and nonstandard windows stay visible', () => {
  for (const usedPercent of [undefined, null, -1, 101, NaN, '40']) {
    const result = { rateLimits: { primary: { ...short, usedPercent } } };
    assert.deepEqual(summarizeWindows(result), []);
    assert.equal(windowDiagnostics(result).hasFiveHourCodexWindow, true);
  }
  assert.deepEqual(summarizeWindows(null), []);
  const result = { rateLimits: { primary: { windowDurationMins: 15, usedPercent: 100 } } };
  assert.deepEqual(summarizeWindows(result), [
    { minutes: 15, remainingPercent: 0, hasResetTime: false },
  ]);
});
