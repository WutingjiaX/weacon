'use client';

import { useEffect, useState } from 'react';
import { Button, Descriptions, Form, message, Select, Space, Typography } from 'antd';
import type { AgentRelease } from '@/module/super-admin/types';
import { superAdminApi } from './lib/superAdminApi';

export function SuperAdminAgentRelease() {
  const [release, setRelease] = useState<AgentRelease | null>(null);
  const [versions, setVersions] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [form] = Form.useForm<{ version: string }>();

  useEffect(() => {
    void superAdminApi.agentRelease().then((value) => {
      setRelease(value.release);
      setVersions(
        value.versions.includes(value.release.target_version)
          ? value.versions
          : [value.release.target_version, ...value.versions],
      );
      form.setFieldValue('version', value.release.target_version);
    }).catch((error: unknown) => void message.error(error instanceof Error ? error.message : String(error)));
  }, [form]);

  const submit = async ({ version }: { version: string }) => {
    setLoading(true);
    try {
      const next = await superAdminApi.updateAgentRelease(version);
      setRelease(next);
      form.setFieldValue('version', next.target_version);
      void message.success(`Agent 对外版本已更新为 ${next.target_version}`);
    } catch (error) {
      void message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Space direction="vertical" size={20} style={{ width: '100%' }}>
      <Typography.Paragraph type="secondary">
        weacon-cli 启动、定时检查及平台 Update 都会以这里配置的稳定版本为准。
      </Typography.Paragraph>
      {release && (
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="当前对外版本">{release.target_version}</Descriptions.Item>
          <Descriptions.Item label="最后修改人">{release.updated_by_sso_id}</Descriptions.Item>
          <Descriptions.Item label="最后修改时间">{new Date(release.updated_at).toLocaleString()}</Descriptions.Item>
        </Descriptions>
      )}
      <Form form={form} layout="inline" onFinish={(values) => void submit(values)}>
        <Form.Item
          name="version"
          label="目标版本"
          rules={[
            { required: true, message: '请选择版本号' },
          ]}
        >
          <Select
            options={versions.map((version) => ({ label: version, value: version }))}
            placeholder="请选择版本号"
            showSearch
            style={{ width: 180 }}
          />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={loading}>发布为最新版本</Button>
      </Form>
    </Space>
  );
}
