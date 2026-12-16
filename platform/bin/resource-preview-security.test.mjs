import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown, { defaultUrlTransform } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import ts from 'typescript';
import * as relativeFileLink from '../app/lib/relativeFileLink.mjs';

const platformRoot = path.resolve(import.meta.dirname, '..');
const apiSource = fs.readFileSync(path.join(platformRoot, 'app/api/resources/preview/route.ts'), 'utf8');
const fileSource = fs.readFileSync(path.join(platformRoot, 'module/agents/files.ts'), 'utf8');
const markdownSource = fs.readFileSync(path.join(platformRoot, 'app/components/ChatMarkdown.tsx'), 'utf8');
const rightPanelSource = ['app/components/TaskRightPanel.tsx', 'app/components/FileResourceContent.tsx', 'app/lib/filePreview.ts'].map((file) => fs.readFileSync(path.join(platformRoot, file), 'utf8')).join('\n');
const worktreeApiSource = fs.readFileSync(path.join(platformRoot, 'app/api/tasks/[taskId]/files/route.ts'), 'utf8');
const chatResourcesSource = fs.readFileSync(path.join(platformRoot, 'app/components/ChatResources.tsx'), 'utf8');
const rightPanelPreferencesSource = fs.readFileSync(path.join(platformRoot, 'app/lib/rightPanelPreferences.ts'), 'utf8');
const tasksViewSource = fs.readFileSync(path.join(platformRoot, 'app/tasks-view.tsx'), 'utf8');
const tasksNavigationSource = fs.readFileSync(path.join(platformRoot, 'app/tasks-navigation.ts'), 'utf8');
const agentFileSource = fs.readFileSync(path.join(platformRoot, '../weacon-agent/src/actions/files.ts'), 'utf8');
const { outputText: compiledMarkdown } = ts.transpileModule(markdownSource, { compilerOptions: {
	module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
} });

function renderChatLink(href) {
	let link;
	const requests = [];
	const exports = {};
	const modules = {
		react: React,
		'react/jsx-runtime': jsxRuntime,
		'react-markdown': { __esModule: true, defaultUrlTransform, default: ({ components, ...props }) => React.createElement(Markdown, {
			...props,
			components: { ...components, a: (attributes) => (link = components.a(attributes)) },
		}) },
		'remark-breaks': remarkBreaks,
		'remark-gfm': remarkGfm,
		'@/theme/tokens': { radius: {}, space: [], typography: { fontSize: {} } },
		'./ChatMarkdown.module.css': {},
		'../lib/basePath': { withBase: (url) => `/weacon${url}` },
		'../lib/relativeFileLink.mjs': relativeFileLink,
		'../lib/rightPanelPreferences': {
			requestDevboxFile(...args) {
				requests.push(['devbox', ...args]);
				return true;
			},
			requestWorktreeFile(...args) {
				requests.push(['worktree', ...args]);
				return true;
			},
		},
	};
	new Function('exports', 'require', compiledMarkdown)(exports, (name) => modules[name]);
	renderToStaticMarkup(React.createElement(exports.ChatMarkdown, { content: `[链接](${href})`, semantic: {}, chatId: 'chat' }));
	return {
		link, requests,
		click: async (modifiers = {}) => {
			let prevented = false;
			await link.props.onClick?.({ ...modifiers, preventDefault() { prevented = true; } });
			return prevented;
		},
	};
}

test('resource preview checks the owner first and scopes shared access to the current Chat', () => {
	assert.match(apiSource, /getChat\(identity\.ssoId, chatId\)/);
	assert.doesNotMatch(apiSource, /getChatForViewer/);
	assert.match(apiSource, /getChat\(identity\.ssoId, chatId\)\s*\?\? await getChatForOperator\(identity\.ssoId, chatId, \{ allowSharedContinue: true \}\)/);
	assert.match(apiSource, /getTaskForChatOwner\(chat\.owner_sso_id, chat\.task_id\)/);
	assert.match(fileSource, /operation: 'read', rootId: 'weacon-home'/);
});

