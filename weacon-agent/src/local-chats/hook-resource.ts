/** Standalone resource copied by the installer; no dependency on transient npm paths. */
export const hookSource = String.raw`#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const http = require('node:http');
// Weacon owns these processes; their hooks must never recursively register them.
if (process.env.WEACON_MANAGED_SESSION === '1' || process.env.WEACON_TASK_CONTEXT_TOKEN || process.env.WEACON_CHAT_ID || process.env.WEACON_TASK_ID) process.exit(0);
const args = process.argv.slice(2);
const arg = (key) => args[args.indexOf(key) + 1];
const provider = arg('--provider');
const event = arg('--event');
const providerHome = arg('--provider-home');
const agentTools = args.includes('--agent-tools');
const isToolHook = event === 'PreToolUse' && (provider === 'claude-code' || provider === 'codex') && agentTools;
if (!['claude-code', 'codex', 'traex'].includes(provider) || (!isToolHook && !['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'].includes(event)) || !providerHome || !path.isAbsolute(providerHome)) process.exit(0);
const root = path.join(os.homedir(), '.weacon', 'local-chats');
const diagnostic = (error) => {
  try { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); if (fs.lstatSync(root).isSymbolicLink()) return; fs.writeFileSync(path.join(root, 'hook-error.json'), JSON.stringify({ at: new Date().toISOString(), error: String(error.message || error).slice(0, 500) }), { mode: 0o600 }); } catch {}
};
const discover = () => {
  try {
    const control = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.weacon', 'agent-local-control.json'), 'utf8'));
    const url = new URL(control.url);
    if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && url.pathname === '/' && !url.username && !url.password
      && !url.search && !url.hash && typeof control.token === 'string' && control.token && Number.isSafeInteger(control.pid) && control.pid > 0) return control;
  } catch {}
};
const post = (control, endpoint, payload) => new Promise(resolve => {
  if (!control) { resolve(false); return; }
  let req;
  const deadline = setTimeout(() => { req?.destroy(); resolve(false); }, 180);
  const finish = ok => { clearTimeout(deadline); resolve(ok); };
  const body = JSON.stringify(payload);
  try {
    req = http.request(new URL('/internal/local-chats/' + endpoint, control.url), { method: 'POST', headers: {
      authorization: 'Bearer ' + control.token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
    } }, res => {
      let result = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { result += chunk; if (result.length > 8192) { req.destroy(); finish(false); } });
      res.on('error', () => finish(false));
      res.on('end', () => {
        try { finish(res.statusCode >= 200 && res.statusCode < 300 && JSON.parse(result).ok === true); }
        catch { finish(false); }
      });
    });
    req.on('error', () => finish(false));
    req.end(body);
  } catch { finish(false); }
});
let chunks = [], size = 0;
const timeout = setTimeout(() => process.exit(0), 1500);
process.stdin.on('data', (chunk) => { size += chunk.length; if (size > 1024 * 1024) { diagnostic(new Error('hook input exceeds 1 MiB')); process.exit(0); } chunks.push(chunk); });
process.stdin.on('end', async () => {
  try {
    if (!fs.lstatSync(root).isDirectory() || fs.lstatSync(root).isSymbolicLink()) throw new Error('unsafe local chats root');
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.agent_id || body.parent_session_id || body.subagent_type) return;
    const homes = JSON.parse(fs.readFileSync(path.join(root, 'installation.json'), 'utf8'));
    const registration = homes.find((row) => row.provider === provider && row.providerHome === path.normalize(providerHome));
    if (!registration) return;
    if (fs.realpathSync(providerHome) !== registration.realHome) throw new Error('Provider Home changed');
    const sessionId = body.session_id || body.sessionId || body.thread_id || body.threadId;
    const cwd = body.cwd;
    if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(sessionId) || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return;
    const control = discover();
    const { bindingFingerprint, providerHomeKey } = registration;
    const transcriptPath = body.transcript_path || body.transcriptPath || body.rollout_path;
    const persisted = provider === 'claude-code' || body.transcript_path !== null;
    const startEvent = event === 'SessionStart' || event === 'UserPromptSubmit';
    const current = control?.bindingFingerprint === bindingFingerprint ? control : undefined;
    const attestation = { provider, providerHome: registration.providerHome, bindingFingerprint, sessionId, cwd,
      ...(typeof transcriptPath === 'string' && path.isAbsolute(transcriptPath) ? { transcriptPath } : {}), observedAt: Date.now() };
    if (isToolHook) {
      const name = typeof body.tool_name === 'string' && /^mcp__weacon_local_agent__(list|start|status|read)$/.exec(body.tool_name);
      if (current && name && provider === 'codex' && persisted && attestation.transcriptPath) {
        // Codex provides the native thread independently in the MCP request metadata.
        // Refresh only when the native Hook observes the persisted session calling Weacon.
        await post(current, 'tool-attestation', attestation);
      } else if (current && name && provider === 'claude-code' && typeof body.tool_use_id === 'string') {
        await post(current, 'tool-attestation', { ...attestation, tool: name[1], callId: body.tool_use_id, arguments: body.tool_input });
      }
      return;
    }
    const toolAttestation = agentTools && provider === 'codex' && current && persisted && startEvent
      ? post(current, 'tool-attestation', attestation) : undefined;
    if (current && startEvent) {
      try {
        // Binding confirmation comes from the active broker; no stale cross-owner context.
        try { process.kill(current.pid, 0); } catch (error) { if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error; }
        const contexts = [];
        // Old managed installations still use the CLI proof until the approved tool is installed.
        if (persisted && !agentTools) {
          const payload = Buffer.from(JSON.stringify({ bindingFingerprint, provider, providerHomeKey, sessionId, cwd,
            ...(typeof transcriptPath === 'string' && path.isAbsolute(transcriptPath) ? { transcriptPath } : {}),
            issuedAt: Date.now() })).toString('base64url');
          const signature = crypto.createHmac('sha256', current.token).update(payload).digest('base64url');
          contexts.push('<weacon-local-session-context authority="plugin"><session-proof>' + payload + '.' + signature + '</session-proof></weacon-local-session-context>');
        }
        try {
          const locatorId = crypto.createHash('sha256').update(JSON.stringify([bindingFingerprint, provider, providerHomeKey, sessionId])).digest('hex');
          const locator = JSON.parse(fs.readFileSync(path.join(root, 'locators', locatorId + '.json'), 'utf8'));
          if (locator.bindingFingerprint === bindingFingerprint && locator.provider === provider && locator.sessionId === sessionId
            && /^[a-zA-Z0-9_-]{1,128}$/.test(locator.chatId || '') && /^[a-zA-Z0-9_-]{1,128}$/.test(locator.taskId || '')) {
            contexts.push('<weacon-chat-context authority="platform">\n<chat-id>' + locator.chatId + '</chat-id>\n<task-id>' + locator.taskId + '</task-id>\n<provider>' + provider + '</provider>\n</weacon-chat-context>');
          }
        } catch {}
        const context = contexts.join('\n');
        if (context) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }) + '\n');
      } catch {}
    }
    const eventId = crypto.randomUUID();
    const desktopLaunchRef = process.env.WEACON_DESKTOP_LAUNCH;
    const record = { eventId, desktopLaunchRef, provider, providerHome: registration.providerHome, providerHomeKey,
      bindingFingerprint, sessionId, cwd, event, transcriptPath, observedAt: new Date().toISOString() };
    if (await post(current, 'observe', record)) { await toolAttestation; return; }
    const queue = path.join(root, 'queue');
    fs.mkdirSync(queue, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(queue).isDirectory() || fs.lstatSync(queue).isSymbolicLink()) throw new Error('unsafe hook queue');
    fs.chmodSync(queue, 0o700);
    const files = fs.readdirSync(queue);
    // A lost ACK can leave the online receiver's identical record in this queue.
    if (files.some(name => name.endsWith('-' + eventId + '.json'))) { await toolAttestation; return; }
    // A bounded queue avoids an unbounded disk leak during extended disconnection.
    if (files.length >= 10000) throw new Error('hook queue full');
    const file = path.join(queue, Date.parse(record.observedAt) + '-' + eventId + '.json');
    const temp = file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    try { fs.linkSync(temp, file); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    finally { fs.rmSync(temp, { force: true }); }
    await Promise.all([post(current, 'events', {}), toolAttestation]);
  } catch (error) { diagnostic(error); }
  finally { clearTimeout(timeout); }
});
process.stdin.on('error', (error) => { diagnostic(error); clearTimeout(timeout); });
`;
