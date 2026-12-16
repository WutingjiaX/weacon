// WS framing contract mirrored from weacon-agent/src/ws-wire.ts.
import crypto from 'node:crypto';
const CHUNK_BYTES = 256 * 1024;
const DIRECT_BYTES = 1024 * 1024;
/** Optional framing for results (native history) larger than a WS message limit. */
export function createWsWire(socket, enabled = false) {
    const incoming = new Map();
    const outgoing = [];
    let timer;
    let stopped = false;
    const schedule = (ms) => { if (!timer) {
        timer = setTimeout(pump, ms);
        timer.unref();
    } };
    const pump = () => {
        timer = undefined;
        if (stopped || socket.readyState !== 1) {
            outgoing.length = 0;
            return;
        }
        if (socket.bufferedAmount > DIRECT_BYTES) {
            schedule(10);
            return;
        }
        const item = outgoing[0];
        if (!item)
            return;
        const end = Math.min(item.bytes.length, item.offset + CHUNK_BYTES);
        try {
            socket.send(JSON.stringify({ version: 1, type: 'transport.chunk', connectionId: item.connectionId,
                payload: { id: item.id, index: item.offset / CHUNK_BYTES, total: Math.ceil(item.bytes.length / CHUNK_BYTES),
                    data: item.bytes.subarray(item.offset, end).toString('base64') } }));
        }
        catch {
            socket.terminate();
            return;
        }
        item.offset = end;
        if (end === item.bytes.length)
            outgoing.shift();
        if (outgoing.length)
            schedule(0);
    };
    const retention = setInterval(() => {
        for (const [id, item] of incoming)
            if (Date.now() - item.updatedAt > 30_000)
                incoming.delete(id);
    }, 10_000);
    retention.unref();
    return {
        enableChunks() { enabled = true; },
        send(message) {
            const raw = JSON.stringify(message);
            if (!enabled || Buffer.byteLength(raw) <= DIRECT_BYTES) {
                socket.send(raw);
                return;
            }
            outgoing.push({ bytes: Buffer.from(raw), offset: 0, id: crypto.randomUUID(), connectionId: message.connectionId ?? '' });
            schedule(0);
        },
        decode(raw, connectionId) {
            // Ordinary frames stay compatible with v1 peers.
            const frame = JSON.parse(raw);
            if (frame.type !== 'transport.chunk')
                return raw;
            if (!enabled || (connectionId && frame.connectionId !== connectionId))
                throw new Error('invalid chunk connection');
            const p = frame.payload ?? {};
            const id = String(p.id ?? ''), index = Number(p.index), total = Number(p.total);
            if (!/^[a-f0-9-]{36}$/i.test(id) || !Number.isSafeInteger(index) || !Number.isSafeInteger(total)
                || index < 0 || total < 1 || index >= total || typeof p.data !== 'string'
                || p.data.length > Math.ceil(CHUNK_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(p.data))
                throw new Error('invalid chunk frame');
            let item = incoming.get(id);
            if (!item) {
                if (index !== 0)
                    throw new Error('missing message chunk');
                item = { next: 0, total, parts: [], updatedAt: Date.now() };
                incoming.set(id, item);
            }
            if (item.next !== index || item.total !== total)
                throw new Error('unordered message chunk');
            item.parts.push(Buffer.from(p.data, 'base64'));
            item.next++;
            item.updatedAt = Date.now();
            if (item.next !== total)
                return null;
            incoming.delete(id);
            return Buffer.concat(item.parts).toString('utf8');
        },
        stop() { stopped = true; if (timer)
            clearTimeout(timer); clearInterval(retention); incoming.clear(); outgoing.length = 0; },
    };
}
