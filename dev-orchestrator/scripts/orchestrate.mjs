// Node 18+. The Feishu runtime authenticates events and sends/patches cards.
// Keep Weacon writes and their receipts in a private journal across turns.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEAM, SOURCE, TASK, requireExecutionHome, checkSource, rootReady, requireWriteAccess } from './execution.mjs';
import { resolveRequirement, verifyRequirement } from './requirements.mjs';
import { approvalCard, cardBytes, groupMessage, knownStatus, requirementMessage, missingFieldsMessage } from './messages.mjs';

let journalRoot;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const businessId = (group, message) => 'dev_' + digest([group, message]).slice(0, 32);
const check = (condition, error) => { if (!condition) throw new Error(error); };
const present = s => typeof s === 'string' && s.trim().length > 0;
const id = s => typeof s === 'string' && /^[\w-]{1,128}$/.test(s);
function weacon(args, input) {
  const result = spawnSync('weacon-agent', [...args, '--json'], {
    input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 45000,
  });
  // Non-zero exits can carry a valid rejection, an unknown outcome or an expired approval.
  try {
    const response = JSON.parse(result.stdout);
    if (typeof response?.ok === 'boolean') return response;
  } catch { /* no authoritative receipt */ }
  return { ok: false, status: 'unknown', error: 'Weacon CLI 无有效回执，请核对安装、连接和原请求' };
}

const orchestrator = (op, args, input) => weacon(['orchestrator', op, '--team-id', String(TEAM), ...args], input);

function requirementCli(args) {
  if (args[1] === 'create') requireWriteAccess(weacon);
  return weacon(args);
}

function requireAgentDispatch(reuse = false) {
  const { stdout, status } = spawnSync('weacon-agent', ['orchestrator', 'dispatch-agent', '--help'],
    { encoding: 'utf8', timeout: 10000 });
  check(status === 0 && stdout.includes('--parent-chat') && stdout.includes('--requirement-id'),
    '调用端 weacon-agent 缺少关联总 Chat 和需求的 Agent 派单能力，请先升级');
  check(stdout.includes('--approval-version'), '调用端缺少 DevBox 机主审批预览，请升级 weacon-agent');
  if (reuse) check(stdout.includes('--task ') && stdout.includes('--from-request '),
    '调用端不支持在原 Task 新建 Agent Chat，请先升级，不能改为新建 Task');
}

function directory(op, field) {
  const rows = [];
  let cursor = 0;
  for (;;) {
    const page = orchestrator(op, cursor ? ['--cursor', String(cursor)] : []);
    check(page.ok && page.teamId === TEAM && Array.isArray(page[field]), page.error || '团队目录不完整');
    if (op === 'agents') checkSource(page);
    rows.push(...page[field]);
    if (page.nextCursor === null) break;
    check(Number.isSafeInteger(page.nextCursor) && page.nextCursor > cursor, '团队目录游标无效');
    cursor = page.nextCursor;
  }
  const keys = rows.map(row => op === 'agents' ? row.id : row.devboxId);
  check(new Set(keys).size === rows.length, '目录翻页期间发生变化，请重新查询');
  return rows;
}

// The device directory is only the subset shared for direct access. The
// Platform resolves the actual workspace from the Agent before owner approval.
const pinned = item => item.devboxId !== undefined || item.targetVersion !== undefined;

function discover(items) {
  const agents = directory('agents', 'agents');
  const needsDevices = items?.some(pinned);
  let devboxes = [], deviceWarning;
  if (needsDevices || (!items && agents.some(agent => agent.devboxes?.length))) {
    try { devboxes = directory('list', 'devboxes'); }
    catch (error) {
      if (needsDevices) throw error;
      deviceWarning = '共享设备资料暂不可用，仍可按 Agent 配置派单';
    }
  }
  return { teamId: TEAM, sourceDevboxId: SOURCE, taskId: TASK, rootReady: rootReady(weacon), agents, devboxes, deviceWarning };
}