test('resource preview rejects paths that can escape weacon-home', () => {
	assert.match(apiSource, /value\.startsWith\('\/'\)/);
	assert.match(apiSource, /value\.includes\('\\\\'\)/);
	assert.match(apiSource, /segment === '\.' \|\| segment === '\.\.'/);
	assert.match(markdownSource, /const marker = '\/\.weacon\/'/);
});

test('resource binary preview preserves the owner reader and limits reads to safe preview types', () => {
	assert.match(apiSource, /if \(!shared\) return readAgentBinaryChunk\(access, task\.agent_id, resourcePath!/);
	assert.match(apiSource, /X-Content-Type-Options': 'nosniff'/);
	assert.match(apiSource, /Accept-Ranges/);
	assert.match(apiSource, /Content-Range/);
	assert.match(apiSource, /ReadableStream/);
	assert.match(apiSource, /Content-Security-Policy/);
	assert.match(agentFileSource, /payload\.encoding === 'base64'/);
	assert.match(agentFileSource, /BINARY_PREVIEW_MIME_TYPES/);
	assert.equal(agentFileSource.includes("'application/pdf'"), true);
	assert.equal(agentFileSource.includes("'image/svg+xml'"), true);
	assert.match(agentFileSource, /validBinaryPreview/);
	assert.match(agentFileSource, /MAX_BINARY_CHUNK_BYTES/);
});

test('worktree resource links are consumed by the matching task panel and focus the file tree', () => {
	assert.match(rightPanelPreferencesSource, /cancelable: true/);
	assert.match(rightPanelPreferencesSource, /return event\.defaultPrevented/);
	assert.match(rightPanelPreferencesSource, /if \(!detail\.suppressOpen\) persistRightPanelTab\('file'\)/);
	assert.match(rightPanelSource, /onFocusConsumed\?\.\(focusRequestId\)/);
	assert.match(rightPanelSource, /fileFocusRequest\?\.taskId === taskId && \(fileFocusRequest\.filePath \|\| fileFocusRequest\.absoluteFilePath\)/);
	assert.match(rightPanelSource, /scrollToFileTreeRow\(filePath\)/);
	assert.match(tasksViewSource, /searchParams\.get\('resource'\)/);
	assert.match(tasksViewSource, /request\.taskId !== selection\.taskId/);
	assert.match(tasksViewSource, /event\.preventDefault\(\)/);
	assert.match(tasksViewSource, /setFileFocusRequest\(focusCurrentWorktree/);
	assert.match(tasksViewSource, /if \(!focusCurrentWorktree && !managesActiveTask && request\.absoluteFilePath\) \{\s*request\.suppressOpen = true/);
	assert.match(tasksViewSource, /current\?\.taskId === selection\.taskId \? current : null/);
	assert.match(tasksViewSource, /fileFocusRequest=\{fileFocusRequest\}/);
	assert.match(tasksViewSource, /requestWorktreeFile\(match\[1\], match\[2\]/);
	assert.match(tasksViewSource, /params\.delete\('resource'\)/);
	assert.match(tasksNavigationSource, /params\.delete\('resource'\)/);
});

test('Markdown local file URLs focus the Worktree and keep a valid deep link for modified clicks', async () => {
	const absolutePath = '/home/dev/.weacon/tasks/task/worktree/repo/docs/perfguard#design.gif';
	const { link, requests, click } = renderChatLink(`file://${absolutePath.replace('#', '%23')}`);
	const target = new URL(link.props.href, 'https://example.com');
	assert.equal(target.pathname, '/weacon/tasks');
	assert.equal(target.searchParams.get('resource'), 'tasks/task/worktree/repo/docs/perfguard#design.gif');
	assert.equal(target.searchParams.get('chat'), 'chat');
	assert.equal(link.props.target, undefined);
	assert.equal(await click({ ctrlKey: true }), false);
	assert.deepEqual(requests, []);
	assert.equal(await click(), true);
	assert.deepEqual(requests, [['devbox', absolutePath, { taskId: 'task', filePath: 'repo/docs/perfguard#design.gif', line: undefined }]]);
});

test('Markdown preserves the line on absolute file links outside the current worktree', async () => {
	const external = renderChatLink('file:///tmp/report%20output.txt:42:3');
	assert.equal(await external.click(), true);
	assert.deepEqual(external.requests, [['devbox', '/tmp/report output.txt', { line: 42 }]]);
	assert.match(tasksViewSource, /taskId: selection\.taskId, filePath: undefined \}/);
});

test('Markdown resolves existing Worktree resource links and leaves web URLs to the browser', async () => {
	const resource = renderChatLink('/weacon/resource?chatId=chat&path=tasks/task/worktree/repo/demo.gif');
	assert.equal(await resource.click(), true);
	assert.deepEqual(resource.requests, [['worktree', 'task', 'repo/demo.gif', undefined]]);
	const web = renderChatLink('//example.com/perfguard-design.gif');
	assert.equal(web.link.props.href, '//example.com/perfguard-design.gif');
	assert.equal(web.link.props.target, '_blank');
	assert.equal(await web.click(), false);
	assert.deepEqual(web.requests, []);
	for (const href of ['file://example.com/repo/demo.gif', 'javascript:alert(1)']) {
		const blocked = renderChatLink(href);
		assert.equal(blocked.link.type, 'span');
		assert.equal(await blocked.click(), false);
	}
});

test('worktree images use the DevBox-use scoped binary reader and render as images instead of text', () => {
	assert.match(worktreeApiSource, /requireDevboxUse\(task\.agent_id, identity\)/);
	assert.match(worktreeApiSource, /requireDevboxOwner\(task\.agent_id, identity\)/);
	assert.match(worktreeApiSource, /readAgentBinaryChunk\(identity, task\.agent_id, workspacePath/);
	assert.match(worktreeApiSource, /binaryOperation === 'preview'/);
	assert.match(worktreeApiSource, /Content-Security-Policy/);
	assert.match(rightPanelSource, /PREVIEW_IMAGE_EXTENSIONS\.has\(extension\)/);
	assert.match(rightPanelSource, /operation: 'preview'/);
	assert.match(rightPanelSource, /onError=\{\(error\) => setFile\(\{ ok: false/);
});

test('absolute DevBox file links open the current task drawer and render multimodal previews', () => {
	assert.match(markdownSource, /absoluteDevboxFile/);
	assert.match(markdownSource, /requestDevboxFile\(absoluteFile\.path/);
	assert.match(markdownSource, /absolutePath: absoluteFile\.path/);
	assert.match(apiSource, /safeAbsolutePath/);
	assert.match(apiSource, /readAgentFileBinaryChunk\(access, task\.agent_id, absolutePath/);
	assert.match(tasksViewSource, /request\.absoluteFilePath/);
	assert.match(rightPanelSource, /operation: 'read-absolute'/);
	assert.match(rightPanelSource, /operation: 'preview-absolute'/);
	assert.match(rightPanelSource, /previewKind === 'image'/);
	assert.match(rightPanelSource, /previewKind === 'audio'/);
	assert.match(rightPanelSource, /previewKind === 'video'/);
	assert.match(rightPanelSource, /previewKind === 'pdf'/);
	assert.match(rightPanelSource, /file\?\.ok && !file\.binary/);
	assert.match(rightPanelSource, /if \(downloadUrl\)/);
	assert.match(worktreeApiSource, /absoluteOperation === 'download-absolute'/);
	assert.match(worktreeApiSource, /Accept-Ranges/);
	assert.match(worktreeApiSource, /Content-Range/);
});

test('chat attachment cards inherit the user bubble foreground color', () => {
	assert.match(chatResourcesSource, /color: 'inherit', border: '1px solid color-mix\(in srgb, currentColor 18%, transparent\)'/);
	assert.match(chatResourcesSource, /ellipsis style=\{\{ color: 'inherit' \}\}/);
});
