import { StreamLanguage, type StreamParser } from '@codemirror/language';
import { c, cpp, csharp, java, kotlin } from '@codemirror/legacy-modes/mode/clike';
import { css, less, sCSS } from '@codemirror/legacy-modes/mode/css';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { go } from '@codemirror/legacy-modes/mode/go';
import { json } from '@codemirror/legacy-modes/mode/javascript';
import { python } from '@codemirror/legacy-modes/mode/python';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { rust } from '@codemirror/legacy-modes/mode/rust';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { standardSQL } from '@codemirror/legacy-modes/mode/sql';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { html, xml } from '@codemirror/legacy-modes/mode/xml';
import { yaml } from '@codemirror/legacy-modes/mode/yaml';
import type { Extension } from '@codemirror/state';

const FILE_LANGUAGE_BY_EXTENSION: Record<string, StreamParser<unknown>> = {
  c, cc: cpp, cpp, cs: csharp, css, go, h: c, hpp: cpp, htm: html, html,
  java, json, jsonl: json, kt: kotlin, kts: kotlin, less, py: python,
  rs: rust, scss: sCSS, sh: shell, sql: standardSQL, toml, properties,
  xml, yaml, yml: yaml,
};

export async function languageExtensionForPath(path: string): Promise<Extension> {
  const fileName = path.split('/').pop()?.toLowerCase() ?? '';
  if (fileName === 'dockerfile' || fileName.startsWith('dockerfile.')) return StreamLanguage.define(dockerFile);
  if (fileName === 'makefile' || fileName.endsWith('.mk')) return StreamLanguage.define(shell);
  if (['.bashrc', '.profile', '.zshrc'].includes(fileName)) return StreamLanguage.define(shell);
  if (['.editorconfig', '.gitconfig'].includes(fileName)) return StreamLanguage.define(properties);
  const extension = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.') + 1) : '';
  if (['js', 'jsx', 'ts', 'tsx'].includes(extension)) {
    const { javascript } = await import('@codemirror/lang-javascript');
    return javascript({ jsx: extension.endsWith('x'), typescript: extension.startsWith('t') });
  }
  if (extension === 'md' || extension === 'markdown') {
    const { markdown } = await import('@codemirror/lang-markdown');
    return markdown();
  }
  if (fileName === '.env' || fileName.startsWith('.env.')) return StreamLanguage.define(properties);
  const parser = FILE_LANGUAGE_BY_EXTENSION[extension];
  return parser ? StreamLanguage.define(parser) : [];
}