function select(catalog, item) {
  const agent = catalog.agents.find(a => a.id === item.agentId);
  check(agent && present(agent.name) && present(agent.ownerName) && Number.isSafeInteger(agent.ownerMemberId)
    && ['bound', 'new'].includes(agent.workspaceMode), '共享 Agent、配置负责人或工作区模式不可用，请重新规划');
  check(present(item.text), '每项任务都需要完整正文');
  for (const [key, limit] of [['label', 12], ['summary', 48]]) {
    if (item[key] !== undefined) check(present(item[key]) && [...item[key].trim()].length <= limit,
      '请提供不超过 ' + limit + ' 字的任务' + (key === 'label' ? '标签' : '摘要'));
  }
  const selected = { label: item.label?.trim(), summary: item.summary?.trim(), agentId: agent.id, agentName: agent.name,
    agentOwnerName: agent.ownerName, agentOwnerMemberId: agent.ownerMemberId,
    workspaceMode: agent.workspaceMode, agentHash: digest([agent.scope, agent.description]), text: item.text };
  if (!pinned(item)) return selected;
  const match = agent.devboxes?.find(d => d.devboxId === item.devboxId);
  const box = catalog.devboxes.find(d => d.devboxId === item.devboxId);
  check(match && match.targetVersion === item.targetVersion && /^[a-f0-9]{64}$/.test(match.targetVersion)
    && box?.status === 'online', '指定的 DevBox 不可用或版本已变化，请重新规划');
  return { ...selected, devboxId: box.devboxId, devboxName: box.name, devboxOwner: box.ownerName, targetVersion: match.targetVersion,
    descriptionHash: digest([box.descriptionStatus, box.descriptionPath, box.description]) };
}

function workspaceArgs(item, requirementId, parentChatId) {
  return ['--agent', String(item.agentId), '--requirement-id', String(requirementId),
    ...(parentChatId ? ['--parent-chat', parentChatId] : []),
    ...(pinned(item) ? ['--devbox', item.devboxId, '--target-version', item.targetVersion] : []),
    ...(item.reuse && item.taskId ? ['--task', item.taskId] : []),
    ...(item.reuse && item.fromRequestId ? ['--from-request', item.fromRequestId] : [])];
}

function preview(item, requirementId, parentChatId) {
  const result = orchestrator('plan-agent', workspaceArgs(item, requirementId, parentChatId));
  check(result.ok && result.teamId === TEAM && result.sourceDevboxId === SOURCE && result.agentConfigId === item.agentId
    && present(result.approverName) && Number.isSafeInteger(result.approverMemberId) && result.approverMemberId > 0
    && /^[a-f0-9]{64}$/.test(result.approvalVersion), result.error || '无法核实目标 DevBox 机主，请检查平台和工作区');
  return { ownerName: result.approverName, ownerMemberId: result.approverMemberId, approvalVersion: result.approvalVersion,
    ...(present(result.devboxName) ? { devboxName: result.devboxName } : {}) };
}

function groupDirectory(group) {
  check(id(group) && group.startsWith('oc_'), '群 ID 无效');
  return join(journalRoot, digest(group));
}

function journal(group, biz, create = false) {
  check(typeof biz === 'string' && /^dev_[a-f0-9]{32}$/.test(biz), '业务 ID 无效');
  const dir = join(groupDirectory(group), biz);
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    read(key) {
      try { return JSON.parse(readFileSync(join(dir, key), 'utf8')); }
      catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    },
    // Atomically publish a complete immutable record. Two callbacks cannot both win.
    once(key, data) {
      const tmp = join(dir, randomUUID());
      writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
      try { linkSync(tmp, join(dir, key)); return true; }
      catch (e) { if (e.code === 'EEXIST') return false; throw e; }
      finally { unlinkSync(tmp); }
    },
  };
}

