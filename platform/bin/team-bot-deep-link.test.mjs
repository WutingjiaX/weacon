import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function compile(file, modules = {}) {
  const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, (name) => modules[name] ?? {});
  return exports;
}
const linkHelpers = compile('../module/user-bots/deep-link.ts');

test('only single canonical positive safe team and bot IDs qualify for a deep link', () => {
  assert.deepEqual(linkHelpers.parseTeamBotLink('2', '7'), { teamId: 2, botId: 7 });
  for (const raw of [undefined, null, [], ['2'], '0', '-2', '02', ' 2', '+2', '2.0', '2e0', '9007199254740992']) {
    assert.equal(linkHelpers.parseTeamBotLink(raw, '7'), null);
    assert.equal(linkHelpers.parseTeamBotLink('2', raw), null);
  }
  for (const query of ['team=2', 'team=2&bot=7&team=3', 'team=2&bot=7&bot=8', 'team=bad&bot=7']) {
    assert.equal(linkHelpers.teamBotLinkFromParams(new URLSearchParams(query)), null);
  }
  assert.deepEqual(linkHelpers.teamBotLinkFromParams(new URLSearchParams('team=2&bot=7')), { teamId: 2, botId: 7 });
});

function pageFixture({ identity = { ssoId: 'actor', email: 'actor@example.test' }, denied = false, bot = { id: 7 } } = {}) {
  const calls = [];
  const { default: page } = compile('../app/(shell)/team-bots/page.tsx', {
    'react/jsx-runtime': { jsx: (type, props) => ({ type, props }) },
    '../../bots-view': { __esModule: true, default: 'BotsView' },
    '@/module/teams/http': { currentTeamIdentity: () => identity, teamActorIds: (actor) => [actor.ssoId, actor.email] },
    '@/module/user-bots/deep-link': linkHelpers,
    '@/module/rds/schema': { ensureWeaconSchema: async () => calls.push('schema') },
    '@/module/user-bots/team-access': { requireTeamBotAccess: async (...args) => {
      calls.push(['access', ...args]); if (denied) throw new Error('archived or not member'); return 'observer';
    } },
    '@/module/rds': { queryOneWeaconRow: async (sql, values) => { calls.push(['query', sql, values]); return bot; } },
  });
  return { page: (searchParams) => page({ searchParams }), calls };
}

test('team bot page authorizes membership and checks that the bot belongs to that team before restoring scope', async () => {
  const f = pageFixture();
  assert.deepEqual((await f.page({ team: '2', bot: '7' })).props, { scope: 'team', initialLink: { teamId: 2, botId: 7 } });
  assert.deepEqual(f.calls[1], ['access', 2, ['actor', 'actor@example.test'], false]);
  assert.match(f.calls[2][1], /WHERE id = \? AND scope = 'team' AND team_id = \?/);
  assert.deepEqual(f.calls[2][2], [7, 2]);
});

test('ordinary page remains available, while malformed, unauthorized, archived and missing bot links cannot restore a team', async () => {
  const normal = pageFixture();
  assert.deepEqual((await normal.page({})).props, { scope: 'team' });
  assert.equal(normal.calls.length, 0);
  for (const params of [{ team: '0', bot: '7' }, { team: ['2', '3'], bot: '7' }, { team: '2' }]) {
    const f = pageFixture();
    assert.match((await f.page(params)).props.initialLinkError, /链接无效/);
    assert.equal(f.calls.length, 0);
  }
  const signedOut = pageFixture({ identity: null });
  assert.match((await signedOut.page({ team: '2', bot: '7' })).props.initialLinkError, /尚未登录/);
  assert.equal(signedOut.calls.length, 0);
  for (const config of [{ denied: true }, { bot: null }]) {
    const f = pageFixture(config);
    const result = await f.page({ team: '2', bot: '7' });
    assert.equal(result.props.initialLink, undefined);
    assert.match(result.props.initialLinkError, /不存在.*已归档.*无权访问/);
    if (config.denied) assert.equal(f.calls.length, 2, 'denied membership must stop before reading bot');
  }
});

