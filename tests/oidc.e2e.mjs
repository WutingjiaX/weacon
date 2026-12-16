import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import test from 'node:test';
import { freePort, random, sandbox, startServer, testDatabase } from './fixture.mjs';

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

// A disposable issuer exercises discovery and token exchange over verified TLS.
// No global CA changes, browser automation, external accounts or network access.
async function identityProvider(home) {
  const config = join(home, 'tls.cnf');
  const ca = join(home, 'test.crt');
  const key = join(home, 'test.key');
  writeFileSync(config, [
    '[req]', 'distinguished_name=dn', 'prompt=no', 'x509_extensions=ext',
    '[dn]', 'CN=127.0.0.1', '[ext]', 'subjectAltName=IP:127.0.0.1',
    'basicConstraints=critical,CA:TRUE', 'keyUsage=digitalSignature,keyEncipherment,keyCertSign',
  ].join('\n'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-config', config, '-out', ca, '-keyout', key], { stdio: 'pipe' });
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const codes = new Map();
  const client = 'weacon-local';
  const secret = random();
  let issuer;
  let exchanged = 0;
  const provider = createServer({ cert: readFileSync(ca), key: readFileSync(key) }, async (req, res) => {
    const reply = (body, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/.well-known/openid-configuration') return reply({
      issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
      jwks_uri: issuer + '/jwks', response_types_supported: ['code'], subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    });
    if (req.url === '/jwks') return reply({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256' }] });
    if (req.url !== '/token' || req.method !== 'POST') return reply({}, 404);
    let body = '';
    for await (const chunk of req) body += chunk;
    const params = new URLSearchParams(body);
    const code = params.get('code');
    const flow = codes.get(code);
    codes.delete(code);
    const basic = 'Basic ' + Buffer.from(client + ':' + secret).toString('base64');
    if (!(req.headers.authorization === basic ||
      (params.get('client_secret') === secret && params.get('client_id') === client))) {
      return reply({ error: 'invalid_client' }, 401);
    }
    const actual = createHash('sha256').update(params.get('code_verifier') || '').digest('base64url');
    if (!flow || actual !== flow.challenge || params.get('redirect_uri') !== flow.redirect ||
        params.get('grant_type') !== 'authorization_code') return reply({ error: 'invalid_grant' }, 400);
    const now = Math.floor(Date.now() / 1000);
    const signed = encode({ alg: 'RS256', kid: 'test', typ: 'JWT' }) + '.' + encode({
      iss: issuer, aud: client, sub: 'test-subject', iat: now, exp: now + 60,
      nonce: flow.nonce, email: flow.email, email_verified: flow.verified, name: 'Test user',
    });
    exchanged++;
    return reply({ token_type: 'Bearer', access_token: random(), expires_in: 60,
      id_token: signed + '.' + sign('sha256', Buffer.from(signed), privateKey).toString('base64url') });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  issuer = 'https://127.0.0.1:' + provider.address().port;
  return {
    issuer, ca, client, secret, codes, exchanges: () => exchanged,
    close: () => { provider.close(); provider.closeAllConnections(); },
  };
}

test('OIDC-only login verifies state, PKCE, nonce, email ownership and the configured allowlist', { timeout: 90_000 }, async t => {
  const db = testDatabase();
  const { home, env, clean } = sandbox();
  t.after(clean);
  const idp = await identityProvider(home);
  t.after(idp.close);
  const email = 'oidc-' + random().slice(0, 8) + '@example.test';
  const port = await freePort();
  const path = JSON.parse(readFileSync('platform/.next/routes-manifest.json', 'utf8')).basePath;
  const local = 'http://127.0.0.1:' + port + path;
  const base = local.replace('http:', 'https:');
  const server = startServer(['scripts/start.mjs'], {
    ...env, ...db, NODE_EXTRA_CA_CERTS: idp.ca, WEACON_PORT: String(port), WEACON_PUBLIC_URL: base,
    WEACON_SESSION_SECRET: random(), WEACON_AGENT_WS_GATEWAY_SECRET: random(),
    WEACON_OIDC_ISSUER: idp.issuer, WEACON_OIDC_CLIENT_ID: idp.client,
    WEACON_OIDC_CLIENT_SECRET: idp.secret, WEACON_OIDC_EMAILS: email,
  });
  t.after(() => server.stop());
  await server.ready(local + '/api/auth/providers');
  const get = (route, cookie) => fetch(local + route, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  assert.deepEqual(await (await get('/api/auth/providers')).json(), { local: false, oidc: true });

  async function roundTrip(overrides = {}) {
    const target = path + '/tasks?filter=active';
    const start = await get('/api/auth/oidc/start?return_to=' + encodeURIComponent(target));
    const auth = new URL(start.headers.get('location'));
    assert.equal(auth.origin, idp.issuer);
    const values = Object.fromEntries(auth.searchParams);
    assert.equal(values.code_challenge_method, 'S256');
    assert.equal(values.client_id, idp.client);
    assert.equal(values.redirect_uri, base + '/api/auth/oidc/callback');
    assert.ok(values.nonce && values.state && values.code_challenge);
    const setCookie = start.headers.get('set-cookie');
    assert.ok(setCookie.includes('HttpOnly') && setCookie.includes('Secure'));
    const code = random();
    idp.codes.set(code, { email, verified: true, challenge: values.code_challenge,
      nonce: values.nonce, redirect: values.redirect_uri, ...overrides });
    const query = new URLSearchParams({ code, state: overrides.state ?? values.state });
    const callback = await get('/api/auth/oidc/callback?' + query, setCookie.split(';')[0]);
    const session = callback.headers.getSetCookie().find(item => item.startsWith('weacon_session='));
    if (Object.keys(overrides).length) {
      assert.equal(session, undefined);
      assert.equal(callback.headers.get('location'), base + '/login?failed=1&reauth=1');
      return;
    }
    assert.ok(session?.includes('Secure'));
    assert.equal(callback.headers.get('location'), base + '/tasks?filter=active');
    const me = await (await get('/api/auth/me', session.split(';')[0])).json();
    assert.equal(me.user.email, email);
  }
  await roundTrip({ state: random() });
  assert.equal(idp.exchanges(), 0);
  await roundTrip({ nonce: random() });
  await roundTrip({ email: 'outside@example.test' });
  await roundTrip({ verified: false });
  await roundTrip();
  assert.equal(idp.exchanges(), 4);
  assert.ok(!server.logs().includes(idp.secret));
});
