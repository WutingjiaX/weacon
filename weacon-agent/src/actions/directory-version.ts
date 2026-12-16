import fs from 'node:fs';

/** Directory membership changes update nanosecond timestamps; identity detects replacements. */
export function readDirectoryVersion(directory: string): string {
  const stat = fs.statSync(directory, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
}
