import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { WebSocket, WebSocketServer } from 'ws';

const MAX_BYTES = 1024 * 1024;
const safeCode = (code) => Number.isInteger(code) && ((code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999)) ? code : 1011;
function close(socket, code, reason) {
  if (socket.readyState !== WebSocket.OPEN) return;
  let text = String(reason || 'agent terminal disconnected');
  while (Buffer.byteLength(text) > 123) text = text.slice(0, -1);
  socket.close(safeCode(code), text);
}

/** WS-only terminal transport. Existing tickets and terminal semantics stay authoritative. */
export function createAgentChannelTerminals({ sockets, sessionSecret, send }) {
  const terminals = new Map();
  const webSockets = new WebSocketServer({ noServer: true, maxPayload: MAX_BYTES,
    handleProtocols: (protocols) => protocols.has('weacon-terminal') ? 'weacon-terminal' : false });
  const heartbeat = setInterval(() => {
    for (const [id, entry] of terminals) {
      if (entry.browser.isAlive === false) { entry.browser.terminate(); remove(id); }
      else { entry.browser.isAlive = false; entry.browser.ping(); }
    }
  }, 30_000);
  heartbeat.unref();
  const remove = (streamId, code = 1011, reason = 'agent channel disconnected') => {
    const entry = terminals.get(streamId);
    if (!entry) return;
    terminals.delete(streamId);
    clearTimeout(entry.timer);
    close(entry.browser, code, reason);
    send(entry.agent, { version: 1, type: 'terminal.close', connectionId: entry.agent.connectionId, payload: { streamId } });
  };
  return {
    upgrade(request, socket, head) {
      let claims;
      try {
        const token = String(request.headers['sec-websocket-protocol'] || '').split(',')
          .map((value) => value.trim()).find((value) => value.startsWith('bearer.'))?.slice(7);
        claims = jwt.verify(token || '', sessionSecret, {
          algorithms: ['HS256'], audience: 'weacon-terminal-gateway', issuer: 'weacon-platform',
        });
        if (!claims || typeof claims === 'string' || claims.transport !== 'reverse-ws'
          || typeof claims.agentId !== 'string' || typeof claims.agentTicket !== 'string'
          || !claims.agentTicket || claims.agentTicket.length > 256) throw new Error('invalid terminal claims');
      } catch {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return;
      }
      const agent = sockets.get(claims.agentId);
      if (!agent || agent.readyState !== WebSocket.OPEN || !agent.terminalBridge || terminals.size >= 64) {
        socket.end('HTTP/1.1 503 Agent Unavailable\r\nConnection: close\r\n\r\n'); return;
      }
      webSockets.handleUpgrade(request, socket, head, (browser) => {
        const streamId = randomUUID();
        const entry = { agent, browser, ready: false, pending: [], timer: undefined };
        terminals.set(streamId, entry);
        browser.isAlive = true;
        browser.on('pong', () => { browser.isAlive = true; });
        entry.timer = setTimeout(() => remove(streamId, 1011, 'agent terminal unavailable'), 10_000);
        entry.timer.unref();
        browser.on('message', (data, binary) => {
          if (agent.bufferedAmount >= 16 * MAX_BYTES) { remove(streamId, 1013, 'agent backpressure limit reached'); return; }
          const payload = { streamId, data: data.toString('base64'), binary };
          if (entry.ready) send(agent, { version: 1, type: 'terminal.data', connectionId: agent.connectionId, payload });
          else if (entry.pending.length < 8) entry.pending.push(payload);
          else remove(streamId, 1013, 'terminal input queue full');
        });
        browser.on('close', () => remove(streamId));
        browser.on('error', () => remove(streamId));
        send(agent, { version: 1, type: 'terminal.open', connectionId: agent.connectionId,
          payload: { streamId, ticket: claims.agentTicket } });
      });
    },
    handle(agent, type, payload) {
      const streamId = String(payload.streamId ?? '');
      const entry = terminals.get(streamId);
      if (!entry || entry.agent !== agent) return;
      if (type === 'terminal.ready') {
        clearTimeout(entry.timer);
        entry.ready = true;
        for (const item of entry.pending.splice(0)) send(agent, { version: 1, type: 'terminal.data', connectionId: agent.connectionId, payload: item });
      } else if (type === 'terminal.data') {
        if (typeof payload.data !== 'string' || payload.data.length > Math.ceil(MAX_BYTES / 3) * 4
          || entry.browser.bufferedAmount >= MAX_BYTES) { remove(streamId, 1013, 'browser backpressure limit reached'); return; }
        if (entry.browser.readyState === WebSocket.OPEN) entry.browser.send(Buffer.from(payload.data, 'base64'), { binary: payload.binary === true });
      } else if (type === 'terminal.close') remove(streamId, payload.code, payload.reason);
      else throw new Error('invalid terminal frame');
    },
    detach(agent) { for (const [id, entry] of terminals) if (entry.agent === agent) remove(id); },
    stop() { clearInterval(heartbeat); for (const id of terminals.keys()) remove(id, 1012, 'gateway restart'); webSockets.close(); },
  };
}