// Local metadata only. Do not search other groups or request anyone's Chat history.
function history(group, requirementId) {
  check(Number.isSafeInteger(requirementId) && requirementId > 0, '需要本群的 Weacon 需求 ID');
  let entries;
  try { entries = readdirSync(groupDirectory(group), { withFileTypes: true }); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const plans = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^dev_[a-f0-9]{32}$/.test(entry.name)) continue;
    const store = journal(group, entry.name);
    if (store.read('requirement')?.id !== requirementId) continue;
    const plan = store.read('plan');
    if (!plan || plan.group_id !== group || plan.biz_id !== entry.name) continue;
    plans.push({ biz_id: plan.biz_id, parent_biz_id: plan.parent_biz_id, title: plan.title,
      verdict: store.read('outcome')?.verdict, rootChatId: store.read('root')?.chatId,
      items: plan.items.map(({ agentId, agentName, requestId, round, fromRequestId }) =>
        ({ agentId, agentName, requestId, round: round ?? 1, fromRequestId })) });
  }
  return plans;
}

function chooseWorkspace(item, selected, parent, group) {
  const { fromRequestId, taskId, newTaskReason } = item;
  const base = { ...selected, round: 1 };
  if (newTaskReason !== undefined) {
    check(present(newTaskReason) && selected.workspaceMode === 'new' && taskId === undefined && fromRequestId === undefined,
      '明确新建 Task 时须填写原因，不能同时指定原工作区');
    return { ...base, newTaskReason };
  }
  if (taskId !== undefined) check(typeof taskId === 'string' && /^[\w-]{1,64}$/.test(taskId) && taskId !== TASK,
    '请使用完整的研发 Task ID，不能使用总 Task');
  if (fromRequestId !== undefined) check(parent && present(fromRequestId), '按原工单复用需要本群原计划');
  // A frontend-only supplement may point to a parent that only changed the backend.
  // Follow its explicit ancestry, never an unrelated plan with a similar title.
  const visited = new Set();
  for (let p = parent; p; ) {
    check(!visited.has(p.biz_id), '原计划关联异常');
    visited.add(p.biz_id);
    const matches = p.items.filter(t => t.agentId === selected.agentId && (!fromRequestId || t.requestId === fromRequestId));
    if (matches.length) {
      check(matches.length === 1, '同一 Agent 有多项原派单，请用 fromRequestId 明确选择');
      const previous = matches[0];
      check((previous.agentOwnerMemberId ?? previous.ownerMemberId) === selected.agentOwnerMemberId,
        '原派单的 Agent 配置负责人已变化，请确认工作区');
      const prior = checkedResult(previous, receipt(false, previous.requestId));
      check(prior.status === 'succeeded', '原派单状态为 ' + prior.status + '，请先核对原工单，不自动另建 Task');
      const knownTask = prior.taskId ?? previous.taskId;
      check(!taskId || !knownTask || knownTask === taskId, '指定 Task 与原派单不一致');
      check(!pinned(selected) || !prior.devboxId || selected.devboxId === prior.devboxId, '指定机器与原派单不一致');
      return { ...base, reuse: true, round: (previous.round ?? 1) + 1, fromRequestId: previous.requestId,
        taskId: knownTask ?? taskId, fromChatId: prior.chatId, priorDevboxId: prior.devboxId ?? previous.devboxId ?? previous.priorDevboxId };
    }
    if (!p.parent_biz_id) break;
    const ancestor = journal(group, p.parent_biz_id);
    p = ancestor.read('plan');
    check(p?.group_id === group && p.root.requestId === parent.root.requestId && ancestor.read('outcome')?.verdict === 'approve'
      && ancestor.read('requirement')?.id === parent.requirement.id, '原计划关联不完整');
  }
  check(!fromRequestId, '指定原派单不属于当前计划链的同一 Agent');
  if (taskId) return { ...base, reuse: true, taskId };
  check(!parent || selected.workspaceMode === 'bound', '找不到该 Agent 的原 Task，请指定 taskId 或确认需要独立工作区后填写 newTaskReason');
  return base;
}

function requirementFields(value) {
  return { requirement_id: value?.id, requirement_name: value?.name, requirement_url: value?.url,
    meego_url: value?.meegoUrl, meego_source: value?.meegoSource, requirementRequestId: value?.requestId, existing: value?.existing };
}

