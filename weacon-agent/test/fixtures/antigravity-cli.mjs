#!/usr/bin/env node
// Offline ACP peer. Exercises the actual stdio boundary without user credentials.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

if (process.argv.includes('--version')) { console.log('fixture-1'); process.exit(0); }
if (process.argv.includes('--help')) { console.log('ACP stdio'); process.exit(0); }
if (process.argv[2] === 'models') {
  if (process.env.AGY_TEST_AUTH) process.exit(1);
  console.log('Fetching available models...');
  console.log('gemini-second-low\tGemini Second (Low)');
  console.log('gemini-second-high\tGemini Second (High)');
  console.log('gemini-second-low\tGemini Second (Low)');
  console.log('orchestrator-neon\tOrchestrator (Neon)');
  process.exit(0);
}
if (!process.argv.includes('--dangerously-skip-permissions')) throw new Error('full permission flag missing');
if (process.env.WEACON_AUTH || process.env.OPENAI_API_KEY) throw new Error('resident credentials leaked');
const store = path.join(process.env.HOME, 'native'); fs.mkdirSync(store, { recursive: true });
fs.appendFileSync(path.join(store, 'acp-invocations.log'), `${process.pid}\n`);
const sessions = new Map();
const waits = new Map();
let hanging;
let authenticated = !process.env.AGY_TEST_AUTH;
function send(value) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n'); }
function update(sessionId, update) { send({ method: 'session/update', params: { sessionId, update } }); }
function file(id) { return path.join(store, id + '.json'); }
function options() { return [
  { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-test', options: [{ value: 'gemini-test', name: 'Gemini Test' }, { value: 'gemini-second', name: 'Gemini Second' }] },
  { id: 'thinking', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
]; }
async function handle(message) {
  if (!message.method) { const wait = waits.get(message.id); if (wait) { waits.delete(message.id); wait(message.result); } return; }
  const { id, method, params = {} } = message;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: {
    loadSession: true, sessionCapabilities: { resume: {}, close: {} }, promptCapabilities: { image: true, embeddedContext: true },
    _meta: { antigravity: { systemPrompt: { append: true } } },
  }, authMethods: [{ id: 'gemini-api-key' }] } });
  if (method === 'authenticate') {
    if (params.methodId !== 'gemini-api-key' || process.env.GEMINI_API_KEY !== 'fixture-key') throw new Error('unexpected authentication source');
    authenticated = true; return send({ id, result: {} });
  }
  if (method === 'session/new' || method === 'session/resume' || method === 'session/load') {
    if (!authenticated) return send({ id, error: { code: -32000, message: 'Authentication required' } });
    const sessionId = params.sessionId || randomUUID();
    if (params.sessionId && !fs.existsSync(file(sessionId))) return send({ id, error: { code: -32002, message: 'unknown session' } });
    const session = params.sessionId ? JSON.parse(fs.readFileSync(file(sessionId), 'utf8')) : { messages: [], configOptions: options() };
    if (params._meta?.antigravity?.systemPrompt?.append) session.systemPrompt = params._meta.antigravity.systemPrompt.append;
    sessions.set(sessionId, session); fs.writeFileSync(file(sessionId), JSON.stringify(session));
    if (method === 'session/load') for (const message of session.messages) update(sessionId, message);
    return send({ id, result: { sessionId, configOptions: session.configOptions } });
  }
  if (method === 'session/set_config_option') {
    const session = sessions.get(params.sessionId);
    const option = session.configOptions.find(option => option.id === params.configId);
    if (!option?.options.some(option => option.value === params.value)) return send({ id, error: { code: -32602, message: 'unsupported selection' } });
    option.currentValue = params.value; fs.writeFileSync(file(params.sessionId), JSON.stringify(session));
    return send({ id, result: { configOptions: session.configOptions } });
  }
  if (method === 'session/cancel') {
    if (hanging) { send({ id: hanging, result: { stopReason: 'cancelled' } }); hanging = undefined; }
    return;
  }
  if (method === 'session/prompt') {
    const session = sessions.get(params.sessionId);
    const text = params.prompt.filter(part => part.type === 'text').map(part => part.text).join('\n');
    if (text === 'crash') { process.stderr.write('deliberate fixture crash'); process.exit(17); }
    if (text === 'crash-orphan') {
      const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 5000)'], { stdio: ['ignore', 1, 2] });
      fs.writeFileSync(path.join(store, 'orphan.pid'), String(descendant.pid));
      process.stderr.write('crash with descendant holding pipes'); process.exit(17);
    }
    if (text === 'hang') { hanging = id; return; }
    const record = message => { session.messages.push(message); update(params.sessionId, message); };
    record({ sessionUpdate: 'user_message_chunk', messageId: randomUUID(), content: { type: 'text', text } });
    if (text === 'question' || text === 'optional-only-question') {
      const choice = { title: 'Choose', type: 'string', enum: ['A', 'B'] };
      const comment = { title: 'Optional comment', type: 'string' };
      const requestedSchema = text === 'question'
        ? { type: 'object', required: ['choice'], properties: { choice, comment } }
        : { type: 'object', properties: { comment } };
      const response = await new Promise(resolve => { waits.set('question-1', resolve); send({ id: 'question-1', method: 'elicitation/create', params: {
        sessionId: params.sessionId, mode: 'form', message: 'Choose', requestedSchema,
      } }); });
      session.questionAnswer = response;
    }
    const approval = await new Promise(resolve => { waits.set('permission-1', resolve); send({ id: 'permission-1', method: 'session/request_permission', params: {
      sessionId: params.sessionId, options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
    } }); });
    if (approval.outcome.optionId !== 'yes') throw new Error('full access was not applied');
    record({ sessionUpdate: 'tool_call', toolCallId: randomUUID(), title: 'Read source', kind: 'read', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'source content' } }] });
    const messageId = randomUUID();
    record({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: '回答' } });
    record({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: `✓ ${session.configOptions[0].currentValue}` } });
    session.lastPrompt = params.prompt; fs.writeFileSync(file(params.sessionId), JSON.stringify(session));
    return send({ id, result: { stopReason: text === 'limit' ? 'max_tokens' : 'end_turn' } });
  }
  send({ id, error: { code: -32601, message: 'method not found' } });
}
readline.createInterface({ input: process.stdin }).on('line', line => { void handle(JSON.parse(line)).catch(error => { console.error(error.message); process.exit(1); }); }).on('close', () => process.exit(0));
