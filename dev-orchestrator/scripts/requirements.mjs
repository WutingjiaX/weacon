import { randomUUID } from 'node:crypto';

// Match the Platform's team/project/type/item identity, independent of the two Meego domains.
function meegoLink(value) {
  if (typeof value !== 'string') return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  const match = /^\/([\w-]{1,128})\/([\w-]{1,128})\/detail\/([1-9]\d*)\/?$/.exec(url.pathname);
  if (!match || !Number.isSafeInteger(Number(match[3])) || url.username || url.password ||
    !['https://meego.feishu.cn', 'https://meego.larkoffice.com'].includes(url.origin)) return null;
  const key = url.pathname.replace(/\/$/, '');
  return { key, url: url.origin + key };
}

function selectLink({ meego_urls = [], meego_url }) {
  if (!Array.isArray(meego_urls)) throw new Error('meego_urls 必须是本群工作项链接数组');
  const links = new Map();
  for (const value of meego_urls) {
    const link = meegoLink(value);
    if (!link) throw new Error('请核对本群 Meego 工作项详情链接');
    if (!links.has(link.key)) links.set(link.key, link);
  }
  if (meego_url !== undefined) {
    const primary = meegoLink(meego_url);
    if (!primary || (links.size && !links.has(primary.key))) throw new Error('主工作项必须是本群已确认的 Meego 详情链接');
    return primary;
  }
  if (links.size > 1) throw new Error('本群有多个不同的 Meego 工作项，请发起人确认本次主链接');
  return links.values().next().value;
}

const validId = value => Number.isSafeInteger(value) && value > 0;

function lookup(cli, team, link, expectedId) {
  const result = cli(['requirement', 'list', '--team-id', String(team), '--orchestrator']);
  if (!result.ok || result.teamId !== team || !Array.isArray(result.requirements) || result.nextCursor != null ||
    result.requirements.some(row => !validId(Number(row?.id)) || !Object.hasOwn(row, 'meegoUrl'))) {
    throw new Error(result.error || '团队需求清单不完整，无法查重');
  }
  const rows = result.requirements.filter(row => link
    ? meegoLink(row.meegoUrl)?.key === link.key : Number(row.id) === expectedId);
  if (!rows.length && !expectedId) return { requirement: null, fields: result.associationFields };
  const row = rows[0];
  if (rows.length !== 1 || (expectedId && Number(row.id) !== expectedId)) {
    throw new Error('Weacon 需求不存在、重复或与 Meego 工作项不匹配，请重新确认');
  }
  const source = meegoLink(row.meegoUrl);
  if (!source) throw new Error('已有需求缺少可核验的 Meego 关联，请先确认主工作项');
  return { requirement: { id: Number(row.id), name: row.name, meegoUrl: source.url, meegoSource: row.meegoSource } };
}

function creationFields(input, fields) {
  const name = input.requirement_name;
  const description = input.requirement_description;
  const values = input.association_values === undefined ? {} : input.association_values;
  if (!Array.isArray(fields) || fields.some(f => typeof f?.name !== 'string' || typeof f.required !== 'boolean')) {
    throw new Error('平台未返回团队需求字段，请先升级支持免插件录入的 Platform');
  }
  if (!values || typeof values !== 'object' || Array.isArray(values) ||
      Object.values(values).some(v => typeof v !== 'string' || [...v.trim()].length > 500)) {
    throw new Error('association_values 须为字符串键值对，每项最多 500 字');
  }
  const missing = typeof name === 'string' && name.trim() ? [] : ['requirement_name'];
  for (const field of fields) {
    if (field.required && (!Object.hasOwn(values, field.name) || !values[field.name].trim())) {
      missing.push('association_values.' + field.name);
    }
  }
  if (missing.length) throw Object.assign(new Error('请补充需求信息：' + missing.join('、')), {
    code: 'REQUIREMENT_FIELDS_REQUIRED', missingFields: missing,
  });
  if ([...name.trim()].length > 128 || (description !== undefined &&
      (typeof description !== 'string' || !description.trim() || [...description.trim()].length > 2000))) {
    throw new Error('需求名称最多 128 字，描述如有填写须为 1–2000 字');
  }
  return { name: name.trim(), description: description?.trim(), associationValues: values };
}

// Only a definitive validation rejection allows a correction. Preserve each submitted
// snapshot so that a subsequent timeout always replays the same fields and UUID.
function createAttempt(store, input, intent, fields) {
  let key = 'requirement-create';
  let previous;
  while (store.read(key + '-missing')) {
    previous = store.read(key);
    key += '-next';
  }
  if (!store.read(key)) {
    const values = creationFields(previous ? {
      requirement_name: previous.name,
      requirement_description: previous.description,
      association_values: { ...previous.associationValues, ...input.association_values },
    } : input, fields);
    store.once(key, { requestId: previous?.requestId ?? randomUUID(), meegoUrl: intent.meegoUrl, ...values });
  }
  return { ...store.read(key), key };
}