function prepare(input, requirementOnly) {
  const { group_id, request_message_id, initiator_open_id, title, background, items, parent_biz_id } = input;
  check(id(request_message_id) && request_message_id.startsWith('om_') && id(initiator_open_id)
    && initiator_open_id.startsWith('ou_'), '需要原群消息及同应用发起人 open_id');
  const biz_id = businessId(group_id, request_message_id);
  const store = journal(group_id, biz_id, true);
  const frozen = store.read('plan');
  if (frozen) {
    check(frozen.initiator_open_id === initiator_open_id, '原需求发起人不匹配');
    return { group_id, biz_id, message_id: store.read('message'), duplicate: true, ...requirementFields(frozen.requirement) };
  }
  requireAgentDispatch();
  let parent, inherited, parentChatId;
  if (parent_biz_id) {
    const prior = journal(group_id, parent_biz_id);
    parent = prior.read('plan');
    parentChatId = prior.read('root')?.chatId;
    const previous = prior.read('requirement');
    check(parent && prior.read('outcome')?.verdict === 'approve' && parentChatId && previous?.id,
      '没有可复用的本群需求与总 Chat，请单独发起新计划');
    inherited = { id: previous.id, meegoUrl: previous.meegoUrl ?? parent.requirement?.meegoUrl };
  }
  if (requirementOnly) {
    const requirement = resolveRequirement(requirementCli, TEAM, store, input, inherited);
    return { group_id, biz_id, ...requirementFields(requirement), groupMessage: requirementMessage(requirement) };
  }
  check(present(title) && [...title].length <= 255 && present(background) && Array.isArray(items) && items.length, '请补齐标题、需求背景和任务项');
  const catalog = discover(items);
  check(catalog.rootReady, '当前来源机未发现已就绪的指定总 Task');
  check(!parent || parent.sourceDevboxId === catalog.sourceDevboxId, '原计划的来源 DevBox 不匹配');
  const selected = items.map(item => ({ ...chooseWorkspace(item, select(catalog, item), parent, group_id), requestId: randomUUID() }));
  if (selected.some(item => item.reuse)) requireAgentDispatch(true);
  const requirement = resolveRequirement(requirementCli, TEAM, store, input, inherited);
  if (!parent && selected.some(item => item.workspaceMode === 'new' && !item.reuse && !item.newTaskReason)) {
    const prior = history(group_id, requirement.id).filter(p => p.verdict === 'approve' && p.rootChatId);
    for (const item of selected) {
      if (item.workspaceMode !== 'new' || item.reuse || item.newTaskReason) continue;
      const match = prior.find(p => p.items.some(t => t.agentId === item.agentId));
      check(!match, '本群同需求已有该 Agent 的派单，请查 history 并传 parent_biz_id，明确新建时填写 newTaskReason');
    }
  }
  const root = parent ? { ...parent.root, chatId: parentChatId } : { requestId: randomUUID() };
  const plan = { group_id, biz_id, request_message_id, initiator_open_id, title, background, parent_biz_id,
    sourceDevboxId: catalog.sourceDevboxId, root, requirement,
    items: selected.map(item => ({ ...item, ...preview(item, requirement.id, root.chatId) })) };
  const draft = approvalCard(plan, TEAM);
  check(cardBytes(draft) < 29000, '审批卡过长，请精简后重新准备');
  check(store.once('plan', plan), '该需求已生成审批计划，请查询原记录');
  return { group_id, biz_id, ...requirementFields(requirement), card: draft };
}

function receipt(root, requestId) {
  const args = ['--request-id', requestId];
  return root ? weacon(['chat', 'receipt', ...args]) : orchestrator('receipt', args);
}

function confirmedRoot(plan, value) {
  return value.ok && value.status === 'accepted' && value.requestId === plan.root.requestId &&
    value.taskId === TASK && value.devboxId === SOURCE && plan.sourceDevboxId === SOURCE && id(value.chatId) &&
    (!plan.root.chatId || value.chatId === plan.root.chatId);
}

function checkedResult(item, response) {
  if (response?.requestId === item.requestId && response.agentConfigId === item.agentId
    && knownStatus(response.status) && response.status !== 'not_submitted') return response;
  return { status: 'unknown', error: response?.error || '回执与派单不匹配或状态未知' };
}

