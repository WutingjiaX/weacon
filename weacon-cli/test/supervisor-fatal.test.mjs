import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_AGENT_HEALTH_FAILURE_THRESHOLD,
  DEFAULT_AGENT_HEALTH_INTERVAL_MS,
  DEFAULT_AGENT_HEALTH_TIMEOUT_MS,
  shouldRespawnAgent,
} from '../dist/supervisor.js';

const status = (state) => ({
  state,
  agentPid: 123,
  updatedAt: new Date().toISOString(),
});

test('a fatal Agent startup state disables automatic respawn', () => {
  assert.equal(shouldRespawnAgent(status('fatal')), false);
});

test('recoverable and absent Agent states still allow automatic respawn', () => {
  assert.equal(shouldRespawnAgent(status('connecting')), true);
  assert.equal(shouldRespawnAgent(status('retrying')), true);
  assert.equal(shouldRespawnAgent(null), true);
});

test('the default watchdog tolerates transient DevBox saturation', () => {
  assert.equal(DEFAULT_AGENT_HEALTH_INTERVAL_MS, 5_000);
  assert.equal(DEFAULT_AGENT_HEALTH_TIMEOUT_MS, 10_000);
  assert.equal(DEFAULT_AGENT_HEALTH_FAILURE_THRESHOLD, 6);
});
