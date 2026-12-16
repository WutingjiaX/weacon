'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Cascader, Tooltip } from 'antd';
import type { GetRef } from 'antd';
import { withBase } from './lib/basePath';
import { ChatComposerSelectorButton } from './components/ChatComposerSelectorButton';
import { codexDisplaySelection, codexModelOptions, type CodexComposerModel } from './tasks-codex-model-options';

export interface CodexModelSelectorProps {
  chatId: string;
  cwdPath: string;
  models: CodexComposerModel[];
  settings: Record<string, string>;
  currentModel?: string;
  currentEffort?: string;
  disabled: boolean;
  running: boolean;
  request: { sequence: number; model?: string };
  onSavingChange: (saving: boolean) => void;
  onSaved: (selection: { model: string; effort: string }) => void;
}

// Intentionally provider-owned: UI, options and saving evolve independently.
export function CodexModelEffortSelector(props: CodexModelSelectorProps) {
  const { message } = App.useApp();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mounted = useRef(true);
  const [requestedModel, setRequestedModel] = useState<string>();
  const selectorRef = useRef<GetRef<typeof Cascader>>(null);
  const options = useMemo(() => codexModelOptions(props.models), [props.models]);
  const { model, effort, label } = codexDisplaySelection(props.models, props.settings, {
    model: props.currentModel, effort: props.currentEffort,
  });
  const selected = options.find((option) => option.value === model);
  const disabled = props.disabled || saving || options.length === 0;
  const expanded = open && !disabled;
  const value = useMemo(() => {
    if (open && requestedModel) return [requestedModel];
    return selected && effort !== undefined && selected.children.some((child) => child.value === effort)
      ? [model, effort] : model ? [model] : [];
  }, [open, requestedModel, selected, effort, model]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!props.request.sequence) return;
    setRequestedModel(props.request.model);
    setOpen(true);
    const frame = window.requestAnimationFrame(() => selectorRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [props.request]);

  async function save(path: (string | number)[]) {
    if (path.length !== 2 || savingRef.current || props.disabled) return;
    const selection = { model: String(path[0]), effort: String(path[1]) };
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
      if (!response.ok || !result.ok) throw new Error(result.error || 'Codex 模型切换失败');
      if (!mounted.current) return;
      props.onSaved({ model: result.settings.model, effort: result.settings.effort });
      setOpen(false);
      setRequestedModel(undefined);
      message.success('Codex 已选择 ' + selection.model + ' · ' + (selection.effort || '默认') + '，下轮生效');
    } catch (error) {
      if (mounted.current) message.error(error instanceof Error ? error.message : 'Codex 模型切换失败');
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
        <ChatComposerSelectorButton
          aria-label="Codex 模型与推理强度"
          aria-haspopup="menu"
          expanded={expanded}
          disabled={disabled}
          saving={saving}
          label={label}
        />
      </Cascader>
    </Tooltip>
  );
}
