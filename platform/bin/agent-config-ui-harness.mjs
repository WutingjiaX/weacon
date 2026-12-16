import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const appRoot = new URL('../app/', import.meta.url);
export const settle = () => new Promise((resolve) => setImmediate(resolve));
export function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
export function nodes(tree) {
  if (!tree || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return [tree, ...nodes(tree.props?.children)];
}
export function textOf(tree) {
  if (tree == null || typeof tree === 'boolean') return '';
  if (Array.isArray(tree)) return tree.map(textOf).join('');
  return typeof tree === 'object' ? textOf(tree.props?.children) : String(tree);
}
export function harness({ teamId = 12, role = 'admin', scopeReady = true, isMobile = false, parseZip = async () => ({ agentsMd: '# Zip', skills: [] }) } = {}) {
  const slots = [], confirmations = [], messages = [], forms = [];
  let cursor = 0, pending = [], changed = false, component, props, tree;
  const equal = (left, right) => left && right && left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
  const react = {
    useState(initial) {
      const index = cursor++;
      slots[index] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slots[index].value, (value) => {
        const next = typeof value === 'function' ? value(slots[index].value) : value;
        if (!Object.is(next, slots[index].value)) { changed = true; slots[index].value = next; }
      }];
    },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect, deps) {
      const index = cursor++;
      if (!slots[index] || !equal(slots[index].deps, deps)) pending.push({ index, effect, deps });
    },
    useMemo(compute, deps) {
      const index = cursor++;
      if (!slots[index] || !equal(slots[index].deps, deps)) slots[index] = { value: compute(), deps };
      return slots[index].value;
    },
    useCallback(callback, deps) { return react.useMemo(() => callback, deps); },
  };
  const app = { message: { error: (value) => messages.push(value), success: (value) => messages.push(value) }, modal: { confirm: (options) => {
    const dialog = { ...options, destroyed: false, destroy() { this.destroyed = true; } };
    confirmations.push(dialog);
    return dialog;
  } } };
  const form = { values: {}, validateFields: async () => form.values, resetFields: () => { form.values = {}; }, setFieldsValue: (values) => { form.values = { ...form.values, ...values }; }, getFieldValue: (name) => form.values[name] };
  const Form = Object.assign(() => null, { useForm: () => { forms.push(form); return [form]; }, Item: 'field' });
  const antd = new Proxy({ App: { useApp: () => app }, Form, Typography: { Text: 'text' } }, { get: (target, key) => target[key] ?? key });
  let teamContext;
  function setTeamContext({ teamId, role = 'admin', scopeReady = true, loading = !scopeReady, restoringTeamId = teamId }) {
    const team = teamId == null ? null : { id: teamId, my_role: role, name: `Team ${teamId}` };
    teamContext = {
      selectedTeam: team,
      teams: team ? [team] : [],
      scope: restoringTeamId == null ? { kind: 'personal' } : { kind: 'team', teamId: restoringTeamId },
      scopeReady,
      loading,
    };
  }
  setTeamContext({ teamId, role, scopeReady });
  const mocked = {
    react,
    antd,
    '@ant-design/icons': new Proxy({}, { get: (_target, key) => key }),
    '@uiw/react-codemirror': { __esModule: true, default: 'editor' },
    '@codemirror/lang-markdown': { markdown: () => ({}) },
    'next/navigation': { useRouter: () => ({ push: () => {} }) },
    'next/dynamic': () => 'conversation-history',
    './(shell)/ShellContext': { useShellHeader: () => {} },
    './(shell)/TeamSpaceContext': { useTeamSpace: () => teamContext },
    '../../(shell)/TeamSpaceContext': { useTeamSpace: () => teamContext },
    './components/DeleteAgentConfigButton': { DeleteAgentConfigButton: 'delete-agent' },
    './components/AgentConfigName': { AgentConfigName: 'agent-name' },
    './components/AgentProviderIcon': { AgentProviderIcon: 'provider-icon' },
    './agent-configs-view.module.css': {},
    './components/agent-configs/AgentConversations': { AgentConversations: 'agent-conversations' },
    './components/agent-configs/useAgentConfigTransfers': { useAgentConfigTransfers: () => ({ importButton: null, selectedItems: [], modals: null, busy: false }) },
    './AgentSnapshotImport': { AgentSnapshotImport: 'snapshot-import' },
    './lib/basePath': { withBase: (value) => `/weacon${value}` },
    '../../lib/basePath': { withBase: (value) => `/weacon${value}` },
    './lib/useIsMobile': { useIsMobile: () => isMobile },
    '../../lib/useIsMobile': { useIsMobile: () => isMobile },
    '../../lib/NotificationContext': { useChatReadVisibility: () => true },
    '../ConversationListPanel': { ConversationListPanel: 'conversation-list' },
    './lib/agentZip.mjs': { parseAgentZip: parseZip },
    '../../lib/agentZip.mjs': { parseAgentZip: parseZip },
    './nav': { BEFORE_SHELL_NAVIGATION_EVENT: 'nav', BEFORE_TEAM_SCOPE_CHANGE_EVENT: 'scope' },
    '@/theme/ThemeProvider': { useTheme: () => ({ mode: 'light' }) },
    '@/theme/tokens': { getSemantic: () => ({}), radius: {}, space: {}, typography: { fontSize: {} } },
  };
  const loaded = new Map();
  function load(relativePath) {
    const filename = path.resolve(appRoot.pathname, relativePath);
    if (loaded.has(filename)) return loaded.get(filename);
    const source = fs.readFileSync(filename, 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } });
    const module = { exports: {} };
    new Function('require', 'module', 'exports', outputText)((id) => {
      if (Object.hasOwn(mocked, id)) return mocked[id];
      if (id.startsWith('.')) {
        const target = path.resolve(path.dirname(filename), id);
        const ext = ['.ts', '.tsx'].find((value) => fs.existsSync(target + value));
        if (ext) return load(path.relative(appRoot.pathname, target + ext));
      }
      return require(id);
    }, module, module.exports);
    loaded.set(filename, module.exports);
    return module.exports;
  }
  function render() {
    let cycles = 0;
    do {
      changed = false; cursor = 0; pending = [];
      tree = component(props);
      for (const { index, effect, deps } of pending) {
        slots[index]?.cleanup?.();
        slots[index] = { deps, cleanup: effect() };
      }
    } while (changed && ++cycles < 8);
    return tree;
  }
  return {
    load, render, confirmations, messages, form, setTeamContext,
    mountEditor(scope = 'team') {
      const wrapper = load('agent-configs-view.tsx').default({ scope });
      component = wrapper.type; props = wrapper.props;
      return render();
    },
    mountTransfers() {
      const hook = load('components/agent-configs/useAgentConfigTransfers.tsx').useAgentConfigTransfers;
      const imported = [];
      component = () => hook({ scope: 'personal', apiBase: '/api/user/agent-configs', canWrite: true, selectedAgent: null, dirty: false, saving: false, onImported: (agent) => imported.push(agent) });
      props = {};
      render();
      return { get: () => render(), imported };
    },
    mountConversations(detailApi) {
      const wrapper = load('components/agent-configs/AgentConversations.tsx').AgentConversations({ detailApi });
      component = wrapper.type;
      props = wrapper.props;
      return render();
    },
    mountDispatchFields(initialValue = {}, agentOnlyDevboxes) {
      const { AgentDispatchFields } = load('components/agent-configs/AgentDispatchFields.tsx');
      let value = initialValue;
      component = () => AgentDispatchFields({ teamId, value, agentOnlyDevboxes, onChange: (next) => { value = next; } });
      props = {};
      render();
      return { get: () => render(), getValue: () => value };
    },
    unmount() { for (const slot of slots) slot?.cleanup?.(); },
  };
}
