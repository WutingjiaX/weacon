import { WebSocket } from 'ws';

const MAX_BYTES = 1024 * 1024;
type Send = (type: string, payload: Record<string, unknown>) => boolean;

/** The reverse channel only attaches the existing ticket-authenticated server. */
export function createWsTerminalBridge(port: number, send: Send) {
  const streams = new Map<string, WebSocket>();
  const close = (streamId: string) => {
    const socket = streams.get(streamId);
    streams.delete(streamId);
    socket?.close();
  };
  return {
    handle(type: string, payload: Record<string, unknown>): void {
      const streamId = String(payload.streamId ?? '');
      if (!/^[a-f0-9-]{36}$/i.test(streamId)) throw new Error('invalid terminal stream');
      if (type === 'terminal.open') {
        if (streams.has(streamId)) return;
        if (streams.size >= 4 || typeof payload.ticket !== 'string' || payload.ticket.length > 256) {
          send('terminal.close', { streamId, code: 1013, reason: 'terminal capacity or ticket invalid' });
          return;
        }
        const socket = new WebSocket(`ws://127.0.0.1:${port}/terminal?ticket=${encodeURIComponent(payload.ticket)}`, {
          maxPayload: MAX_BYTES, handshakeTimeout: 10_000,
        });
        streams.set(streamId, socket);
        socket.on('open', () => send('terminal.ready', { streamId }));
        socket.on('message', (data, binary) => {
          if (!send('terminal.data', { streamId, data: data.toString('base64'), binary })) close(streamId);
        });
        socket.on('close', (code, reason) => {
          if (streams.get(streamId) === socket) streams.delete(streamId);
          send('terminal.close', { streamId, code, reason: reason.toString() });
        });
        socket.on('error', () => {
          send('terminal.close', { streamId, code: 1011, reason: 'agent terminal unavailable' });
          close(streamId);
        });
      } else if (type === 'terminal.data') {
        const socket = streams.get(streamId);
        if (!socket || socket.readyState !== WebSocket.OPEN) return;
        if (typeof payload.data !== 'string' || payload.data.length > Math.ceil(MAX_BYTES / 3) * 4
          || socket.bufferedAmount >= MAX_BYTES) {
          send('terminal.close', { streamId, code: 1013, reason: 'terminal backpressure limit reached' });
          close(streamId);
          return;
        }
        socket.send(Buffer.from(payload.data, 'base64'), { binary: payload.binary === true });
      } else if (type === 'terminal.close') close(streamId);
      else throw new Error('invalid terminal frame');
    },
    stop(): void { for (const id of streams.keys()) close(id); },
  };
}
