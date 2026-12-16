import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
const nativeRequire = createRequire(import.meta.url);

/** Runs the production TypeScript with explicit, isolated boundary adapters. */
export function groupInitializationLoader(overrides = {}) {
  const cache = new Map();
  function load(relative) {
    const file = path.resolve(root, relative);
    if (cache.has(file)) return cache.get(file);
    const exports = {};
    cache.set(file, exports);
    const compiled = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    new Function('exports', 'require', compiled)(exports, (name) => {
      if (name === 'server-only') return {};
      if (name.startsWith('node:')) return nativeRequire(name);
      assert.ok(name.startsWith('.'), `Unexpected external dependency: ${name}`);
      const target = path.resolve(path.dirname(file), name);
      const key = path.relative(root, target);
      if (Object.hasOwn(overrides, key)) return overrides[key];
      for (const candidate of [target, `${target}.ts`, `${target}.js`, path.join(target, 'index.ts')]) {
        if (!existsSync(candidate) || path.extname(candidate) === '') continue;
        if (candidate.endsWith('.mjs') || candidate.endsWith('.js')) return nativeRequire(candidate);
        return load(path.relative(root, candidate));
      }
      throw new Error(`Missing test dependency: ${name}`);
    });
    return exports;
  }
  return load;
}
