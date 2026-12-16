import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { Command } from 'commander';
import { registerAgentConfigCommands } from '../dist/agent-config-cli.js';

test('Agent management reference covers every implemented command and its examples parse without executing operations', async () => {
  const reference = fs.readFileSync(new URL('../managed-skills/weacon-cli/references/agent-config.md', import.meta.url), 'utf8');
  const examples = [...reference.matchAll(/^weacon-agent agent-config (.+)$/gm)].map(match => match[1]);
  assert.ok(examples.length > 0);
  const documented = new Set();
  const supported = new Set();
  for (const example of examples) {
    const program = new Command().exitOverride();
    registerAgentConfigCommands(program);
    const intercept = (command, ancestors = []) => {
      const route = [...ancestors, command.name()];
      if (command.commands.length) command.commands.forEach(child => intercept(child, route));
      else {
        const name = route.join(' ');
        supported.add(name);
        // Exercise the real command/option parser while forbidding broker/file mutations.
        command.action(() => { documented.add(name); });
      }
    };
    program.commands.forEach(command => intercept(command));
    const args = [...example.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map(match => match[1] ?? match[2] ?? match[3]);
    await program.parseAsync(['agent-config', ...args], { from: 'user' });
  }
  assert.deepEqual([...documented].sort(), [...supported].sort(), 'new CLI capabilities must be documented in the routed reference');
});
