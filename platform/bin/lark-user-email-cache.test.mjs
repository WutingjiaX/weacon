import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../module/lark/user-email-cache.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const userId = 'tenant_user';
const email = 'member@example.test';

function fixture() {
  const config = { appId: 'cli_platform', apiBase: 'https://open.feishu.cn/open-apis' };
  const state = { migrationReady: true, reads: 0, writes: 0, contactCalls: [], rows: new Map() };
  const modules = {
    'server-only': {},
    'node:crypto': crypto,
    './config': { getLarkConfig: () => config },
    './users': { resolveEmailByUserId: async (id) => {
      state.contactCalls.push(id);
      if (state.contactError) throw state.contactError;
      return state.contactEmail ?? email;
    } },
    '../rds/schema': { larkUserEmailCacheSchemaAvailable: async () => state.migrationReady },
    '../rds': {
      queryOneWeaconRow: async (sql, [directoryKey, id]) => {
        state.reads++;
        assert.match(sql, /FROM weacon_lark_user_email_cache/i);
        assert.doesNotMatch(sql, /\bverified_at\b/i);
        if (state.readError) throw state.readError;
        const row = state.rows.get(JSON.stringify([directoryKey, id]));
        return row ? { email: row.email } : null;
      },
      executeWeacon: async (sql, [directoryKey, id, address, verifiedAt]) => {
        state.writes++;
        assert.match(sql, /INSERT INTO weacon_lark_user_email_cache/i);
        assert.match(sql, /ON DUPLICATE KEY UPDATE/i);
        assert.ok(verifiedAt instanceof Date);
        if (state.writeError) throw state.writeError;
        state.rows.set(JSON.stringify([directoryKey, id]), { email: address, verifiedAt });
      },
    },
  };
  function load() {
    const module = { exports: {} };
    new Function('module', 'exports', 'require', compiled)(module, module.exports, (name) => {
      assert.ok(name in modules, `Unexpected dependency ${name}`);
      return modules[name];
    });
    return module.exports.resolveCachedEmailByUserId;
  }
  return { config, state, load };
}

test('concurrent misses share one Feishu request and old mappings survive a fresh resolver', async () => {
  const { state, load } = fixture();
  const resolve = load();
  assert.deepEqual(await Promise.all([resolve(` ${userId} `), resolve(userId)]), [email, email]);
  assert.deepEqual(state.contactCalls, [userId]);
  assert.equal(state.writes, 1);

  const [row] = state.rows.values();
  row.verifiedAt = new Date('2000-01-01T00:00:00Z');
  state.contactError = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  assert.equal(await load()(userId), email);
  assert.deepEqual(state.contactCalls, [userId]);
  assert.equal(state.writes, 1);
});

test('the same user ID gets separate mappings for distinct app IDs and Feishu API bases', async () => {
  const { config, state, load } = fixture();
  const resolve = load();
  assert.equal(await resolve(userId), email);
  config.appId = 'cli_other';
  state.contactEmail = 'other-app@example.test';
  assert.equal(await resolve(userId), state.contactEmail);
  config.apiBase = 'https://open.larksuite.com/open-apis';
  state.contactEmail = 'other-base@example.test';
  assert.equal(await resolve(userId), state.contactEmail);
  assert.equal(state.rows.size, 3);
});

test('a miss that times out or has no visible email stays uncached until Feishu succeeds', async () => {
  const { state, load } = fixture();
  const resolve = load();

  for (const error of [new DOMException('timed out', 'TimeoutError'), new Error('No visible email')]) {
    state.contactError = error;
    await assert.rejects(resolve(userId), (failure) => failure === error);
    assert.equal(state.writes, 0);
    assert.equal(state.rows.size, 0);
  }

  state.contactError = null;
  assert.equal(await resolve(userId), email);
  assert.equal(state.writes, 1);
  assert.equal(state.rows.size, 1);
  assert.equal(await load()(userId), email);
  assert.deepEqual(state.contactCalls, Array(3).fill(userId));
});

test('missing migration leaves the live Feishu lookup available without reading or writing the cache', async () => {
  const { state, load } = fixture();
  state.migrationReady = false;
  assert.equal(await load()(userId), email);
  assert.deepEqual(state.contactCalls, [userId]);
  assert.equal(state.reads, 0);
  assert.equal(state.writes, 0);
});

test('a transient cache read failure still allows write-back after Feishu succeeds', async () => {
  const { state, load } = fixture();
  const resolve = load();
  state.readError = new Error('cache read temporarily unavailable');
  assert.equal(await resolve(userId), email);
  assert.equal(state.writes, 1);

  state.readError = null;
  state.contactError = new DOMException('timed out', 'TimeoutError');
  assert.equal(await resolve(userId), email);
  assert.deepEqual(state.contactCalls, [userId]);
  assert.equal(state.reads, 2);
});

test('a cache write failure preserves the successful live Feishu lookup', async () => {
  const { state, load } = fixture();
  state.writeError = new Error('cache write unavailable');
  assert.equal(await load()(userId), email);
  assert.deepEqual(state.contactCalls, [userId]);
  assert.equal(state.writes, 1);
  assert.equal(state.rows.size, 0);
});
