import assert from 'node:assert/strict';
import test from 'node:test';
import { agentMentionRanges } from '../app/lib/chatMentions.mjs';

const personal = { kind: 'agent', agentScope: 'personal', agentConfigId: 42, token: '@agent:personal:42', label: 'e2eloop 端到端验收 Agent' };
const team = { ...personal, agentScope: 'team', teamId: 2, token: '@agent:team:2:42' };

test('tags retain exact identities, repeated mentions, punctuation and document positions', () => {
  const text = `请找（${personal.token}）和 ${team.token}\n${personal.token} 验收`;
  const ranges = agentMentionRanges(text, [personal, team, personal]);
  assert.deepEqual(ranges.map((item) => item.mention), [personal, team, personal]);
  assert.deepEqual(ranges.map((item) => text.slice(item.from, item.to)), [personal.token, team.token, personal.token]);
});

test('literal IDs, URLs, prefixes and malformed metadata stay plain text', () => {
  for (const text of [`${personal.token}0`, `https://example/${personal.token}`, `${personal.token}.md`, `prefix${personal.token}`]) {
    assert.deepEqual(agentMentionRanges(text, [personal]), []);
  }
  assert.deepEqual(agentMentionRanges(personal.token, []), []);
  assert.deepEqual(agentMentionRanges(personal.token, [{ ...personal, token: '@agent:personal:7' }]), []);
});

test('native history can use a snapshotted name without turning ordinary composer text into a reference', () => {
  const text = `@${personal.label} 请验收`;
  assert.deepEqual(agentMentionRanges(text, [personal]), []);
  assert.equal(agentMentionRanges(text, [personal], true)[0].mention, personal);
  assert.deepEqual(agentMentionRanges(text, [personal, team], true), []);
});

test('overlapping names prefer the longest match and label punctuation is literal', () => {
  const short = { ...personal, label: 'Review' };
  const long = { ...team, label: 'Review Agent ($&)' };
  const ranges = agentMentionRanges('@Review Agent ($&) 请验收', [short, long], true);
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0].mention, long);
});

test('raw messages keep display-name literals plain even when history fallback is allowed', () => {
  const text = `${personal.token} 请检查日志里的字面量：@${personal.label}`;
  const ranges = agentMentionRanges(text, [personal], true);
  assert.deepEqual(ranges.map((item) => text.slice(item.from, item.to)), [personal.token]);
});

test('a raw Agent token disables name fallback for the whole message, including another identity', () => {
  const other = { ...team, label: '另一个 Agent' };
  const text = `${personal.token} 日志里写着 @${other.label}`;
  assert.deepEqual(agentMentionRanges(text, [personal, other], true).map((item) => item.mention), [personal]);
});

test('fully normalized history still renders multiple unambiguous Agent names', () => {
  const other = { ...team, label: '团队验收 Agent' };
  const text = `@${personal.label} 和 @${other.label} 请验收`;
  assert.deepEqual(agentMentionRanges(text, [personal, other], true).map((item) => item.mention), [personal, other]);
});
