import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../module/user-bot-gateway/runtime.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(`${source}\nexport { resolveSenderSsoId };`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

// Load the real runtime with in-memory identity dependencies; never start its
// workers or connect to Feishu/RDS.
function loadResolver({ resolveCachedEmailByUserId, queryOneWeaconRow }) {
  const delegation = {};
  const delegationCode = ts.transpileModule(readFileSync(new URL('../module/user-bot-gateway/digital-employees.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', delegationCode)(delegation, (name) =>
    name === '../lark/user-email-cache' ? { resolveCachedEmailByUserId } : {});
  const exported = {};
  new Function('exports', 'require', compiled)(exported, (name) => {
    if (name === './digital-employees') return delegation;
    if (name === '../rds') return { queryOneWeaconRow };
    if (name === './outbox-mentions') return { createOutboxMentionRenderer: () => () => {} };
    return {};
  });
  return exported.resolveSenderSsoId;
}

const config = { allowGroupMentionsFromOthers: true };

test('sender lookup immediately sees registration, account updates and removal', async () => {
  let currentUser = null;
  let emailLookups = 0;
  let userLookups = 0;
  const resolve = loadResolver({
    resolveCachedEmailByUserId: async (userId) => {
      assert.equal(userId, 'tenant_user');
      emailLookups++;
      return 'member@example.com';
    },
    queryOneWeaconRow: async (_sql, params) => {
      assert.deepEqual(params, Array(3).fill('member@example.com'));
      userLookups++;
      return currentUser;
    },
  });

  assert.equal(await resolve(config, 'tenant_user'), null);
  currentUser = { sso_id: 'registered@example.com' };
  assert.equal(await resolve(config, 'tenant_user'), currentUser.sso_id);
  currentUser = { sso_id: 'updated@example.com' };
  assert.equal(await resolve(config, 'tenant_user'), currentUser.sso_id);
  currentUser = null;
  assert.equal(await resolve(config, 'tenant_user'), null);
  assert.equal(emailLookups, 4);
  assert.equal(userLookups, 4);
});

test('disabled collaboration and missing tenant user ID do not query identity services', async () => {
  const unexpectedLookup = async () => assert.fail('identity lookup must not run');
  const resolve = loadResolver({
    resolveCachedEmailByUserId: unexpectedLookup,
    queryOneWeaconRow: unexpectedLookup,
  });
  assert.equal(await resolve({ allowGroupMentionsFromOthers: false }, 'tenant_user'), null);
  await assert.rejects(resolve(config, ''), /缺少租户级 user_id/);
});

for (const failingService of ['email', 'database']) {
  test(`sender lookup propagates ${failingService} errors and retries on the next request`, async () => {
    let fail = false;
    const lookupError = new Error(`${failingService} unavailable`);
    const resolve = loadResolver({
      resolveCachedEmailByUserId: async () => {
        if (fail && failingService === 'email') throw lookupError;
        return 'member@example.com';
      },
      queryOneWeaconRow: async () => {
        if (fail && failingService === 'database') throw lookupError;
        return { sso_id: 'member@example.com' };
      },
    });
    assert.equal(await resolve(config, 'tenant_user'), 'member@example.com');
    fail = true;
    await assert.rejects(resolve(config, 'tenant_user'), (error) => error === lookupError);
    fail = false;
    assert.equal(await resolve(config, 'tenant_user'), 'member@example.com');
  });
}
