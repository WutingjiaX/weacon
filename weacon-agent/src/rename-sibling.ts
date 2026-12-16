import fs from 'node:fs';
import path from 'node:path';

/** Rename one entry without replacing an existing sibling (including dangling links). */
export function renameSibling(target: string, name: string): string {
  if (!name.trim() || name === '.' || name === '..' || /[/\\\0]/.test(name)) {
    throw new Error('名称无效');
  }
  const stat = fs.lstatSync(target);
  const destination = path.join(path.dirname(target), name);
  if (destination === target) return destination;
  if (stat.isDirectory()) {
    // Reserve the destination exclusively; rename may replace only this empty directory.
    fs.mkdirSync(destination, { mode: 0o700 });
    try {
      fs.renameSync(target, destination);
    } catch (error) {
      fs.rmdirSync(destination);
      throw error;
    }
  } else if (stat.isSymbolicLink()) {
    // On macOS link(2) can follow a dangling symlink. Recreate the link
    // exclusively with its exact relative payload, never the target contents.
    fs.symlinkSync(fs.readlinkSync(target), destination);
    try {
      fs.unlinkSync(target);
    } catch (error) {
      fs.unlinkSync(destination);
      throw error;
    }
  } else {
    fs.linkSync(target, destination);
    fs.unlinkSync(target);
  }
  return destination;
}
