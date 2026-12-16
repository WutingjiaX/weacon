import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// Existing lifecycle fixtures have no delegation. Reject accidental widening of those fixtures.
const gateway = {
  authorizedDigitalEmployee: async (_config, row) => { assert.ok(!row.digital_employee_json); return null; },
  validateDigitalEmployeeMessage: async () => null,
};
const auth = {};
const code = ts.transpileModule(readFileSync(new URL('../module/auth/digital-employees.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
new Function('exports', 'require', code)(auth, () => ({}));

export const legacyDigitalEmployeeModules = {
  './digital-employees': gateway,
  '../user-bot-gateway/digital-employees': gateway,
  '../auth/digital-employees': auth,
};
