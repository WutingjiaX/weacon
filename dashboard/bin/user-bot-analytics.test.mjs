import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('User Bot reason metrics keep pre-migration rows explicitly unknown', () => {
	const analytics = read('module/analytics.ts');
	assert.match(analytics, /WHEN ingress_result IS NULL THEN 'historical_unknown'/);
	assert.match(analytics, /WHEN ingress_result = 'accepted' AND ingress_reason IS NULL THEN 'accepted'/);
	assert.match(analytics, /SUM\(status = 'succeeded' AND completed_at IS NOT NULL\) AS succeeded/);
	assert.match(analytics, /SUM\(status = 'failed' AND completed_at IS NOT NULL\) AS failed/);
});

test('User Bot records use authenticated parameterized server filtering and cursor pagination', () => {
	const analytics = read('module/analytics.ts');
	const route = read('app/api/user-bot-records/route.ts');
	const panel = read('app/UserBotPanel.tsx');
	assert.match(route, /parseSession\(token\)/);
	assert.match(route, /getUserBotRecords/);
	assert.match(analytics, /m\.id < \?/);
	assert.match(analytics, /LIMIT 51/);
	assert.match(analytics, /\[from, to, input\.scene, input\.scene, input\.scene, input\.status/);
	assert.match(panel, /api\/user-bot-records/);
	assert.match(panel, /beforeId/);
	assert.match(panel, /requestVersion/);
});
