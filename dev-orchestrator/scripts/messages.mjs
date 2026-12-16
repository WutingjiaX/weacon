// Feishu group presentation only. The frozen text and the broker receipts stay authoritative.
const states = {
  not_submitted: ['未提交', 'orange'], unknown: ['回执待核对', 'orange'],
  pending_approval: ['待机主审批', 'blue'], approved_pending_dispatch: ['已批准待派发', 'blue'],
  rejected: ['机主已拒绝', 'red'], approval_expired: ['审批已过期', 'orange'],
  approval_failed: ['审批或派发失败', 'red'], selecting: ['选择工作区', 'blue'],
  creating: ['创建工作区', 'blue'], initializing: ['初始化中', 'blue'],
  dispatching: ['派发中', 'blue'], dispatch_unknown: ['派发待核对', 'orange'],
  accepted: ['已接收', 'blue'], queued: ['已排队', 'blue'], running: ['开发中', 'blue'],
  succeeded: ['本轮成功', 'green'], failed: ['失败', 'red'], cancelled: ['已取消', 'orange'],
};
export const knownStatus = status => Object.hasOwn(states, status);
const plain = content => ({ tag: 'plain_text', content });
const section = content => ({ tag: 'div', text: plain(content) });
const note = content => ({ tag: 'div', text: { ...plain(content), text_color: 'grey', text_size: 'notation' } });
const md = content => ({ tag: 'markdown', content });
const line = s => String(s ?? '').replace(/\s+/gu, ' ').trim();
const clip = (s, n) => [...s].length > n ? [...s].slice(0, n - 1).join('') + '…' : s;
// Only renderer-owned markup may create a mention, a link or a status tag.
const literal = s => line(s).replace(/https?:\/\/\S+/gi, '〔链接〕').replace(/@/g, '＠')
  .replace(/</g, '＜').replace(/>/g, '＞').replace(/([\\*`~_\[\]|])/g, '\\$1');

function link(label, value, fallback = '') {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !/[()<>\[\]\\\s]/.test(url.href)) {
      return '[' + label + '](' + url.href + ')';
    }
  } catch { /* A missing URL leaves a label or no link. */ }
  return fallback;
}

function references(requirement, rootUrl) {
  const label = requirement?.id ? 'Weacon 需求 #' + requirement.id : '';
  return [label && link(label, requirement.url, label), link('Meego 工作项', requirement?.meegoUrl),
    link('总对话', rootUrl)].filter(Boolean).join(' · ');
}

function disclosure(requirement, team) {
  const manual = requirement?.meegoSource === 'manual' ? '手填关联，未经 Meego API 核验。\n' : '';
  return manual + '团队 ' + team + ' 成员可只读查看关联任务的对话。';
}

function itemTitle(item) {
  const text = item.text.trim();
  const marker = /^【([^】]{1,16})】\s*/.exec(text);
  const label = line(item.label) || marker?.[1] || item.agentName || 'Agent #' + item.agentId;
  const detail = text.slice(marker?.[0].length ?? 0);
  const summary = line(item.summary) || clip(line(detail.split(/[。；\n]/u)[0] || detail), 42);
  return { label, summary };
}

function workspace(item, full = false) {
  const device = item.devboxId
    ? '指定 ' + (item.devboxName || item.devboxId) + (full ? ' (' + item.devboxId + ')' : '') +
      (item.devboxOwner && !item.approvalVersion ? ' · 机主 ' + item.devboxOwner : '') : item.devboxName || '';
  if (item.reuse) {
    const target = full ? (item.taskId ? 'Task ' + item.taskId : '原派单 ' + item.fromRequestId + ' 对应的 Task') : '原 Task';
    return ['复用 ' + target + '，新建独立 Agent Chat（第 ' + item.round + ' 轮）', device].filter(Boolean).join(' · ');
  }
  if (item.workspaceMode === 'bound') return [device, '使用已绑定的 Task'].filter(Boolean).join(' · ');
  if (!item.workspaceMode && device) return device; // old, explicitly pinned plans
  return [device || (item.approvalVersion ? '自动选机，已锁定执行机器' : '平台自动选机'), '新建 Task', item.newTaskReason].filter(Boolean).join(' · ');
}

function details(plan, terminal) {
  const elements = [];
  if (plan.requirement?.name && plan.requirement.name !== plan.title) elements.push(section('需求原名 · ' + plan.requirement.name));
  if (terminal || plan.background !== brief(plan)) elements.push(section(plan.background));
  plan.items.forEach((item, index) => {
    if (elements.length) elements.push({ tag: 'hr' });
    elements.push(section((index + 1) + '. ' + itemTitle(item).label + ' · ' + item.agentName + ' #' + item.agentId),
      section(item.text));
    if (terminal || item.reuse || item.devboxId) elements.push(note(workspace(item, true)));
  });
  return { tag: 'collapsible_panel', expanded: false,
    header: { title: plain('查看任务原文与验收要求'), icon_position: 'right',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' } },
    elements };
}

function brief(plan) {
  const background = line(plan.background).replace(/(?:Meego\s*[：:]?\s*)?https:\/\/meego\.(?:feishu\.cn|larkoffice\.com)\/\S+?(?=[，。；\s]|$)/gi, '')
    .replace(/Weacon\s*需求\s*#\d+/gi, '').replace(/[，；\s]+$/u, '');
  return background === plan.title ? '' : clip(background, 84);
}

function assignments(plan) {
  const elements = [];
  const shared = plan.items.every(t => !t.devboxId && !t.devboxName && !t.reuse && !t.newTaskReason && t.workspaceMode === plan.items[0].workspaceMode);
  for (const item of plan.items) {
    const { label, summary } = itemTitle(item);
    const agent = (label === item.agentName ? 'Agent' : item.agentName) + ' #' + item.agentId;
    elements.push(md('**' + literal(label) + '**　' + literal(summary)),
      note([(item.approvalVersion ? '机主 ' : '') + item.ownerName + ' 审批', agent, shared ? '' : workspace(item)].filter(Boolean).join('  ·  ')));
  }
  if (shared) elements.push(note('工作区  ·  ' + workspace(plan.items[0])));
  return elements;
}

function approvalButtons(biz_id) {
  return { tag: 'column_set', flex_mode: 'none', columns: ['approve', 'reject'].map(verdict => ({
    tag: 'column', width: 'weighted', weight: 1, elements: [{
      tag: 'button', width: 'fill', type: verdict === 'approve' ? 'primary' : 'danger',
      text: plain(verdict === 'approve' ? '同意' : '拒绝'),
      behaviors: [{ type: 'callback', value: { kind: 'approval_card', biz_id, verdict } }],
    }],
  })) };
}

function beijingTime(time) {
  const date = new Date(time);
  if (!Number.isFinite(date.getTime())) return '';
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric',
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(date) + ' 北京时间';
}

// Use the URL of this round's receipt, never the parent or a previous round's Chat.
function receiptEntry(result, rootUrl) {
  const { taskId, chatId, chatUrl, chatLinkError, requestId, status } = result;
  if (!chatLinkError && taskId && chatId && chatUrl && rootUrl) {
    try {
      const url = new URL(chatUrl);
      const root = new URL(rootUrl);
      if (url.origin === root.origin && url.pathname === root.pathname && url.pathname.endsWith('/tasks')
        && !url.hash && url.searchParams.size === 2 && url.searchParams.get('task') === taskId
        && url.searchParams.get('chat') === chatId && chatId !== root.searchParams.get('chat')) {
        const entry = link('查看对话', chatUrl);
        if (entry) return '  ·  ' + entry;
      }
    } catch { /* An invalid URL must not hide the rest of the progress report. */ }
  }
  if (!requestId || (!chatLinkError && !['running', 'succeeded'].includes(status))) return '';
  const reason = chatLinkError?.code === 'CHAT_LINK_RESTRICTED' ? '链接受限' : '回执暂无可用链接';
  return '  ·  ' + reason + '，请向 Agent 负责人索取对话链接（工单 ' + literal(requestId) + '）';
}

function progress(plan, results, rootUrl) {
  const counts = new Map();
  const rows = [];
  const tasks = plan.items.map(itemTitle);
  results.forEach(({ status }, i) => {
    const item = plan.items[i];
    const { label, summary } = tasks[i];
    const repeated = tasks.some((other, j) => i !== j && other.label === label);
    const name = literal(label + (repeated ? ' · ' + clip(summary, 22) : ''));
    counts.set(status, (counts.get(status) || 0) + 1);
    const pending = status === 'pending_approval' && rows.find(row =>
      row.status === status && row.member === item.ownerMemberId && row.owner === item.ownerName);
    if (pending) pending.names.push(name);
    else rows.push({ status, names: [name], member: item.ownerMemberId, owner: item.ownerName,
      entry: receiptEntry(results[i], rootUrl) });
  });
  const attention = status => ['orange', 'red'].includes(states[status][1]);
  rows.sort((a, b) => Number(attention(b.status)) - Number(attention(a.status)));
  const summary = [...counts].map(([s, n]) => n + ' 项' + states[s][0]).join('  ·  ');
  const notes = [];
  if (counts.has('cancelled')) {
    const missing = results.filter(r => r.status === 'cancelled').every(r => !r.error);
    notes.push((missing ? '回执未说明取消原因，未自动重发。' : '已取消的任务未自动重发。') + '请先联系负责人核实。');
  }
  if (counts.has('unknown') || counts.has('dispatch_unknown')) notes.push('有回执待核对，先查原工单，避免重复派单。');
  if (counts.has('not_submitted')) notes.push('请先核对未提交项的需求与工作区，再恢复派单。');
  if (['failed', 'approval_failed', 'approval_expired', 'rejected'].some(s => counts.has(s))) {
    notes.push('请先与负责人核对原工单，再决定是否重新申请。');
  }
  if (counts.has('pending_approval')) notes.push('请机主在提交后 24 小时内处理私聊工单。');
  const allSucceeded = counts.size === 1 && counts.has('succeeded');
  if (allSucceeded) notes.push('请发起人核对交付结果并验收。');
  return { summary, rows, notes, tone: rows.some(r => attention(r.status)) ? 'orange' : allSucceeded ? 'green' : 'blue' };
}

export function approvalCard(plan, team, outcome, results, rootUrl) {
  const approved = outcome?.verdict === 'approve';
  const report = approved && progress(plan, results, rootUrl);
  const title = plan.title;
  const stage = outcome?.label || (plan.parent_biz_id ? '补充审批' : '待审批');
  const tone = outcome ? report?.tone || 'grey' : 'blue';
  const subtitle = report?.summary || (outcome ? '本次未派单' :
    '研发派单  ·  ' + plan.items.length + ' 项任务  ·  ' + new Set(plan.items.map(item => item.ownerMemberId)).size + ' 位审批人');
  const refs = references(plan.requirement, rootUrl);
  const elements = [];
  if (refs) elements.push(md(refs));
  if (!outcome) {
    const background = brief(plan);
    if (background) elements.push(section(background));
    elements.push({ tag: 'hr' }, ...assignments(plan), details(plan));
    if (plan.requirement) elements.push(note(disclosure(plan.requirement, team)));
    elements.push(md('<at id=' + plan.initiator_open_id + '></at> 请确认分工。同意后由执行机器的机主审批。'),
      approvalButtons(plan.biz_id));
  } else {
    elements.push(md("审批人  <person id='" + outcome.operator_open_id + "' show_name=true show_avatar=false></person>  ·  " + beijingTime(outcome.time)));
    if (report) {
      elements.push({ tag: 'hr' });
      for (const { status, names, owner, entry } of report.rows) {
        const [label, color] = states[status];
        elements.push(md('<text_tag color="' + color + '">' + label + '</text_tag>  **' + names.join('、') + '**  ·  ' + literal(owner) + entry));
      }
      elements.push(...report.notes.map(note));
    } else elements.push(section('未向机主提交工单。需要调整分工时，请在原话题补充。'));
    elements.push(details(plan, true));
  }
  const card = { schema: '2.0', config: { update_multi: true, enable_forward: false, summary: { content: stage + ' · ' + title } },
    header: { template: tone, title: plain(title), subtitle: plain(subtitle),
      text_tag_list: [{ tag: 'text_tag', text: plain(stage), color: tone }] },
    body: { direction: 'vertical', elements } };
  // A terminal update can be larger than the original draft (more status rows and links).
  // Keep the decision and the status rows. The approved original remains in the journal.
  if (outcome && cardBytes(card) >= 29000) elements.pop();
  return card;
}

export const cardBytes = card => Buffer.byteLength(JSON.stringify({ content: JSON.stringify(card) }));

export function groupMessage(plan, outcome, results, rootUrl, refresh) {
  const header = '**' + literal(plan.title) + '**';
  const refs = references(plan.requirement, rootUrl);
  if (!outcome) return [header + ' · 等待发起人审批', '请在原审批卡确认分工。', refs].filter(Boolean).join('\n');
  if (outcome.verdict === 'reject') return [header + ' · 发起人已拒绝', '本次未派单，已保留 Weacon 需求。', refs].filter(Boolean).join('\n');
  const { rows, summary, notes, tone } = progress(plan, results, rootUrl);
  const phase = refresh ? (tone === 'green' ? '待验收' : '进度更新') : '发起人已同意';
  return [header + ' · ' + phase + '\n' + summary,
    rows.map(({ names, owner, status, entry }) => '• **' + names.join('、') + '**　' + states[status][0] + '  ·  ' + literal(owner) + entry).join('\n'),
    notes.join('\n'), refs].filter(Boolean).join('\n\n');
}

export function requirementMessage(value) {
  return ['**' + (value.existing ? '已复用需求' : '已创建需求') + '**　' + literal(value.name),
    references(value), value.meegoSource === 'manual' && 'Meego 链接为手填关联，未经 API 核验。'].filter(Boolean).join('\n');
}

export function missingFieldsMessage(fields) {
  const names = fields.map(field => field === 'requirement_name' ? '需求名称' : literal(field.replace(/^association_values\./, '')));
  return '**还需要补充 ' + names.length + ' 项信息**\n' + names.map(name => '• ' + name).join('\n') +
    '\n请在本话题回复，补齐后我会继续创建需求。';
}
