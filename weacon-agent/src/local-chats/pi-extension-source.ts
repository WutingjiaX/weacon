/** Native Pi observer and scoped Weacon Agent tools installed into the user's existing CLI. */
export const piExtensionSource = String.raw`import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, createHmac, randomUUID } from 'node:crypto';

export default function weaconLocalPi(pi) {
  if (process.env.WEACON_MANAGED_SESSION === '1' || process.env.WEACON_TASK_CONTEXT_TOKEN
    || process.env.WEACON_CHAT_ID || process.env.WEACON_TASK_ID) return;
  const home = path.resolve(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'));
  const root = path.join(os.homedir(), '.weacon', 'local-chats');
  const marker = path.join(os.homedir(), '.weacon', 'plugins', 'pi-' + createHash('sha256').update(home).digest('hex').slice(0, 16) + '.json');
  const read = file => {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.size > 2097152
        || (process.getuid && stat.uid !== process.getuid())) return;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {}
  };
  let context, registration;
  const timers = new Set();
  const enabled = (expected = registration) => {
    const rows = read(path.join(root, 'installation.json'));
    const current = Array.isArray(rows) && rows.find(row => row.provider === 'pi' && row.providerHome === home);
    return expected && current && current.bindingFingerprint === expected.bindingFingerprint
      && current.providerHomeKey === expected.providerHomeKey && fs.realpathSync(home) === expected.realHome
      && read(marker)?.disabled !== true;
  };
  const properties = {
    list: {},
    start: { scope: { type: 'string', enum: ['personal', 'team'] }, agentId: { type: 'integer', minimum: 1 },
      teamId: { type: 'integer', minimum: 1 } },
    status: {},
    read: { path: { type: 'string', minLength: 1, maxLength: 1024 },
      offset: { type: 'integer', minimum: 0, description: 'Use nextOffset to read the following chunk' } },
  };
  const required = { list: [], start: ['scope', 'agentId'], status: [], read: ['path'] };
  const descriptions = {
    list: 'List runnable and visible personal and team Weacon Agents for a requested Weacon Agent task.',
    start: 'Activate the confirmed Weacon Agent in this native Pi session and get the Platform recording receipt.',
    status: 'Check the Weacon Agent activation and Platform recording status of this native Pi session.',
    read: 'Read a relative file from the currently activated Weacon Agent package for this Pi session.',
  };
  function toolResult(value) {
    return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} };
  }
  function refuse(code, error) { return toolResult({ ok: false, code, error }); }
  function localConnection() {
    const control = read(path.join(os.homedir(), '.weacon', 'agent-local-control.json'));
    return control && control.bindingFingerprint === registration.bindingFingerprint && /^[A-Za-z0-9_-]{43}$/.test(control.token || '')
      && typeof control.url === 'string' && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(control.url) ? control : undefined;
  }
  async function invokeAgent(operation, params, signal, ctx) {
    try {
      if (!enabled()) return refuse('PLUGIN_DISABLED', 'Weacon Pi extension is not active for this Provider Home');
      const file = ctx.sessionManager.getSessionFile();
      if (!file) return refuse('PERSISTED_SESSION_REQUIRED', 'Weacon Agent requires a persistent Pi session');
      const sessions = fs.realpathSync(path.join(registration.realHome, 'sessions'));
      const parent = fs.realpathSync(path.dirname(file));
      if (parent !== sessions && !parent.startsWith(sessions + path.sep)) {
        return refuse('PERSISTED_SESSION_REQUIRED', 'The Pi session file must be in the registered session directory');
      }
      const sessionId = ctx.sessionManager.getSessionId();
      if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(sessionId)) {
        return refuse('SESSION_UNAVAILABLE', 'Weacon cannot verify the current Pi session');
      }
      const { bindingFingerprint, provider, providerHomeKey } = registration;
      const control = localConnection();
      if (!control) return refuse('WEACON_NOT_CONNECTED', 'The Weacon agent for this Pi installation is unavailable');
      const cwd = fs.realpathSync(ctx.cwd);
      const transcriptPath = path.join(parent, path.basename(file));
      const payload = Buffer.from(JSON.stringify({ bindingFingerprint, provider, providerHomeKey, sessionId, cwd, transcriptPath, issuedAt: Date.now() })).toString('base64url');
      const signature = createHmac('sha256', control.token).update(payload).digest('base64url');
      const input = { operation, sessionProof: payload + '.' + signature };
      if (operation === 'start') input.agentRef = { scope: params.scope, agentId: params.agentId, teamId: params.teamId };
      if (operation === 'read') input.resource = { path: params.path, offset: params.offset };
      const timeout = AbortSignal.timeout(60_000);
      const res = await fetch(control.url + '/internal/local-chats/agent', {
        method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + control.token, 'content-type': 'application/json' },
        body: JSON.stringify(input), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const result = await res.json();
      if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') {
        return refuse('BROKER_RESPONSE_INVALID', 'The Weacon agent returned an invalid response');
      }
      return toolResult(result);
    } catch (error) {
      if (signal?.aborted) return refuse('CANCELLED', 'The Weacon request was cancelled');
      const code = error?.cause?.code || error?.code;
      if (code === 'EACCES' || code === 'EPERM') return refuse('LOCAL_ACCESS_DENIED', 'Pi cannot access the local Weacon agent');
      if (code === 'ECONNREFUSED') return refuse('WEACON_NOT_CONNECTED', 'The local Weacon agent is unavailable');
      return refuse('WEACON_REQUEST_FAILED', 'The Weacon request failed. Check the activation status before retrying');
    }
  }
  for (const [operation, description] of Object.entries(descriptions)) {
    pi.registerTool({
      name: 'weacon_agent_' + operation, label: 'Weacon Agent ' + operation, description,
      parameters: { type: 'object', properties: properties[operation], required: required[operation], additionalProperties: false },
      execute: (_callId, params, signal, _onUpdate, ctx) => invokeAgent(operation, params, signal, ctx),
    });
  }
  const emit = async event => {
    try {
      if (!context || !enabled()) return;
      const file = context.sessionManager.getSessionFile();
      if (!file || !fs.existsSync(file)) return;
      const previous = registration;
      const eventId = randomUUID();
      const record = { eventId, provider: 'pi', providerHome: home, providerHomeKey: registration.providerHomeKey,
        bindingFingerprint: registration.bindingFingerprint, sessionId: context.sessionManager.getSessionId(),
        cwd: context.cwd, transcriptPath: file, event, observedAt: new Date().toISOString() };
      const control = localConnection();
      if (control) try {
        const response = await fetch(control.url + '/internal/local-chats/observe', {
          method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + control.token, 'content-type': 'application/json' },
          body: JSON.stringify(record), signal: AbortSignal.timeout(150),
        });
        await response.body?.cancel();
        if (response.status === 202 || [400, 403, 409, 422].includes(response.status)) return;
      } catch { /* The legacy durable inbox remains available while rebinding or upgrading. */ }
      if (!enabled(previous)) return;
      const queue = path.join(root, 'queue');
      for (const directory of [root, queue]) {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        const stat = fs.lstatSync(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077)
          || (process.getuid && stat.uid !== process.getuid())) return;
      }
      if (fs.readdirSync(queue).length >= 10000) return;
      const target = path.join(queue, Date.now() + '-' + eventId + '.json');
      const temporary = target + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, target);
    } catch { /* Observation failures never interrupt the native terminal. */ }
  };
  const afterNativeWrite = event => {
    const timer = setTimeout(() => { timers.delete(timer); emit(event); }, 0);
    timers.add(timer);
  };
  pi.on('session_start', (_event, ctx) => {
    context = ctx;
    const rows = read(path.join(root, 'installation.json'));
    registration = Array.isArray(rows) && rows.find(row => row.provider === 'pi' && row.providerHome === home);
    afterNativeWrite('SessionStart');
  });
  pi.on('message_end', event => {
    if (event.message?.role === 'user') afterNativeWrite('UserPromptSubmit');
  });
  pi.on('agent_settled', () => {
    try {
      if (!context || !enabled()) return;
      // Native non-model metadata proves retries/compaction/follow-ups have settled.
      pi.appendEntry('weacon-local-settled', { sessionId: context.sessionManager.getSessionId() });
      emit('Stop');
    } catch { /* Native interaction remains unaffected. */ }
  });
  pi.on('session_shutdown', () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear(); emit('SessionEnd'); context = undefined; registration = undefined;
  });
}
`;
