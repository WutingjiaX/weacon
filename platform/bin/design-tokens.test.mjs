// 设计语言守卫：页面与组件不得写死颜色、圆角和过渡时长，一律走 theme/tokens.ts。
// 规范见 DESIGN.md。确有需要的例外写进 ALLOWED，并说明原因。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function sources(directory) {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const relative = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return relative === 'app/api' ? [] : sources(relative);
    return /\.(tsx|ts|css)$/.test(entry.name) ? [relative] : [];
  });
}

const FILES = [...sources('app'), ...sources('theme')].filter((file) => file !== 'theme/tokens.ts');

const RULES = {
  color: /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b|\b(?:rgba?|hsla?)\(\s*[0-9]/,
  radius: /(?:border-radius|borderRadius)\s*:\s*['"`]?[1-9][0-9.]*(?:px)?(?![0-9.%])/,
  duration: /(?:transition|animation)[A-Za-z-]*['"]?\s*:[^;}]*?(?<![\w.-])(?!0m?s\b)[0-9]*\.?[0-9]+m?s\b/,
};

const ALLOWED = [
  // 登录页品牌面板固定深色，色值集中声明为该页局部变量。
  { file: 'app/login/login.module.css', line: /^\s*--login-brand-[a-z]+:/ },
  // 蒙版只用到不透明度，不是界面颜色。
  { file: 'app/login/login.module.css', line: /mask-image:/ },
  // 循环 / 一次性提示动画与进度过渡有自己的节奏，不属于交互时长档位。
  { file: 'app/components/BotProvisioningProgress.module.css', line: /animation: rotate 1s linear infinite/ },
  { file: 'app/components/DeviceUpdateBorder.module.css', line: /stroke-dashoffset 600ms linear/ },
  { file: 'app/components/VirtualChatList.tsx', line: /history-target-highlight 1000ms/ },
  { file: 'app/components/ChatSearch.module.css', line: /transition-delay: 50ms/ },
  { file: 'theme/global.css', line: /animation: weacon-(?:status-pulse|shimmer) / },
  { file: 'theme/global.css', line: /-duration: 0\.01ms !important/ },
];

for (const [name, pattern] of Object.entries(RULES)) {
  test(`UI sources take ${name} values from design tokens`, () => {
    const violations = FILES.flatMap((file) => fs.readFileSync(path.join(root, file), 'utf8').split('\n')
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => pattern.test(line))
      .filter(({ line }) => !ALLOWED.some((allowed) => allowed.file === file && allowed.line.test(line)))
      .map(({ line, index }) => `${file}:${index + 1}  ${line.trim().slice(0, 160)}`));
    assert.deepEqual(violations, [], `请改用 theme/tokens.ts 或 --bx-* 变量：\n${violations.join('\n')}`);
  });
}

// 对话流约定（DESIGN.md §5）：用户消息浅灰气泡，AI 消息无底色。
test('chat streams keep user prompts on the grey bubble and replies unfilled', () => {
  for (const file of ['app/tasks-claude-chat-panel.tsx', 'app/tasks-app-server-chat-panel.tsx']) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(source, /background: s\.bgUserBubble, ?\n? *color: s\.textPrimary/, `${file}: user bubble`);
    assert.doesNotMatch(source, /background: (?:isUser \? )?s\.colorPrimary/, `${file}: inverse bubble`);
    assert.doesNotMatch(source, /background: s\.bgHover[^\n]*\n?[^\n]*<ChatMarkdown|background: s\.bgHover,\n\s*padding/, `${file}: filled reply`);
  }
});
