'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Cascader, Tooltip } from 'antd';
import type { GetRef } from 'antd';
import { DownOutlined, LoadingOutlined } from '@ant-design/icons';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, radius, space, typography } from '@/theme/tokens';
import { withBase } from './lib/basePath';
import { BusinessTag } from './components/BusinessTag';
import { traexDisplaySelection, traexModelKey, traexModelOptions, type TraeXComposerModel } from './tasks-traex-model-options';

interface Props {
  chatId: string;
  cwdPath: string;
  models: TraeXComposerModel[];
  settings: Record<string, string>;
  defaultModel?: string;
  defaultModelProviderId?: string;
  defaultEffort?: string;
  disabled: boolean;
  running: boolean;
  request: { sequence: number; model?: string; modelProviderId?: string };
  onSavingChange: (saving: boolean) => void;
  onSaved: (selection: { model: string; effort: string; modelProviderId?: string }) => void;
}

// Intentionally provider-owned: UI, options and saving evolve independently.
export function TraeXModelEffortSelector(props: Props) {
  const { message } = App.useApp();
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mounted = useRef(true);
  const [requestedModel, setRequestedModel] = useState<Props['request']>();
  const selectorRef = useRef<GetRef<typeof Cascader>>(null);
  const options = useMemo(() => traexModelOptions(props.models), [props.models]);
  const { model, modelProviderId, effort, label } = traexDisplaySelection(props.models, props.settings, {
    model: props.defaultModel, modelProviderId: props.defaultModelProviderId, effort: props.defaultEffort,
  });
  const selected = options.find((option) => option.value === traexModelKey(model, modelProviderId));
  const disabled = props.disabled || saving || options.length === 0;
  const expanded = open && !disabled;
  const highlighted = !disabled && (hovered || focused || expanded);
  const value = useMemo(() => {
    if (open && requestedModel?.model) {
      const matches = options.filter((option) => option.model === requestedModel.model
        && (!requestedModel.modelProviderId || option.modelProviderId === requestedModel.modelProviderId));
      if (matches.length === 1) return [matches[0].value];
    }
    if (!selected) return [];
    return effort !== undefined && selected.children.some((child) => child.value === effort)
      ? [selected.value, effort] : [selected.value];
  }, [open, requestedModel, options, selected, effort]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!props.request.sequence) return;
    setRequestedModel(props.request);
    setOpen(true);
    const frame = window.requestAnimationFrame(() => selectorRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [props.request]);

  async function save(path: (string | number)[]) {
    if (path.length !== 2 || savingRef.current || props.disabled) return;
    const option = options.find((entry) => entry.value === path[0]);
    if (!option) return;
    const selection = { model: option.model, modelProviderId: option.modelProviderId, effort: String(path[1]) };
    savingRef.current = true;
    setSaving(true);
    props.onSavingChange(true);
    try {
      const response = await fetch(withBase('/api/tasks/chat/' + encodeURIComponent(props.chatId) + '/command'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'model', args: selection, cwdPath: props.cwdPath }),
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.error || 'TraeX 模型切换失败');
      if (!mounted.current) return;
      props.onSaved({ model: result.settings.model, modelProviderId: result.settings.modelProviderId, effort: result.settings.effort });
      setOpen(false);
      setRequestedModel(undefined);
      message.success('TraeX 已选择 ' + option.label + ' · ' + (selection.effort || '默认') + '，下轮生效');
    } catch (error) {
      if (mounted.current) message.error(error instanceof Error ? error.message : 'TraeX 模型切换失败');
    } finally {
      savingRef.current = false;
      if (mounted.current) {
        setSaving(false);
        props.onSavingChange(false);
      }
    }
  }

  return (
    <Tooltip title={saving ? '正在保存模型和推理强度' : disabled ? '模型选项暂不可用' : '点击编辑模型和推理强度'}>
      <Cascader
        ref={selectorRef}
        options={options}
        value={value}
        open={expanded}
        onOpenChange={(next) => { if (!savingRef.current) { setOpen(next); if (!next) setRequestedModel(undefined); } }}
        onChange={(path) => void save(path)}
        disabled={disabled}
        allowClear={false}
        changeOnSelect={false}
        expandTrigger="click"
        placement="topRight"
        notFoundContent="暂无可用模型"
      >
        <button
          type="button"
          aria-label="TraeX 模型与推理强度"
          aria-haspopup="menu"
          aria-expanded={expanded}
          disabled={disabled}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          style={{ display: 'inline-flex', alignItems: 'center', padding: 0, margin: 0, border: 0, borderRadius: radius.xs, outline: 'none', background: 'transparent', color: 'inherit', font: 'inherit', cursor: disabled ? 'not-allowed' : 'pointer' }}
        >
          <BusinessTag
            type="neutral"
            compact
            bordered
            icon={saving ? <LoadingOutlined /> : undefined}
            style={{
              border: `1px solid ${expanded || (!disabled && focused) ? s.controlFocusBorder : 'transparent'}`,
              background: expanded ? s.controlSelectedBg : highlighted ? s.bgActive : 'transparent',
              color: disabled ? s.textDisabled : s.textPrimary,
              boxShadow: !disabled && focused ? `0 0 0 2px ${s.controlFocusOutline}` : undefined,
              transition: 'background var(--bx-dur-fast), border-color var(--bx-dur-fast), box-shadow var(--bx-dur-fast)',
            }}
          >
            <span className="weacon-chat-model-label" title={label} style={{ display: 'block', maxWidth: 'min(220px, 30vw)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {label}
            </span>
            <DownOutlined aria-hidden style={{ marginLeft: space[1], flexShrink: 0, fontSize: typography.fontSize.xs, color: disabled ? s.textDisabled : s.textSecondary, transform: expanded ? 'rotate(180deg)' : undefined, transition: 'transform var(--bx-dur-base) var(--bx-ease-standard)' }} />
          </BusinessTag>
        </button>
      </Cascader>
    </Tooltip>
  );
}