export function resolveRequirement(cli, team, store, input, inherited) {
  if (input.create_requirement !== undefined) throw new Error('请按本群 Meego 工作项创建或复用需求');
  const selected = selectLink(input);
  const saved = store.read('requirement');
  const previous = store.read('requirement-intent');
  const ids = [input.requirement_id, inherited?.id, saved?.id, previous?.expectedId].filter(v => v !== undefined);
  if (!ids.every(validId) || new Set(ids).size > 1) throw new Error('请核对 Weacon 需求 ID，补充计划必须沿用原需求');
  const expectedId = ids[0];
  const links = [selected, meegoLink(inherited?.meegoUrl), meegoLink(saved?.meegoUrl), meegoLink(previous?.meegoUrl)].filter(Boolean);
  if (new Set(links.map(link => link.key)).size > 1) throw new Error('本次工作项与原需求不同，请单独发起计划');
  const link = links[0];
  if (!link && !expectedId) throw new Error('请提供本群关联的 Meego 工作项详情链接');
  // A lookup by Meego URL can precede finding the parent in this group's history.
  // Permit that one refinement only while no approval plan has been frozen.
  const addingParent = previous && !previous.parentBizId && input.parent_biz_id && inherited?.id
    && saved?.id === inherited.id && !store.read('plan');
  if (previous && (previous.initiator !== input.initiator_open_id ||
    (previous.parentBizId !== input.parent_biz_id && !addingParent))) {
    throw new Error('原需求发起人或补充计划不匹配');
  }
  const intent = previous ?? { initiator: input.initiator_open_id, parentBizId: input.parent_biz_id,
    meegoUrl: link?.url, expectedId };
  // Another process may have claimed this message with a different source.
  if (!previous && !store.once('requirement-intent', intent)) throw new Error('原消息正在处理，请查询原记录');
  const found = lookup(cli, team, link, expectedId);
  let requirement = found.requirement;
  let existing = true;
  if (!requirement) {
    const { requestId, meegoUrl, name, description, associationValues, key } =
      createAttempt(store, input, intent, found.fields);
    if (!name || !meegoUrl || meegoLink(meegoUrl)?.key !== link.key) {
      throw new Error('历史请求未保存手填字段，先核实原需求，不能重放旧版导入');
    }
    const result = cli(['requirement', 'create', '--team-id', String(team), '--orchestrator',
      '--meego-url', meegoUrl, '--name', name, ...(description ? ['--description', description] : []),
      '--associations-json', JSON.stringify(associationValues), '--request-id', requestId]);
    if (!result.ok || result.teamId !== team || result.requestId !== requestId || !validId(result.requirementId)) {
      if (result.ok === false && result.requestId === requestId && result.code === 'REQUIREMENT_FIELDS_REQUIRED'
        && Array.isArray(result.missingFields) && result.status !== 'unknown') {
        store.once(key + '-missing', true);
        const missingFields = result.missingFields.map(field => field === 'name'
          ? 'requirement_name' : field.replace(/^associationValues\./, 'association_values.'));
        throw Object.assign(new Error(result.error || '请补充需求信息'), { code: result.code, missingFields });
      }
      throw new Error(result.error || '需求创建回执未确认，请用原消息和原链接重试');
    }
    const row = result.requirement;
    if (row && (Number(row.id) !== result.requirementId || meegoLink(row.meegoUrl)?.key !== link.key)) {
      throw new Error('需求回执与 Meego 工作项不匹配');
    }
    requirement = lookup(cli, team, link, result.requirementId).requirement;
    existing = result.existing === true || result.replayed === true;
    if (result.requirementUrl) requirement.url = result.requirementUrl;
  }
  store.once('requirement', { ...requirement, existing, requestId: store.read('requirement-create')?.requestId });
  const confirmed = store.read('requirement');
  if (confirmed.id !== requirement.id || meegoLink(confirmed.meegoUrl)?.key !== meegoLink(requirement.meegoUrl).key) {
    throw new Error('已保存的需求与当前关联不一致');
  }
  return confirmed;
}

export function verifyRequirement(cli, team, store, plan) {
  const saved = store.read('requirement');
  const link = meegoLink(plan.requirement?.meegoUrl);
  if (!link || !validId(plan.requirement.id) || saved?.id !== plan.requirement.id || meegoLink(saved.meegoUrl)?.key !== link.key) {
    throw new Error('审批计划未锁定可核验的 Meego 需求，请重新发起审批');
  }
  return lookup(cli, team, link, saved.id).requirement.id;
}
