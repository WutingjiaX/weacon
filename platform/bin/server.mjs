import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import next from 'next';
import { pluginForPath } from '../module/integrations/plugins.mjs';
import { configureServer, trustedRequest } from './configure-server.mjs';
import { ensureDatabase } from './weacon-platform.js';

const dir = fileURLToPath(new URL('../', import.meta.url));
const readJson = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const { basePath } = readJson('../.next/routes-manifest.json');
const { version } = readJson('../../weacon-agent/package.json');
const config = configureServer(process.env, basePath, version);
const { host, port } = config;
await ensureDatabase();

// Next registers its own upgrade handler on the first request. Keep that
// listener separate so only one service writes each WebSocket handshake.
const nextUpgrades = createServer();
const app = next({ dev: false, dir, hostname: host, port, httpServer: nextUpgrades });
await app.prepare();
const handler = app.getRequestHandler();
const agents = await import('./agent-channel-gateway.mjs');
const terminal = await import('./terminal-gateway.mjs');

const server = createServer(async (request, response) => {
  if (!trustedRequest(request, config)) {
    response.writeHead(403).end();
    return;
  }
  try {
    const path = new URL(request.url, config.endpoint).pathname;
    const plugin = pluginForPath(path.slice(basePath.length));
    if (plugin && !config.integrations[plugin]) return response.writeHead(404).end();
    await handler(request, response);
  } catch (error) {
    console.error('[weacon] request failed', error.message);
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }
});

server.on('upgrade', (request, socket, head) => {
  if (!trustedRequest(request, config)) return socket.destroy();
  const path = request.url.split('?')[0];
  if (path === basePath + '/agent-channel-ws') agents.server.emit('upgrade', request, socket, head);
  else if (path === basePath + '/terminal-ws') terminal.server.emit('upgrade', request, socket, head);
  else socket.destroy();
});
server.listen(port, host, () => console.log('Weacon ready at ' + process.env.WEACON_PUBLIC_URL));

function stop() {
  server.close(async () => {
    await app.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
