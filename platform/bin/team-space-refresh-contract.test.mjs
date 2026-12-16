import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shellLayout = fs.readFileSync(path.join(root, 'app/(shell)/layout.tsx'), 'utf8');

test('team refresh resolves from the latest explicit user selection', () => {
  assert.match(shellLayout, /desiredTeamScopeRef\.current = next/);
  assert.match(shellLayout, /const desired = desiredTeamScopeRef\.current/);
  assert.match(shellLayout, /setTeamScope\(desired\.kind === 'personal' \|\| selected \? desired : \{ kind: 'personal' \}\)/);
});

test('a missing team response cannot overwrite the persisted selection', () => {
  const refreshStart = shellLayout.indexOf('const refreshTeams = useCallback');
  const restoreStart = shellLayout.indexOf('useEffect(() => {', refreshStart);
  const refreshBody = shellLayout.slice(refreshStart, restoreStart);

  assert.ok(refreshStart >= 0 && restoreStart > refreshStart);
  assert.doesNotMatch(refreshBody, /localStorage\.setItem/);
  assert.doesNotMatch(refreshBody, /setTeams\(\[\]\)/);
});

test('an older concurrent refresh cannot replace a newer team list', () => {
  assert.match(shellLayout, /const refreshId = \+\+teamRefreshIdRef\.current/);
  assert.match(shellLayout, /if \(refreshId !== teamRefreshIdRef\.current\) return/);
  assert.match(shellLayout, /if \(refreshId === teamRefreshIdRef\.current\) \{\s*setTeamsLoading\(false\);\s*setTeamListReady\(true\)/);
});

test('database-backed team ids must be positive safe integers', () => {
  assert.match(
    shellLayout,
    /Number\.isSafeInteger\(teamId\) && Number\(teamId\) > 0/,
  );
  assert.match(shellLayout, /fetch\(withBase\('\/api\/user\/settings'\), \{ cache: 'no-store' \}\)/);
  assert.match(shellLayout, /selectedTeamId: next\.kind === 'team' \? next\.teamId : null/);
  assert.doesNotMatch(shellLayout, /localStorage/);
});

test('team-space writes are serialized and failed latest writes roll back to the confirmed database state', () => {
  assert.match(shellLayout, /teamScopeWriteRef\.current\.then\(async \(\) =>/);
  assert.match(shellLayout, /if \(!response\.ok\) throw new Error/);
  assert.match(shellLayout, /confirmedTeamScopeRef\.current = next/);
  assert.match(shellLayout, /if \(version !== teamScopeVersionRef\.current\) return/);
  assert.match(shellLayout, /POST 可能已经落库但响应在途中丢失/);
  assert.match(shellLayout, /setTeamScope\(confirmed\)/);
});
