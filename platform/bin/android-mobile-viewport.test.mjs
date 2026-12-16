import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

const layout = read('app/layout.tsx');
const shell = read('app/components/AppShell.tsx');
const mobileCss = read('app/chat-mobile.css');
const claudePanel = read('app/tasks-claude-chat-panel.tsx');
const appServerPanel = read('app/tasks-app-server-chat-panel.tsx');

test('Android narrow screens track the visual viewport and wide screens restore the legacy height', () => {
	assert.match(layout, /root\.dataset\.mobileOs = android \? 'android' : ios \? 'ios' : 'other'/);
	assert.match(layout, /if \(!android\) return/);
	assert.match(layout, /matchMedia\('\(max-width: 767px\)'\)/);
	assert.match(layout, /if \(!mobileViewport\.matches\)[\s\S]*removeProperty\('--weacon-viewport-height'\)/);
	assert.match(layout, /if \(viewport && Math\.abs\(viewport\.scale - 1\) > 0\.01\) return/);
	assert.match(layout, /const height = viewport\?\.height \|\| window\.innerHeight/);
	assert.match(layout, /window\.visualViewport\?\.addEventListener\('resize', syncViewportHeight/);
	assert.match(layout, /mobileViewport\.addEventListener\('change', syncViewportHeight\)/);
	assert.match(shell, /var\(--weacon-viewport-height, 100vh\)/);
});

test('Android chat composers add safe-area padding without changing the iOS rule', () => {
	assert.match(mobileCss, /html\[data-mobile-os='android'\] \.weacon-chat-input-area/);
	assert.match(mobileCss, /calc\(12px \+ env\(safe-area-inset-bottom\)\)/);
	assert.match(mobileCss, /\.weacon-chat-composer[\s\S]*font-size: 16px !important/);
	assert.match(claudePanel, /className="weacon-chat-input-area"/);
	assert.match(appServerPanel, /className="weacon-chat-input-area"/);
});
