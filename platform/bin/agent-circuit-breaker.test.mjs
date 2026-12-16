import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  recordCircuitResponse,
  recordCircuitTransportFailure,
} from '../module/agents/circuit-breaker-state.ts';
import {
  canDispatchThroughCircuit,
  isOptionalProbeAction,
  requestWithProbeRetry,
  shouldRetryProbeTransportError,
  transportErrorMessage,
} from '../module/agents/dispatch-policy.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const registry = fs.readFileSync(path.join(root, 'module/agents/registry.ts'), 'utf8');
const claude = fs.readFileSync(path.join(root, 'module/tasks/claude.ts'), 'utf8');

test('agent circuit breaker ignores application-level 4xx responses', () => {
  const health = { failures: 1 };
  recordCircuitResponse(health, { ok: false, status: 409 }, true);
  assert.equal(health.failures, 0);
});

test('an excluded metadata failure does not increment the circuit', () => {
  const responseHealth = { failures: 1 };
  recordCircuitResponse(responseHealth, { ok: false, status: 503 }, false);
  assert.equal(responseHealth.failures, 1);

  const transportHealth = { failures: 1 };
  recordCircuitTransportFailure(transportHealth, false);
  assert.equal(transportHealth.failures, 1);
});

test('an excluded metadata success still heals an earlier transport failure', () => {
  const health = { failures: 1 };
  recordCircuitResponse(health, { ok: true, status: 200 }, false);
  assert.equal(health.failures, 0);

  recordCircuitTransportFailure(health, true);
  assert.equal(health.failures, 1);
});

test('agent circuit breaker starts a fresh failure window after cooldown', () => {
  assert.match(
    registry,
    /if \(health\.openUntil > 0 && health\.openUntil <= Date\.now\(\)\) \{\s*health\.failures = 0;\s*health\.openUntil = 0;\s*\}/,
  );
});

test('optional metadata probes do not affect the machine-wide circuit breaker', () => {
  assert.equal(isOptionalProbeAction('aiagent-capabilities'), true);
  assert.equal(isOptionalProbeAction('ping'), true);
  assert.equal(isOptionalProbeAction('port-list'), true);
  assert.equal(isOptionalProbeAction('repo-list'), false);
  assert.match(registry, /recordCircuitTransportFailure\(health, affectsCircuitBreaker\)/);
  assert.match(
    registry,
    /if \(affectsCircuitBreaker && health\.failures >= CIRCUIT_FAILURE_THRESHOLD\)/,
  );
});

test('only ping enters an open circuit and only a reached agent closes it early', () => {
  const now = 1_000;
  assert.equal(canDispatchThroughCircuit('port-list', 2_000, now), false);
  assert.equal(canDispatchThroughCircuit('repo-list', 2_000, now), false);
  assert.equal(canDispatchThroughCircuit('ping', 2_000, now), true);

  const health = { failures: 2, openUntil: 2_000 };
  recordCircuitTransportFailure(health, false);
  assert.deepEqual(health, { failures: 2, openUntil: 2_000 });
  recordCircuitResponse(health, { ok: true, status: 200 }, false);
  assert.deepEqual(health, { failures: 0, openUntil: 0 });
});

test('safe probes retry only short-lived broken-connection errors', async () => {
  const reset = new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
  const timeout = Object.assign(new Error('request timed out after 8000ms'), { code: 'ETIMEDOUT' });
  assert.equal(shouldRetryProbeTransportError('ping', reset), true);
  assert.equal(shouldRetryProbeTransportError('port-list', timeout), false);
  assert.equal(shouldRetryProbeTransportError('repo-list', reset), false);
  assert.match(transportErrorMessage(reset), /fetch failed: socket hang up \(ECONNRESET\)/);

  let attempts = 0;
  const result = await requestWithProbeRetry('ping', async () => {
    attempts += 1;
    if (attempts === 1) throw reset;
    return 'recovered';
  }, 0);
  assert.equal(result, 'recovered');
  assert.equal(attempts, 2);

  attempts = 0;
  await assert.rejects(() => requestWithProbeRetry('ping', async () => {
    attempts += 1;
    throw timeout;
  }, 0), timeout);
  assert.equal(attempts, 1);
});

test('Claude composer discovery has enough time to use the agent fallback without opening the circuit', () => {
  assert.match(claude, /timeoutMs: 15_000/);
  assert.match(claude, /affectsCircuitBreaker: false/);
});
