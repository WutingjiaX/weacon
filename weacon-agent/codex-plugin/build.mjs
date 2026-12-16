import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { routerContent } from '../scripts/sync-skill-router.mjs';

const source = new URL('./', import.meta.url);
const references = new URL('../managed-skills/weacon-cli/references/', source);
const bundledReferences = ['agent-config.md', 'weacon-chat.md'];

function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function buildCodexPlugin(output = fileURLToPath(new URL('../../output/', source))) {
  const { name } = JSON.parse(readFileSync(new URL('plugin.json', source), 'utf8'));

  mkdirSync(output, { recursive: true });
  const marketplace = mkdtempSync(path.join(output, 'weacon-codex-marketplace-'));
  try {
    const marketplaceConfig = path.join(marketplace, '.agents', 'plugins');
    const plugin = path.join(marketplace, 'plugins', name);
    const skill = path.join(plugin, 'skills', name);
    mkdirSync(marketplaceConfig, { recursive: true });
    mkdirSync(path.join(skill, 'references'), { recursive: true });
    mkdirSync(path.join(plugin, 'assets'));

    for (const file of ['plugin.json', 'mcp.json', 'mentions.mjs', 'targets.mjs', 'picker.html']) {
      copyFileSync(new URL(file, source), path.join(plugin, file));
    }
    copyFileSync(new URL('README.md', source), path.join(marketplace, 'README.md'));
    copyFileSync(new URL('../../platform/public/favicon-512x512.png', source), path.join(plugin, 'assets', 'weacon.png'));
    for (const file of bundledReferences) {
      const content = readFileSync(new URL(file, references), 'utf8');
      const scoped = content.replace(/\[([^\]\n]+)\]\(([a-z0-9-]+\.md)(?:#[^)]*)?\)/g,
        (link, label, target) => bundledReferences.includes(target) ? link : label);
      writeFileSync(path.join(skill, 'references', file), scoped);
    }
    const skillEntry = path.join(skill, 'SKILL.md');
    copyFileSync(new URL('skill-entry.md', source), skillEntry);
    writeFileSync(skillEntry, routerContent(skill));
    writeJson(path.join(marketplaceConfig, 'marketplace.json'), {
      name: 'weacon',
      interface: { displayName: 'Weacon' },
      plugins: [{
        name,
        source: { source: 'local', path: `./plugins/${name}` },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        category: 'Productivity',
      }],
    });
    return marketplace;
  } catch (error) {
    rmSync(marketplace, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(buildCodexPlugin());
}
