import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const platformRoot = path.resolve(import.meta.dirname, '..');
const resources = fs.readFileSync(path.join(platformRoot, 'app/components/ChatResources.tsx'), 'utf8');

test('chat resource drop only captures files and reuses the shared uploader', () => {
  assert.match(resources, /dataTransfer\.types\)\.includes\('Files'\)/);
  assert.match(resources, /void uploadFiles\(dropped\.files\)/);
  assert.match(resources, /webkitGetAsEntry/);
  assert.match(resources, /暂不支持上传文件夹/);
});

test('all chat composers expose the shared file drop target', () => {
  for (const panelName of ['tasks-app-server-chat-panel.tsx', 'tasks-claude-chat-panel.tsx']) {
    const panel = fs.readFileSync(path.join(platformRoot, 'app', panelName), 'utf8');
    assert.match(panel, /useChatResourceUpload\(/, panelName);
    assert.match(panel, /useChatResourceDrop\(/, panelName);
    assert.match(panel, /\.\.\.resourceDrop\.dropHandlers/, panelName);
    assert.match(panel, /ChatResourceDropOverlay visible=\{resourceDrop\.dragActive\}/, panelName);
    assert.match(panel, /disabled=\{(?:steering\.busy \|\| )?!workingDirectoryReady \|\| resourceUpload\.uploading \|\| (?:effortSaving \|\| )?\(!input\.trim\(\)/, panelName);
  }
});
