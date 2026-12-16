import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const readApp = (file) => fs.readFileSync(new URL(`../app/${file}`, import.meta.url), 'utf8');

test('Tab from the working directory selector focuses every agent composer', () => {
	const bar = readApp('components/ChatWorkingDirectoryBar.tsx');
	assert.match(bar, /onInputKeyDown=/);
	assert.match(bar, /event\.key !== 'Tab' \|\| event\.shiftKey/);
	assert.match(bar, /event\.preventDefault\(\);[\s\S]*onFocusComposer\(\)/);

	for (const panel of ['tasks-claude-chat-panel.tsx', 'tasks-app-server-chat-panel.tsx']) {
		assert.match(readApp(panel), /onFocusComposer=\{\(\) => textareaRef\.current\?\.focus\(\)\}/);
	}
});