function dispatch(plan, store) {
  const remaining = plan.items.filter(item => !store.read(item.requestId));
  requireAgentDispatch(remaining.some(item => item.reuse));
  const catalog = discover(remaining);
  check(catalog.rootReady && catalog.sourceDevboxId === plan.sourceDevboxId, '总 Task 不可用或来源已变化');
  for (const item of remaining) {
    const current = select(catalog, item);
    check(item.approvalVersion, '旧卡未锁定执行机器和机主，请重新发起群审批');
    check(current.agentName === item.agentName && current.agentOwnerMemberId === item.agentOwnerMemberId
      && current.agentOwnerName === item.agentOwnerName && current.workspaceMode === item.workspaceMode
      && current.agentHash === item.agentHash, 'Agent、配置负责人或工作区模式已变化，请重新规划');
    if (pinned(item)) check(current.descriptionHash === item.descriptionHash, '设备说明已变化，请重新规划');
    if (item.reuse) {
      check(item.taskId || item.fromRequestId, '缺少原工作区，停止派单');
      if (item.fromRequestId) {
        const old = checkedResult({ ...item, requestId: item.fromRequestId }, receipt(false, item.fromRequestId));
        check(old.status === 'succeeded' && (!item.taskId || !old.taskId || old.taskId === item.taskId), '原派单回执已变化，请重新确认工作区');
      }
    }
  }
  const requirementId = verifyRequirement(weacon, TEAM, store, plan);
  const { root } = plan;
  for (const item of remaining) {
    const current = preview(item, requirementId, root.chatId);
    check(current.approvalVersion === item.approvalVersion && current.ownerMemberId === item.ownerMemberId
      && current.ownerName === item.ownerName, '目标 DevBox 或审批人已变化，请重新发起群审批');
  }
  let parent;
  if (!root.chatId && !store.read('creating')) requireWriteAccess(weacon);
  if (!root.chatId && store.once('creating', root.requestId)) {
    parent = weacon(['chat', 'create', '--devbox', SOURCE, '--task', TASK,
      '--provider', 'codex', '--title', plan.title, '--request-id', root.requestId]);
  }
  if (!parent || !confirmedRoot(plan, parent)) parent = receipt(true, root.requestId);
  check(confirmedRoot(plan, parent), '总 Chat 创建回执未确认，未提交新派单');
  store.once('root', parent);
  for (const item of remaining) {
    requireWriteAccess(weacon);
    if (!store.once(item.requestId, 'attempted')) continue;
    const result = orchestrator('dispatch-agent', [...workspaceArgs(item, requirementId, parent.chatId),
      '--approval-version', item.approvalVersion,
      '--request-id', item.requestId, '--stdin'], item.text);
    store.once(item.requestId + '.result', checkedResult(item, result));
  }
}

function report(plan, store, refresh) {
  const outcome = store.read('outcome');
  let root = store.read('root');
  if (refresh && !root && store.read('creating')) {
    const latest = receipt(true, plan.root.requestId);
    if (confirmedRoot(plan, latest)) {
      root = latest;
      store.once('root', root);
    }
  }
  const items = plan.items.map(item => {
    const { label, summary, agentId, agentName, ownerName, workspaceMode, devboxId, requestId } = item;
    const attempted = store.read(requestId);
    let result = attempted && store.read(requestId + '.result');
    if (attempted && (refresh || !result || result.status === 'unknown')) result = checkedResult(item, receipt(false, requestId));
    if (['running', 'succeeded'].includes(result?.status)) {
      store.once(requestId + '.started', { observedAt: new Date().toISOString(), taskId: result.taskId,
        chatId: result.chatId, devboxId: result.devboxId });
    }
    // Keep the original timestamp, but show only identifiers still visible in this receipt.
    const started = store.read(requestId + '.started');
    if (started) {
      for (const key of ['taskId', 'chatId', 'devboxId']) {
        if (started[key] !== result?.[key]) delete started[key];
      }
    }
    return { label, summary, agentId, agentName, ownerName, agentOwnerName: item.agentOwnerName, devboxName: item.devboxName, workspaceMode: item.reuse ? 'reuse' : workspaceMode,
      round: item.round ?? 1, fromRequestId: item.fromRequestId, fromChatId: item.fromChatId, requestedTaskId: item.taskId,
      devboxId: result?.devboxId ?? devboxId ?? item.priorDevboxId, requestId,
      status: result?.status || 'not_submitted', started, error: result?.error,
      taskId: result?.taskId, chatId: result?.chatId, chatUrl: result?.chatUrl, chatLinkError: result?.chatLinkError };
  });
  const messageId = store.read('message');
  return { group_id: plan.group_id, biz_id: plan.biz_id, message_id: messageId, title: plan.title,
    request_message_id: plan.request_message_id, initiator_open_id: plan.initiator_open_id, parent_biz_id: plan.parent_biz_id,
    ...requirementFields({ ...plan.requirement, ...store.read('requirement') }),
    outcome, rootRequestId: plan.root.requestId, rootChatId: root?.chatId, rootChatUrl: root?.chatUrl, items,
    ...(messageId && { groupMessage: groupMessage(plan, outcome, items, root?.chatUrl, refresh) }),
    ...(outcome ? { card: approvalCard(plan, TEAM, outcome, items, root?.chatUrl) } : { draft: approvalCard(plan, TEAM) }) };
}

