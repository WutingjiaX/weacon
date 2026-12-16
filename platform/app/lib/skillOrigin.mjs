const SCOPES = {
  system: ['系统', 'Agent 内置或由系统统一管理'],
  user: ['个人', '当前开发机用户级安装的 Skill'],
  project: ['项目', '当前项目及有效上级目录提供的 Skill'],
  unknown: ['来源未知', '当前 Agent 未提供可确认的来源信息'],
};

function scopeOf(value) {
  switch (typeof value === 'string' ? value.toLowerCase() : '') {
    case 'system': case 'builtin': case 'built-in': case 'admin': return 'system';
    case 'user': case 'global': return 'user';
    case 'repo': case 'project': return 'project';
    default: return 'unknown';
  }
}

// Old Agents can still supply a reliable native scope/location. Never infer from a skill name.
export function skillOriginPresentation(skill) {
  const origin = skill.origin && typeof skill.origin === 'object' ? skill.origin : {};
  const scope = origin.official === true ? 'system' : scopeOf(origin.scope ?? skill.scope ?? skill.location ?? skill.source);
  const [label, description] = SCOPES[scope];
  const tags = [label];
  const details = [description];
  if (origin.official === true) { tags.push('官方'); details.push('Weacon 官方托管'); }
  if (origin.plugin === true || origin.pluginName || skill.source === 'plugin') {
    tags.push('插件');
    details.push(origin.pluginName ? `插件：${origin.pluginName}` : '由插件提供');
  }
  return { scope, tags, title: details.join('；') };
}
