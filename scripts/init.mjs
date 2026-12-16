import { writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { makeAccount } from '../shared/accounts.mjs';

const args = process.argv.slice(2);
const addresses = args.filter(value => value !== '--account-only');
const accountOnly = args.includes('--account-only');
if (addresses.length > 1 || addresses.some(value => value.startsWith('-')) || (accountOnly && !addresses.length)) {
  console.error('Usage: node scripts/init.mjs [owner@example.com] [--account-only]');
  process.exit(1);
}
const user = await makeAccount(addresses[0] || 'owner@example.test');
if (accountOnly) {
  console.log('Account record (append to WEACON_ACCOUNTS, separated by commas)\n' + user.record);
} else {
  const random = () => randomBytes(32).toString('hex');
  const port = Number(process.env.WEACON_PORT || '4600');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid WEACON_PORT');
  const env = [
    'WEACON_PORT=' + port,
    'WEACON_PUBLIC_URL=http://127.0.0.1:' + port + '/weacon',
    'WEACON_SESSION_SECRET=' + random(),
    'WEACON_AGENT_WS_GATEWAY_SECRET=' + random(),
    'WEACON_BOT_CREDENTIAL_KEY=' + random(),
    'WEACON_ACCOUNTS=' + user.record,
    'WEACON_SUPER_ADMIN_EMAILS=' + user.email,
    'WEACON_DB_DATABASE=weacon',
    'WEACON_DB_USER=weacon',
    'WEACON_DB_PASSWORD=' + random(),
    'WEACON_DB_ROOT_PASSWORD=' + random(),
    'WEACON_DB_HOST=127.0.0.1',
    'WEACON_DB_PORT=3306',
    '# For the private Compose network or a trusted local MySQL only.',
    'WEACON_DB_ALLOW_PUBLIC_KEY_RETRIEVAL=1',
    '',
  ].join('\n');
  try {
    writeFileSync('.env', env, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    console.error('Existing .env left unchanged. To generate another account run node scripts/init.mjs you@example.com --account-only');
    process.exit(1);
  }
}
console.log('Save this login now. The password is shown once.\n' + user.email + '\n' + user.password);
