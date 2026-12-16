'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CodeOutlined,
  DeleteOutlined,
  PlusOutlined,
  SaveOutlined,
} from '@ant-design/icons';
import { StreamLanguage } from '@codemirror/language';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import CodeMirror from '@uiw/react-codemirror';
import {
  App,
  Button,
  Empty,
  Form,
  Input,
  Modal,
  Popconfirm,
  Skeleton,
  Space,
  Typography,
} from 'antd';
import type { TeamScript, TeamScriptInput } from '@/module/team-scripts';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space, typography } from '@/theme/tokens';
import { useShellHeader } from './(shell)/ShellContext';
import { useTeamSpace } from './(shell)/TeamSpaceContext';
import { teamApi } from './lib/teamApi';
import { useIsMobile } from './lib/useIsMobile';

const { Paragraph, Text } = Typography;
const DEFAULT_SCRIPT = '#!/usr/bin/env bash\n\nset -euo pipefail\n\n';

function inputFromScript(script: TeamScript): TeamScriptInput {
  return { name: script.name, description: script.description, content: script.content };
}

export default function ScriptsView() {
  useShellHeader({ title: '脚本管理', fullBleed: true }, []);
  const { message } = App.useApp();
  const { mode } = useTheme();
  const semantic = getSemantic(mode);
  const teamSpace = useTeamSpace();
  const isMobile = useIsMobile();
  const teamId = teamSpace.scope.kind === 'team' ? teamSpace.scope.teamId : null;
  const readOnly = teamSpace.selectedTeam?.my_role === 'observer';
  const [scripts, setScripts] = useState<TeamScript[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [draft, setDraft] = useState<TeamScriptInput | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form] = Form.useForm<TeamScriptInput>();

  const selected = scripts.find((script) => script.id === selectedId) ?? null;
  const dirty = useMemo(
    () => Boolean(selected && draft && JSON.stringify(draft) !== JSON.stringify(inputFromScript(selected))),
    [draft, selected],
  );

  useEffect(() => {
    let active = true;
    setScripts([]);
    setSelectedId(null);
    setDraft(null);
    if (!teamId) return () => { active = false; };
    setLoading(true);
    void teamApi.listScripts(teamId)
      .then((rows) => {
        if (!active) return;
        setScripts(rows);
        setSelectedId(rows[0]?.id ?? null);
        setDraft(rows[0] ? inputFromScript(rows[0]) : null);
      })
      .catch((error: unknown) => {
        if (active) message.error(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [message, teamId]);

  const selectScript = useCallback((script: TeamScript) => {
    if (dirty && !window.confirm('当前修改尚未保存，确定切换脚本吗？')) return;
    setSelectedId(script.id);
    setDraft(inputFromScript(script));
  }, [dirty]);

  const save = useCallback(async () => {
    if (!teamId || !selected || !draft || readOnly) return;
    setSaving(true);
    try {
      const updated = await teamApi.updateScript(teamId, selected.id, draft);
      setScripts((current) => current.map((item) => item.id === updated.id ? updated : item));
      setDraft(inputFromScript(updated));
      message.success('脚本已保存');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }, [draft, message, readOnly, selected, teamId]);

  const create = useCallback(async () => {
    if (!teamId || readOnly) return;
    let value: TeamScriptInput;
    try {
      value = await form.validateFields();
    } catch {
      return;
    }
    setCreating(true);
    try {
      const created = await teamApi.createScript(teamId, value);
      setScripts((current) => [created, ...current]);
      setSelectedId(created.id);
      setDraft(inputFromScript(created));
      setAddOpen(false);
      form.resetFields();
      message.success('脚本已创建');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setCreating(false);
    }
  }, [form, message, readOnly, teamId]);

  const remove = useCallback(async () => {
    if (!teamId || !selected || readOnly) return;
    try {
      await teamApi.deleteScript(teamId, selected.id);
      const remaining = scripts.filter((item) => item.id !== selected.id);
      setScripts(remaining);
      setSelectedId(remaining[0]?.id ?? null);
      setDraft(remaining[0] ? inputFromScript(remaining[0]) : null);
      message.success('脚本已删除');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    }
  }, [message, readOnly, scripts, selected, teamId]);

  if (!teamId || !teamSpace.selectedTeam) return null;

  return (
    <div style={{ display: 'flex', height: '100%', minHeight: 0 }}>
      <aside
        style={{
          display: isMobile && selected ? 'none' : undefined,
          width: isMobile ? '100%' : 340,
          flex: isMobile ? '1 1 auto' : '0 0 340px',
          height: '100%',
          overflowY: 'auto',
          padding: space[3],
          background: isMobile ? undefined : semantic.bgSider,
          borderInlineEnd: isMobile ? undefined : `1px solid ${semantic.borderSecondary}`,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: space[2], marginBottom: space[3] }}>
          <div style={{ minWidth: 0 }}>
            <Text strong ellipsis style={{ display: 'block' }}>{teamSpace.selectedTeam.name}</Text>
            <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>{scripts.length} 个脚本</Text>
          </div>
          {!readOnly ? (
            <Button
              type="primary"
              size="small"
              icon={<PlusOutlined />}
              onClick={() => {
                form.setFieldsValue({ name: '', description: '', content: DEFAULT_SCRIPT });
                setAddOpen(true);
              }}
            >
              添加
            </Button>
          ) : null}
        </div>

        {loading ? <Skeleton active paragraph={{ rows: 5 }} /> : scripts.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={<Text type="secondary">{readOnly ? '当前团队暂无脚本' : '暂无脚本，点击右上角添加'}</Text>}
            style={{ paddingBlock: space[8] }}
          />
        ) : (
          <Space direction="vertical" size={space[2]} style={{ width: '100%' }}>
            {scripts.map((script) => {
              const active = script.id === selectedId;
              return (
                <div
                  key={script.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => selectScript(script)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      selectScript(script);
                    }
                  }}
                  className="weacon-select-card"
                  data-active={active}
                  style={{ padding: space[3] }}
                >
                  <Space align="start" size={space[2]} style={{ width: '100%' }}>
                    <CodeOutlined style={{ marginTop: 3, color: semantic.textTertiary }} />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <Text strong ellipsis style={{ display: 'block', fontSize: typography.fontSize.sm }}>{script.name}</Text>
                      <Paragraph
                        type="secondary"
                        ellipsis={{ rows: 2 }}
                        style={{ margin: `${space[1]}px 0 0`, fontSize: typography.fontSize.xs }}
                      >
                        {script.description || '暂无描述'}
                      </Paragraph>
                    </div>
                  </Space>
                </div>
              );
            })}
          </Space>
        )}
      </aside>

      <main
        style={{
          display: isMobile && !selected ? 'none' : 'flex',
          flexDirection: 'column',
          flex: 1,
          minWidth: 0,
          height: '100%',
          background: semantic.bgContainer,
        }}
      >
        {selected && draft ? (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: space[2], padding: `${space[2]}px ${space[4]}px`, borderBottom: `1px solid ${semantic.borderSecondary}` }}>
              {isMobile ? <Button size="small" onClick={() => setSelectedId(null)}>返回</Button> : null}
              <Input
                value={draft.name}
                variant="borderless"
                readOnly={readOnly}
                maxLength={128}
                onChange={(event) => setDraft((current) => current ? { ...current, name: event.target.value } : current)}
                style={{ fontWeight: 600, paddingInline: 0 }}
              />
              {!readOnly ? (
                <>
                  <Popconfirm title="确定删除这个脚本吗？" okText="删除" cancelText="取消" onConfirm={() => void remove()}>
                    <Button danger type="text" icon={<DeleteOutlined />} />
                  </Popconfirm>
                  <Button type="primary" icon={<SaveOutlined />} loading={saving} disabled={!dirty || !draft.name.trim()} onClick={() => void save()}>
                    保存
                  </Button>
                </>
              ) : <Text type="secondary" style={{ whiteSpace: 'nowrap' }}>只读</Text>}
            </div>
            <Input.TextArea
              value={draft.description ?? ''}
              readOnly={readOnly}
              variant="borderless"
              maxLength={512}
              placeholder="脚本描述"
              autoSize={{ minRows: 1, maxRows: 3 }}
              onChange={(event) => setDraft((current) => current ? { ...current, description: event.target.value } : current)}
              style={{ padding: `${space[2]}px ${space[4]}px`, resize: 'none', borderBottom: `1px solid ${semantic.borderSecondary}` }}
            />
            <div style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
              <CodeMirror
                value={draft.content}
                height="100%"
                theme={mode === 'dark' ? 'dark' : 'light'}
                editable={!readOnly}
                extensions={[StreamLanguage.define(shell)]}
                onChange={(content) => setDraft((current) => current ? { ...current, content } : current)}
                basicSetup={{ foldGutter: true, highlightActiveLine: true, lineNumbers: true }}
                style={{ height: '100%', fontSize: typography.fontSize.sm }}
              />
            </div>
          </>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
            <Empty description={<Text type="secondary">选择一个脚本查看内容</Text>} />
          </div>
        )}
      </main>

      <Modal
        open={addOpen}
        title="添加脚本"
        okText="创建"
        cancelText="取消"
        confirmLoading={creating}
        onOk={() => void create()}
        onCancel={() => { setAddOpen(false); form.resetFields(); }}
        destroyOnClose
      >
        <Form form={form} layout="vertical" requiredMark="optional" style={{ marginTop: space[3] }}>
          <Form.Item name="name" label="脚本名称" rules={[{ required: true, whitespace: true, message: '请输入脚本名称' }, { max: 128 }]}>
            <Input placeholder="例如：启动本地服务" autoFocus />
          </Form.Item>
          <Form.Item name="description" label="描述（可选）" rules={[{ max: 512 }]}>
            <Input.TextArea placeholder="说明脚本的用途" autoSize={{ minRows: 2, maxRows: 4 }} />
          </Form.Item>
          <Form.Item name="content" hidden><Input.TextArea /></Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