function run(command, input) {
  if (command === 'discover') return discover();
  if (command === 'history') return { plans: history(input.group_id, input.requirement_id) };
  if (command === 'prepare' || command === 'requirement') return prepare(input, command === 'requirement');
  const { group_id, message_id, operator_open_id, value } = input;
  const biz = command === 'callback' ? value?.biz_id : input.biz_id ??
    (command === 'status' && id(input.request_message_id) ? businessId(group_id, input.request_message_id) : undefined);
  const store = journal(group_id, biz);
  const plan = store.read('plan');
  if (!plan && command === 'status' && store.read('requirement-intent')) {
    return { group_id, biz_id: biz, ...requirementFields(store.read('requirement')),
      requirementRequestId: store.read('requirement-create')?.requestId, status: store.read('requirement') ? 'requirement_ready' : 'unconfirmed' };
  }
  check(plan?.group_id === group_id && plan.biz_id === biz, '本群无对应计划');
  if (command === 'sent') {
    check(id(message_id) && message_id.startsWith('om_'), '需要已发送卡片的 message_id');
    check(store.once('message', message_id) || store.read('message') === message_id, '该计划已关联其他卡片');
    return { group_id, biz_id: biz, message_id };
  }
  if (command === 'status') return report(plan, store, true);
  if (command === 'callback') {
    check(operator_open_id === plan.initiator_open_id, '仅需求发起人可以审批');
    check(message_id && message_id === store.read('message') && value.kind === 'approval_card'
      && Object.keys(value).sort().join(',') === 'biz_id,kind,verdict' && ['approve', 'reject'].includes(value.verdict), '无效审批回调');
    const outcome = { operator_open_id, verdict: value.verdict, time: new Date().toISOString(),
      label: value.verdict === 'approve' ? '发起人已同意' : '发起人已拒绝' };
    if (!store.once('outcome', outcome)) return { duplicate: true, outcome: store.read('outcome') };
    if (value.verdict === 'reject') return report(plan, store, false);
  } else {
    check(command === 'recover' && store.read('outcome')?.verdict === 'approve', '只能恢复已获发起人同意的计划');
  }
  try { dispatch(plan, store); }
  catch (e) { return { ...report(plan, store, false), error: e.message }; }
  return report(plan, store, command === 'recover');
}

try {
  journalRoot = requireExecutionHome();
  const command = process.argv[2];
  const output = run(command, command === 'discover' ? {} : JSON.parse(readFileSync(0, 'utf8')));
  console.log(JSON.stringify(output));
  if (output.error) process.exitCode = 1;
} catch (e) {
  console.log(JSON.stringify({ error: e.message, code: e.code, missingFields: e.missingFields,
    ...(e.code === 'REQUIREMENT_FIELDS_REQUIRED' && { groupMessage: missingFieldsMessage(e.missingFields) }) }));
  process.exitCode = 1;
}
