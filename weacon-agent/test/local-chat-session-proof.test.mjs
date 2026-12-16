import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { publishLocalControl } from '../dist/local-control.js';
import { hookSource } from '../dist/local-chats/hook-resource.js';
import { verifyLocalSessionProof } from '../dist/local-chats/session-proof.js';
import { configureHome, fingerprint, homeKey } from '../dist/local-chats/store.js';

test('native Hooks attest first-turn identity before the session appears on Weacon', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weacon-session-proof-'));
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  try {
    const bindingFingerprint = fingerprint();
    const control = publishLocalControl(1, undefined, bindingFingerprint);
    const hook = path.join(root, 'hook.cjs');
    fs.writeFileSync(hook, hookSource);
    const env = { ...process.env };
    for (const key of ['WEACON_MANAGED_SESSION', 'WEACON_TASK_CONTEXT_TOKEN', 'WEACON_TASK_ID', 'WEACON_CHAT_ID']) delete env[key];
    for (const provider of ['claude-code', 'codex', 'traex']) {
      await t.test(provider, () => {
        const providerHome = path.join(root, provider);
        fs.mkdirSync(providerHome);
        configureHome(provider, providerHome, true);
        const providerHomeKey = homeKey(provider, providerHome);
        const sessionId = randomUUID();
        const invoke = (extra = {}) => spawnSync(process.execPath,
          [hook, '--provider', provider, '--event', 'UserPromptSubmit', '--provider-home', providerHome], {
            env, input: JSON.stringify({ cwd: root, session_id: sessionId, ...extra }), encoding: 'utf8',
          });
        const transcriptPath = path.join(providerHome, 'native-session.jsonl');
        const output = invoke({ transcript_path: transcriptPath });
        assert.equal(output.status, 0);
        const context = JSON.parse(output.stdout).hookSpecificOutput.additionalContext;
        const proof = context.match(/<weacon-local-session-context authority="plugin"><session-proof>([^<]+)<\/session-proof>/)?.[1];
        assert.ok(proof);
        assert.equal(context.includes(control.token), false);
        assert.equal(context.includes('<weacon-chat-context'), false);
        const locatorId = createHash('sha256').update(JSON.stringify([bindingFingerprint, provider, providerHomeKey, sessionId])).digest('hex');
        assert.deepEqual(verifyLocalSessionProof(proof), { locatorId, bindingFingerprint, provider, sessionId, providerHome, providerHomeKey,
          cwd: root, transcriptPath });
        assert.equal(invoke({ parent_session_id: 'parent-session' }).stdout, '');
        if (provider !== 'claude-code') assert.equal(invoke({ transcript_path: null }).stdout, '');
        configureHome(provider, providerHome, false);
        assert.throws(() => verifyLocalSessionProof(proof), /无效或过期/);
      });
    }
    await t.test('rejects tampered, stale and broker-rotated proofs', () => {
      const provider = 'pi';
      const providerHome = path.join(root, provider);
      fs.mkdirSync(providerHome);
      configureHome(provider, providerHome, true);
      const providerHomeKey = homeKey(provider, providerHome);
      const claims = { bindingFingerprint, provider, providerHomeKey, sessionId: randomUUID(), issuedAt: Date.now() };
      function signed(overrides = {}) {
        const payload = Buffer.from(JSON.stringify({ ...claims, ...overrides })).toString('base64url');
        const signature = createHmac('sha256', control.token).update(payload).digest('base64url');
        return `${payload}.${signature}`;
      }
      const valid = signed();
      assert.equal(verifyLocalSessionProof(valid).provider, 'pi');
      assert.throws(() => verifyLocalSessionProof(valid.slice(0, -1) + (valid.endsWith('a') ? 'b' : 'a')), /无效或过期/);
      assert.throws(() => verifyLocalSessionProof(signed({ issuedAt: Date.now() - 20 * 60_000 })), /无效或过期/);
      assert.throws(() => verifyLocalSessionProof(signed({ issuedAt: Date.now() + 60_000 })), /无效或过期/);
      assert.throws(() => verifyLocalSessionProof(signed({ bindingFingerprint: 'f'.repeat(64) })), /无效或过期/);
      fs.renameSync(providerHome, `${providerHome}-moved`);
      fs.symlinkSync(path.join(root, 'codex'), providerHome);
      assert.throws(() => verifyLocalSessionProof(valid), /无效或过期/);
      fs.unlinkSync(providerHome);
      fs.renameSync(`${providerHome}-moved`, providerHome);
      publishLocalControl(1, undefined, bindingFingerprint);
      assert.throws(() => verifyLocalSessionProof(valid), /无效或过期/);
    });
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
