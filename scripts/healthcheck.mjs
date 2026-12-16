import { get } from 'node:http';
const url = new URL(process.env.WEACON_PUBLIC_URL);
const path = url.pathname.replace(/\/+$/, '') + '/api/auth/providers';
const req = get({
  hostname: '127.0.0.1', port: process.env.WEACON_PORT || 4600, path,
  headers: { host: url.host }, timeout: 4000,
}, res => {
  res.resume();
  process.exitCode = res.statusCode === 200 ? 0 : 1;
});
req.on('error', () => { process.exitCode = 1; });
req.on('timeout', () => req.destroy());
