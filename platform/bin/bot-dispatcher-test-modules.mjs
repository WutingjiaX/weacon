import { readFileSync } from 'node:fs';
import * as crypto from 'node:crypto';
import ts from 'typescript';
import * as agentAssets from '../app/lib/agentAssets.ts';
import * as providers from '../module/tasks/providers.ts';

const compile = (name) => ts.transpileModule(readFileSync(new URL(`../module/user-bot-gateway/${name}.ts`, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const prompts = compile('bot-prompt-context');
const chats = compile('bot-chat');
const compatibility = compile('bot-agent-compatibility');

/** Preserve each harness's registry/store boundaries while executing the extracted helpers. */
export function botDispatcherTestModules(modules) {
  const dependencies = { '../../app/lib/agentAssets': agentAssets, '../tasks/providers': providers, ...modules };
  const run = (code) => {
    const exports = {};
    new Function('exports', 'require', code)(exports, (name) => dependencies[name] ?? (name === 'node:crypto' ? crypto : {}));
    return exports;
  };
  dependencies['./bot-agent-compatibility'] ??= run(compatibility);
  return { './bot-prompt-context': run(prompts), './bot-chat': run(chats), ...dependencies };
}
