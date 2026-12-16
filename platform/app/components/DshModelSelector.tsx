'use client';
import { useEffect, useRef, useState } from 'react';
import { App, Cascader } from 'antd';
import { withBase } from '../lib/basePath';

interface Model { id?: string; displayName?: string; supportedReasoningEfforts?: Array<{ reasoningEffort?: string }> }
export function DshModelSelector(props: {
  chatId: string; models: Model[]; settings: { model?: string; effort?: string }; defaultModel?: string;
  disabled: boolean; running: boolean; onSaved(selection: { model: string; effort: string }): void; onSavingChange(saving: boolean): void;
  request?: { sequence: number };
}) {
  const { message } = App.useApp();
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(false);
  const alive = useRef(true);
  const pending = useRef<AbortController | undefined>(undefined);
  useEffect(() => { alive.current = true; return () => { alive.current = false; pending.current?.abort(); }; }, []);
  useEffect(() => { if (props.request?.sequence) setOpen(true); }, [props.request?.sequence]);
  const options = props.models.filter(model => model.id).map(model => ({ value: model.id!, label: model.displayName || model.id!,
    children: [{ value: '', label: '默认强度' }, ...(model.supportedReasoningEfforts ?? []).filter(e => e.reasoningEffort).map(e => ({ value: e.reasoningEffort!, label: e.reasoningEffort! }))] }));
  return <Cascader options={options} value={[props.settings.model || props.defaultModel || '', props.settings.effort || '']}
    aria-label="DeepSeek Harness 模型与推理强度" style={{ maxWidth: '100%' }}
    open={open && !props.disabled && !props.running && !saving} onOpenChange={setOpen}
    placement="topRight" allowClear={false} disabled={props.disabled || props.running || saving || !options.length} placeholder="选择 dsh 模型"
    onChange={async (values) => {
      if (values.length !== 2 || saving) return;
      setSaving(true); props.onSavingChange(true);
      const controller = new AbortController(); pending.current = controller;
      try {
        const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(props.chatId)}/command`), {
          method: 'POST', signal: controller.signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command: 'model', args: { model: values[0], effort: values[1] } }),
        });
        const result = await response.json();
        if (!response.ok || !result.ok) throw new Error(result.error || 'dsh 模型保存失败');
        if (alive.current) { props.onSaved({ model: result.settings.model, effort: result.settings.effort }); setOpen(false); }
      } catch (error) { if (alive.current) void message.error(error instanceof Error ? error.message : 'dsh 模型保存失败'); }
      finally { if (alive.current) { setSaving(false); props.onSavingChange(false); } }
    }} />;
}
