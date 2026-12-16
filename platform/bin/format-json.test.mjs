import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const exports = {};
const source = fs.readFileSync(new URL('../app/lib/formatJson.ts', import.meta.url), 'utf8');
new Function('exports', ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(exports);
const { formatJson } = exports;

test('formats nested containers and is idempotent', () => {
  const formatted = formatJson('{"a":[1,{"empty":{},"list":[]}],"b":true}');
  assert.equal(formatted, '{\n  "a": [\n    1,\n    {\n      "empty": {},\n      "list": []\n    }\n  ],\n  "b": true\n}\n');
  assert.equal(formatJson(formatted), formatted);
});

test('formatting never changes precision, duplicate/numeric key order, escapes or string whitespace', () => {
  const input = String.raw`{"large":9007199254740993123,"exp":1e+400,"negative":-0,"2":2,"1":1,"dup":1,"dup":2,"text":" a , : { [ \" \\ \n 中文 "}`;
  const output = formatJson(input);
  assert.equal(output.split('\n').map((line) => line.trimStart()).join(''), input.replaceAll(':', ': ').replaceAll(':  ', ': '));
  assert.deepEqual(JSON.parse(output), JSON.parse(input));
});

test('invalid or incomplete JSON fails before producing content for saving', () => {
  for (const value of ['', '{"x":', '{"x":1,}', '{/*comment*/}', '[1,]', '{"x":NaN}', '{"x":01}', '{} {}']) {
    assert.throws(() => formatJson(value), SyntaxError);
  }
});

test('preserves BOM and CRLF; supports valid top-level primitives', () => {
  assert.equal(formatJson('\uFEFF{\r\n"x":1}'), '\uFEFF{\r\n  "x": 1\r\n}\r\n');
  for (const value of ['null', 'false', '0', '-0', '1e+400', '"hello"', '{}', '[]']) {
    assert.equal(formatJson(value), `${value}\n`);
  }
});
