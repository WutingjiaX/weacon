import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../managed-skills/weacon-cli/', import.meta.url));
const entry = path.join(root, 'SKILL.md');
const prefix = 'Weacon 官方 CLI。';
const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/;

export function routerContent(directory = root) {
  const references = path.join(directory, 'references');
  const routes = fs.readdirSync(references).sort().map(file => {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(file)) throw new Error(`Invalid router reference: ${file}`);
    const content = fs.readFileSync(path.join(references, file), 'utf8');
    const meta = parse(content.match(frontmatter)?.[1] ?? '');
    if (meta?.name !== file.slice(0, -3) || typeof meta.description !== 'string' || !meta.description.trim()) {
      throw new Error(`Reference needs matching name and complete description: ${file}`);
    }
    return { file, name: meta.name, description: meta.description.trim() };
  });
  if (!routes.length) throw new Error('weacon-cli needs at least one capability');
  // Copy every capability's full description; never maintain a hand-written summary here.
  const description = prefix + routes.map(route => route.description).join('');
  if (description.length > 1024) throw new Error('Router description exceeds 1024 characters; shorten descriptions without dropping capabilities');
  const file = path.join(directory, 'SKILL.md');
  const before = fs.readFileSync(file, 'utf8');
  if (!frontmatter.test(before) || !/<!-- routes:start -->[\s\S]*?<!-- routes:end -->/.test(before)) {
    throw new Error('Router frontmatter or route markers are missing');
  }
  const table = ['| 能力 | 何时读取 |', '| --- | --- |', ...routes.map(route =>
    `| [${route.name}](references/${route.file}) | ${route.description.replaceAll('|', '\\|')} |`)];
  return before.replace(frontmatter, () => `---\nname: weacon-cli\ndescription: ${JSON.stringify(description)}\n---`)
    .replace(/<!-- routes:start -->[\s\S]*?<!-- routes:end -->/,
      () => `<!-- routes:start -->\n${table.join('\n')}\n<!-- routes:end -->`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const expected = routerContent();
  if (process.argv.includes('--check')) {
    if (fs.readFileSync(entry, 'utf8') !== expected) {
      throw new Error('weacon-cli description/routes are stale; run pnpm --filter @weacon/weacon-agent skills:sync');
    }
  } else fs.writeFileSync(entry, expected);
}
