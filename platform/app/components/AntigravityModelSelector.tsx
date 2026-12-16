'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Cascader } from 'antd';
import { withBase } from '../lib/basePath';
import { ChatComposerSelectorButton } from './ChatComposerSelectorButton';

interface Model { id?: string; displayName?: string; supportedReasoningEfforts?: Array<{ reasoningEffort?: string }> }
export function AntigravityModelSelector(props: {
  chatId: string; cwdPath?: string; models: Model[]; settings: { model?: string; effort?: string }; defaultModel?: string; defaultEffort?: string;
  loading?: boolean; disabled: boolean; running: boolean; request: { sequence: number };
  onSaved(selection: { model: string; effort: string }): void; onSavingChange(saving: boolean): void;
}) {
  const { message } = App.useApp();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(true);
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; request.current?.abort(); }; }, []);
  useEffect(() => { if (props.request.sequence) setOpen(true); }, [props.request.sequence]);
  const options = useMemo(() => props.models.filter(model => model.id).map(model => {
    const children = (model.supportedReasoningEfforts ?? []).filter(effort => typeof effort.reasoningEffort === 'string')
      .map(effort => ({ value: effort.reasoningEffort!, label: effort.reasoningEffort || '原生默认' }));
    return { value: model.id!, label: model.displayName || model.id!, ...(children.length ? { children } : {}) };
  }), [props.models]);
  const selected = props.settings.model || props.defaultModel || '';
  const selectedOption = options.find(option => option.value === selected);
  const efforts = selectedOption?.children;
  const effort = efforts && (efforts.find(option => option.value === props.settings.effort)?.value ?? props.defaultEffort ?? '');
  // A new value path resets the Cascader's active path and scrolls it into view.
  const value = useMemo(() => effort === undefined ? [selected] : [selected, effort], [selected, effort]);
  const label = (selectedOption?.label || selected || (props.loading ? '加载模型中…' : '默认模型')) + (effort ? ` · ${effort}` : '');
  const disabled = props.disabled || props.running || saving || !options.length;
  return <Cascader options={options} value={value} allowClear={false} placement="topRight"
    disabled={disabled} open={open && !disabled} onOpenChange={setOpen}
    onChange={async values => {
      if (!values.length || busy.current || disabled) return;
      busy.current = true; setSaving(true); props.onSavingChange(true);
      const controller = new AbortController(); request.current = controller;
      try {
        const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(props.chatId)}/command`), {
          method: 'POST', signal: controller.signal, headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ command: 'model', cwdPath: props.cwdPath, args: { model: values[0], effort: values[1] ?? '' } }),
        });
        const result = await response.json();
        if (!response.ok || !result.ok) throw new Error(result.error || 'Antigravity 模型保存失败');
        if (mounted.current) { props.onSaved({ model: result.settings.model, effort: result.settings.effort }); setOpen(false); }
      } catch (error) { if (mounted.current) void message.error(error instanceof Error ? error.message : 'Antigravity 模型保存失败'); }
      finally { busy.current = false; if (mounted.current) { setSaving(false); props.onSavingChange(false); } }
    }}>
    <ChatComposerSelectorButton label={label} expanded={open && !disabled} saving={saving} disabled={disabled}
      aria-label="Antigravity 模型与推理强度" title={props.loading ? '正在读取 Antigravity 模型列表' : !options.length ? '暂未获取到 Antigravity 模型列表' : '选择模型与推理强度'} />
  </Cascader>;
}
