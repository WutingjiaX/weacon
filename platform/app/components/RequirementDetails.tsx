'use client';

import { useEffect, useRef, useState } from 'react';
import { DeleteOutlined } from '@ant-design/icons';
import { App, Button, Form, Input, Typography } from 'antd';
import type { RequirementAssociationField } from '@/module/team-collaboration-config';
import type { RequirementSummary } from '@/module/teams/types';
import { space } from '@/theme/tokens';
import { teamApi } from '../lib/teamApi';
import { FeishuChatIdField } from './FeishuChatIdField';

interface RequirementForm {
  name: string;
  description?: string;
  feishuChatId?: string;
  associationValues?: Record<string, string>;
}

function formValues(requirement: RequirementSummary): RequirementForm {
  return {
    name: requirement.name,
    description: requirement.description ?? '',
    feishuChatId: requirement.feishu_chat_id ?? '',
    associationValues: requirement.association_values,
  };
}

export function RequirementDetails({ teamId, requirement, fields, readOnly, onSaved, onDelete }: {
  teamId: number;
  requirement: RequirementSummary;
  fields: RequirementAssociationField[];
  readOnly: boolean;
  onSaved: (requirement: RequirementSummary) => void;
  onDelete?: (requirement: RequirementSummary) => void;
}) {
  const { message } = App.useApp();
  const [form] = Form.useForm<RequirementForm>();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const draftRef = useRef({ teamId, requirementId: requirement.id, dirty: false, revision: 0 });

  useEffect(() => {
    if (draftRef.current.teamId !== teamId || draftRef.current.requirementId !== requirement.id) {
      draftRef.current = { teamId, requirementId: requirement.id, dirty: false, revision: 0 };
      form.resetFields();
    }
    // Summary polling changes the requirement object even when only chat activity changed.
    if (!draftRef.current.dirty) form.setFieldsValue(formValues(requirement));
  }, [form, requirement, teamId]);

  const save = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    const draft = draftRef.current;
    const revision = draft.revision;
    try {
      const values = await form.validateFields();
      if (draftRef.current !== draft) return;
      setSaving(true);
      const saved = await teamApi.updateRequirement(teamId, requirement.id, values);
      if (draftRef.current !== draft) return;
      // A save response must not erase edits made while the request was in flight.
      if (draft.revision === revision) {
        draft.dirty = false;
        form.setFieldsValue(formValues(saved));
      }
      onSaved(saved);
      message.success('需求详情已更新');
    } catch (error) {
      if (error instanceof Error) message.error(error.message);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return <div style={{ height: '100%', overflowY: 'auto', padding: space[4] }}>
    {requirement.meego_source ? <div style={{ marginBottom: space[4] }}>
      <Typography.Text type="secondary">Meego 来源</Typography.Text><br />
      <Typography.Link href={requirement.meego_source.url} target="_blank" rel="noreferrer">
        {requirement.meego_source.project_simple_name}/{requirement.meego_source.work_item_type_key}/{requirement.meego_source.work_item_id}
      </Typography.Link>
    </div> : null}
    <Form form={form} layout="vertical" disabled={readOnly} requiredMark="optional" onValuesChange={() => {
      draftRef.current.dirty = true;
      draftRef.current.revision += 1;
    }}>
      <Form.Item name="name" label="需求名称" rules={[{ required: true, whitespace: true }, { max: 128 }]}>
        <Input />
      </Form.Item>
      <Form.Item name="description" label="共享上下文" rules={[{ max: 2000 }]}>
        <Input.TextArea autoSize={{ minRows: 4, maxRows: 10 }} />
      </Form.Item>
      <FeishuChatIdField extra="同一团队内一个群只能绑定一个需求" />
      {fields.map((field) => <Form.Item
        key={field.name}
        name={['associationValues', field.name]}
        label={field.name}
        rules={[{ required: field.required, whitespace: true }, { max: 500 }]}
      ><Input.TextArea autoSize={{ minRows: 2, maxRows: 6 }} /></Form.Item>)}
      {!readOnly ? <Button type="primary" block loading={saving} onClick={() => void save()}>保存</Button> : null}
    </Form>
    {!readOnly && onDelete ? <Button danger icon={<DeleteOutlined />} onClick={() => onDelete(requirement)} style={{ marginTop: space[6] }}>删除需求</Button> : null}
  </div>;
}
