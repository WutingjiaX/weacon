import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('team Bots persist scope, ordered shared DevBoxes, and assignment snapshots', () => {
  const migration = read('module/rds/migrations/046_once_scheduled_tasks.sql');
  assert.match(migration, /ADD COLUMN `scope`/);
  assert.match(migration, /CREATE TABLE `weacon_user_bot_devboxes`/);
  assert.match(migration, /UNIQUE KEY `uk_user_bot_devbox_position`/);
  assert.match(migration, /ADD COLUMN `agent_id`/);
  assert.match(migration, /ADD COLUMN `assignment_position`/);
});

test('team Bot APIs enforce team membership, admin writes, and shared DevBoxes', () => {
  const registry = read('module/user-bots/team-registry.ts');
  const route = read('app/api/teams/[teamId]/bots/route.ts');
  assert.match(read('module/user-bots/team-access.ts'), /只有团队管理员可以管理团队机器人/);
  assert.match(registry, /weacon_devbox_team_shares/);
  assert.match(read('module/user-bots/team-devboxes.ts'), /包含未共享给当前团队的 DevBox/);
  assert.match(route, /createTeamBot/);
  assert.match(route, /listTeamBots/);
  assert.doesNotMatch(registry, /devbox_cursor = 0/);
});

test('team Bot management is checked before provisioning or shared DevBox capability I/O', () => {
  const provision = read('app/api/user/bots/provision/route.ts');
  const target = read('app/api/user/bots/[botId]/route.ts');
  const migration = read('module/rds/migrations/046_once_scheduled_tasks.sql');
  assert.match(provision, /requireTeamBotAccess\(teamId, teamActorIds\(actor\), true\)/);
  assert.ok(target.indexOf('await requireTeamBotDevbox') < target.indexOf("type: 'aiagent-capabilities'"));
  assert.match(migration, /UNIQUE KEY `uniq_user_bots_app_id`/);
});

test('new team Bot groups scan the ordered pool and select only online shared DevBoxes', () => {
  const worktrees = read('module/user-bot-gateway/group-worktrees.ts');
  const dispatcher = read('module/user-bot-gateway/dispatcher.ts');
  assert.match(worktrees, /SELECT devbox_cursor, team_id/);
  assert.match(worktrees, /TIMESTAMPDIFF\(SECOND, agent\.last_report_at, CURRENT_TIMESTAMP\) <= 300/);
  assert.match(worktrees, /agent\.connection_status = 'connected'/);
  assert.match(worktrees, /candidate\.position >= Number\(bot\.devbox_cursor\)/);
  assert.match(worktrees, /当前没有在线的共享 DevBox/);
  assert.match(dispatcher, /groupBinding\.agent_id \?\? config\.worktreeAgentId/);
});

test('team Bot UI switches scope and exposes ordered multi-select DevBoxes', () => {
  const view = read('app/bots-view.tsx') + read('app/lib/useBotList.ts');
  const card = read('app/components/UserBotGroupConfigCard.tsx');
  const nav = read('app/nav.tsx');
  const personalPage = read('app/(shell)/bots/page.tsx');
  const teamPage = read('app/(shell)/team-bots/page.tsx');
  const shellLayout = read('app/(shell)/layout.tsx');
  assert.match(view, /团队级别/);
  assert.match(view, /shared-devboxes/);
  assert.match(nav, /key: 'team-bots'[\s\S]*label: '团队机器人'/);
  assert.match(nav, /'team-bots': '\/team-bots'/);
  assert.match(personalPage, /<BotsView scope="user"/);
  assert.match(teamPage, /<BotsView scope="team"/);
  assert.match(view, /scope === 'team' \? teamSpace\.selectedTeam\?\.id : undefined/);
  assert.match(view, /scope === 'team' \? '\/team-bots' : '\/bots'/);
  assert.match(shellLayout, /teamScope\.kind === 'personal'[\s\S]*meta\.key === 'team-bots'/);
  assert.match(card, /mode=\{bot\.scope === 'team' \? 'multiple'/);
  assert.match(card, /按选择顺序轮询/);
});

test('team Bot configuration links preserve the team page scope', () => {
  const links = read('module/analytics/bot-links.ts');
  const redirectPage = read('app/(shell)/bot-config/page.tsx');
  assert.match(links, /publicBaseUrl\(\)\}\/bot-config/);
  assert.match(redirectPage, /SELECT bot\.scope FROM weacon_user_bots bot WHERE bot\.id = \?/);
  assert.match(redirectPage, /member\.team_id = bot\.team_id AND member\.user_id IN \(\?, \?\)/);
  assert.match(redirectPage, /bot\?\.scope === 'team' \? '\/team-bots' : '\/bots'/);
});
