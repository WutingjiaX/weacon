import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const route = fs.readFileSync(path.join(root, 'app/api/agents/scheduled-tasks/route.ts'), 'utf8');
const agentContext = fs.readFileSync(path.join(root, 'module/scheduled-tasks/agent-context.ts'), 'utf8');
const registry = fs.readFileSync(path.join(root, 'module/scheduled-tasks/registry.ts'), 'utf8');
const runtime = fs.readFileSync(path.join(root, 'module/scheduled-tasks/runtime.ts'), 'utf8');
const migration = fs.readFileSync(path.join(root, 'module/rds/migrations/015_scheduled_task_request_id.sql'), 'utf8');
const triggerIdentityMigration = fs.readFileSync(path.join(root, 'module/rds/migrations/050_scheduled_task_trigger_identity.sql'), 'utf8');

test('agent schedule creation derives ownership and validates the Task/DevBox binding', () => {
  assert.match(route, /authorizeAgentScheduleContext/);
  assert.match(agentContext, /authenticateBoundAgent/);
  assert.match(agentContext, /getTask\(authenticated\.ownerSsoId, taskId\)/);
  assert.match(agentContext, /task\.agent_id !== agentId/);
  assert.doesNotMatch(route, /body\.ownerSsoId|body\.owner_sso_id/);
});

test('agent schedule creation writes a complete enabled schedule atomically', () => {
  assert.match(route, /createConfiguredScheduledTask\(ownerSsoId, requestId/);
  assert.match(registry, /createConfiguredScheduledTask[\s\S]*?withWeaconTransaction/);
  assert.match(registry, /INSERT INTO weacon_scheduled_tasks[\s\S]*?ON DUPLICATE KEY UPDATE/);
  assert.match(registry, /nextScheduledRun\(input\)/);
});

test('agent schedule creation persists an explicit poll task identity without parsing the prompt', () => {
  const agentSchedule = fs.readFileSync(path.join(root, '../weacon-agent/src/scheduled-tasks.ts'), 'utf8');
  const agentCli = fs.readFileSync(path.join(root, '../weacon-agent/src/cli.ts'), 'utf8');
  assert.match(agentCli, /--polltask-id <id>/);
  assert.match(agentSchedule, /polltaskId/);
  assert.match(route, /polltaskId/);
  assert.match(registry, /polltask_id/);
  assert.match(triggerIdentityMigration, /ADD COLUMN `polltask_id` varchar\(255\)/);
  assert.doesNotMatch(runtime, /schedule\.prompt\.match|parsePolltask/i);
});

test('agent schedule creation accepts a future one-time Shanghai wall clock', () => {
  assert.match(route, /body\.frequency === 'once'/);
  assert.match(route, /shanghaiWallClockUtc\(String\(body\.runOnceAt/);
  assert.match(route, /frequency === 'once'[\s\S]*?!runOnceAt/);
  assert.match(registry, /const existing = await transaction\.queryOne<ScheduledTaskRow>[\s\S]*?if \(existing\)[\s\S]*?input\.runOnceAt <= new Date\(\)/);
  assert.match(route, /runOnceAt,/);
});

test('a delayed once retry returns the idempotent schedule before rejecting its past time', () => {
  const existingBranch = registry.indexOf('if (existing)');
  const futureValidation = registry.indexOf("input.frequency === 'once'", existingBranch);
  assert(existingBranch >= 0);
  assert(futureValidation > existingBranch);
  assert.match(registry.slice(existingBranch, futureValidation), /return withNextRun\(existing\)/);
});

test('idempotent retries converge before probing a temporarily unavailable Agent', () => {
  const existingLookup = route.indexOf('getScheduledTaskByRequestId');
  const capabilityProbe = route.indexOf('aiagent-capabilities');
  assert(existingLookup >= 0);
  assert(capabilityProbe > existingLookup);
  assert.match(route.slice(existingLookup, capabilityProbe), /if \(existing\)[\s\S]*?createConfiguredScheduledTask[\s\S]*?return NextResponse\.json/);
});

test('agent schedule creation is idempotent per owner and request id', () => {
  assert.match(route, /invalid request id/);
  assert.match(registry, /WHERE request_id = \? AND owner_sso_id = \?/);
  assert.match(migration, /UNIQUE KEY `uk_scheduled_tasks_owner_request` \(`owner_sso_id`, `request_id`\)/);
  assert.match(registry, /matchesScheduledTaskRequest\(schedule, input\)/);
  assert.match(route, /ScheduledTaskIdempotencyConflictError[\s\S]*?status: 409/);
});

test('provider-visible subagent config does not contain the bound DevBox credential', () => {
  const tasks = fs.readFileSync(path.join(root, '../weacon-agent/src/actions/tasks.ts'), 'utf8');
  const subagent = fs.readFileSync(path.join(root, '../weacon-agent/src/mcp/subagent-server.ts'), 'utf8');
  assert.doesNotMatch(tasks.match(/function writeSubagentMcpConfig[\s\S]*?return \{ path: configPath/)?.[0] ?? '', /WEACON_AUTH|WEACON_AGENT_AUTH/);
  assert.doesNotMatch(subagent, /WEACON_AGENT_AUTH/);
  assert.match(subagent, /WEACON_TASK_CONTEXT_TOKEN/);
  assert.match(tasks, /removeSubagentMcpConfig\(subagentMcpConfig\)/);
  assert.match(tasks, /cleanupStaleSubagentMcpConfigs/);
});
