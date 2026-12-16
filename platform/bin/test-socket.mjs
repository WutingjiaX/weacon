import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';

export const testSocket = process.env.WEACON_TEST_SOCKET;
if (testSocket) {
  if (!/^\/tmp\/weacon-db-[A-Za-z0-9]{6}\/mysql\.sock$/.test(testSocket)) throw new Error('Run pnpm run test:sql');
  const dir = lstatSync(dirname(testSocket));
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) || !lstatSync(testSocket).isSocket()) {
    throw new Error('Expected a private temporary SQL fixture');
  }
}