function restorationFixture() {
  const slots = [], effects = [], navigations = [], switches = [];
  let cursor = 0, dirty = false, params = new URLSearchParams('team=2&bot=7');
  let inputLink = { teamId: 2, botId: 7 }, inputError;
  let scope = { kind: 'personal' }, ready = false, loading = true;
  let teams = [{ id: 1 }, { id: 2 }];
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const react = {
    useState(initial) {
      const index = cursor++; slots[index] ??= { value: initial };
      return [slots[index].value, (next) => {
        const value = typeof next === 'function' ? next(slots[index].value) : next;
        if (!Object.is(value, slots[index].value)) { slots[index].value = value; dirty = true; }
      }];
    },
    useRef(initial) { const index = cursor++; slots[index] ??= { value: { current: initial } }; return slots[index].value; },
    useEffect(fn, deps) {
      const index = cursor++;
      if (slots[index] && same(slots[index].deps, deps)) return;
      const previous = slots[index]; slots[index] = { deps };
      effects.push(() => { previous?.cleanup?.(); slots[index].cleanup = fn(); });
    },
  };
  const selectScope = (next) => { switches.push(next); scope = next; dirty = true; };
  const router = { replace: (url) => { navigations.push(url); } };
  const { useTeamBotLink } = compile('../app/lib/useTeamBotLink.ts', {
    react, 'next/navigation': { useRouter: () => router, useSearchParams: () => params },
    '@/module/user-bots/deep-link': linkHelpers,
    '../(shell)/TeamSpaceContext': { useTeamSpace: () => ({ scope, scopeReady: ready, loading, teams,
      selectedTeam: scope.kind === 'team' ? teams.find(t => t.id === scope.teamId) : null, selectScope }) },
  });
  return {
    navigations, switches,
    set(next) {
      if ('ready' in next) ready = next.ready;
      if ('loading' in next) loading = next.loading;
      if ('scope' in next) scope = next.scope;
      if ('teams' in next) teams = next.teams;
      if ('error' in next) inputError = next.error;
      if ('link' in next) inputLink = next.link;
      if ('query' in next) params = new URLSearchParams(next.query);
    },
    render() {
      let result, commits = 0;
      do {
        dirty = false; cursor = 0;
        result = useTeamBotLink(true, inputLink, inputError);
        while (effects.length) effects.shift()();
        assert.ok(++commits < 50, 'committed effects must settle');
      } while (dirty);
      return result;
    },
  };
}

test('restoration waits for shell settings and team metadata, applies once, and respects later manual team changes', () => {
  const f = restorationFixture();
  assert.equal(f.render().waitingForLink, true); assert.equal(f.switches.length, 0);
  f.set({ ready: true, scope: { kind: 'team', teamId: 1 } });
  assert.equal(f.render().waitingForLink, true); assert.equal(f.switches.length, 0);
  f.set({ loading: false });
  assert.equal(f.render().waitingForLink, false);
  assert.deepEqual(f.switches, [{ kind: 'team', teamId: 2 }]);
  f.render(); assert.equal(f.switches.length, 1);
  f.set({ scope: { kind: 'team', teamId: 1 } });
  assert.equal(f.render().waitingForLink, true);
  assert.deepEqual(f.navigations, ['/team-bots']);
  assert.equal(f.switches.length, 1, 'a consumed link cannot override a later explicit team choice');
  f.set({ query: '', link: undefined });
  assert.equal(f.render().waitingForLink, false);
  f.set({ query: 'team=2&bot=7', link: { teamId: 2, botId: 7 } });
  assert.equal(f.render().waitingForLink, false);
  assert.deepEqual(f.switches, [{ kind: 'team', teamId: 2 }, { kind: 'team', teamId: 2 }],
    'explicitly returning to the same link restores it again after the old URL was consumed');
});

test('unavailable team and server authorization failures show an error and never select a team', () => {
  const missing = restorationFixture(); missing.set({ ready: true, loading: false, teams: [{ id: 1 }] });
  assert.match(missing.render().linkError, /目标团队当前不可用/); assert.equal(missing.switches.length, 0);
  const denied = restorationFixture(); denied.set({ ready: true, loading: false, link: undefined, error: '无权访问' });
  assert.equal(denied.render().linkError, '无权访问'); assert.equal(denied.switches.length, 0);
});
