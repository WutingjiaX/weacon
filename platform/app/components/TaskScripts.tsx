'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, Collapse, Empty, Flex, Popconfirm, Spin, Tabs, Typography } from 'antd';
import { CaretRightOutlined, ReloadOutlined, StopOutlined } from '@ant-design/icons';
import { useTheme } from '@/theme/ThemeProvider';
import { getSemantic, space, typography } from '@/theme/tokens';
import { withBase } from '../lib/basePath';
import { BusinessTag, type BusinessTagType } from './BusinessTag';

const { Text } = Typography;

type ScriptStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'exited' | 'failed' | 'unknown';

interface ScriptPort {
  address: string;
  port: number;
  pid: number;
  process: string;
}

interface TaskScript {
  repoName: string;
  id: string;
  name: string;
  description?: string;
  entry: string;
  cwd: string;
  status: ScriptStatus;
  configChanged: boolean;
  runId?: string;
  pid?: number;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  ports: ScriptPort[];
}

interface ScriptRepo {
  repoName: string;
  configPath: string;
  scripts: TaskScript[];
}

interface ScriptError {
  repoName: string;
  configPath: string;
  message: string;
}

interface ScriptsResponse {
  ok: boolean;
  repos?: ScriptRepo[];
  errors?: ScriptError[];
  error?: string;
}

interface LogResponse {
  ok: boolean;
  content?: string;
  error?: string;
}

function statusTone(status: ScriptStatus): BusinessTagType {
  if (status === 'running') return 'success';
  if (status === 'starting' || status === 'stopping') return 'running';
  if (status === 'failed') return 'error';
  if (status === 'unknown') return 'warning';
  return 'neutral';
}

function statusLabel(status: ScriptStatus): string {
  return {
    stopped: 'Stopped', starting: 'Starting', running: 'Running', stopping: 'Stopping',
    exited: 'Exited', failed: 'Failed', unknown: 'Unknown',
  }[status];
}

function elapsed(startedAt?: string): string | null {
  if (!startedAt) return null;
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

function ScriptLogs({ taskId, script }: { taskId: string; script: TaskScript }) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const [stream, setStream] = useState<'stdout' | 'stderr'>('stdout');
  const [content, setContent] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const endpoint = `/api/tasks/${encodeURIComponent(taskId)}/scripts/${encodeURIComponent(script.repoName)}/${encodeURIComponent(script.id)}?stream=${stream}`;
        const response = await fetch(withBase(endpoint), { cache: 'no-store' });
        const json = await response.json() as LogResponse;
        if (!response.ok || !json.ok) throw new Error(json.error || '日志加载失败');
        if (!cancelled) { setContent(json.content ?? ''); setError(null); }
      } catch (loadError) {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : String(loadError));
      }
    };
    void load();
    const timer = script.status === 'running' ? setInterval(() => void load(), 1500) : undefined;
    return () => { cancelled = true; if (timer) clearInterval(timer); };
  }, [script.id, script.repoName, script.runId, script.status, stream, taskId]);

  return (
    <Flex vertical gap={space[2]}>
      <Tabs size="small" activeKey={stream} onChange={(key) => setStream(key as 'stdout' | 'stderr')} items={[{ key: 'stdout', label: 'Stdout' }, { key: 'stderr', label: 'Stderr' }]} />
      {error ? <Alert type="error" showIcon message={error} /> : (
        <pre style={{ maxHeight: 320, overflow: 'auto', margin: 0, padding: space[2], border: `1px solid ${s.borderSecondary}`, borderRadius: 'var(--bx-radius-sm)', background: s.bgContainer, fontSize: typography.fontSize.xs, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          {content || '暂无输出'}
        </pre>
      )}
    </Flex>
  );
}

export function TaskScripts({ taskId, refreshKey = 0, readOnly = false }: { taskId: string; refreshKey?: number; readOnly?: boolean }) {
  const { message } = App.useApp();
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const [data, setData] = useState<ScriptsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [operating, setOperating] = useState<string | null>(null);

  const load = useCallback(async (foreground = false) => {
    if (foreground) setData(null);
    try {
      const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/scripts`), { cache: 'no-store' });
      const json = await response.json() as ScriptsResponse;
      if (!response.ok || !json.ok) throw new Error(json.error || '脚本列表加载失败');
      setData(json);
      setLoadError(null);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, [taskId]);

  useEffect(() => {
    void load(true);
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  }, [load, refreshKey]);

  const operate = useCallback(async (script: TaskScript, operation: 'start' | 'stop' | 'restart') => {
    const key = `${script.repoName}:${script.id}`;
    setOperating(key);
    try {
      const endpoint = `/api/tasks/${encodeURIComponent(taskId)}/scripts/${encodeURIComponent(script.repoName)}/${encodeURIComponent(script.id)}`;
      const response = await fetch(withBase(endpoint), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation, ...(script.runId ? { runId: script.runId } : {}) }),
      });
      const json = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || !json.ok) throw new Error(json.error || `${operation} 失败`);
      message.success(operation === 'start' ? '脚本已启动' : operation === 'stop' ? '脚本已停止' : '脚本已重启');
      await load();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setOperating(null);
    }
  }, [load, message, taskId]);

  const repos = useMemo(() => data?.repos?.filter((repo) => repo.scripts.length > 0) ?? [], [data]);
  if (!data && !loadError) return <Flex justify="center" style={{ padding: space[6] }}><Spin /></Flex>;
  if (!data && loadError) return <Empty description={loadError} image={Empty.PRESENTED_IMAGE_SIMPLE} />;

  return (
    <Flex vertical gap={space[3]} style={{ padding: `0 ${space[3]}px ${space[4]}px` }}>
      {loadError ? <Alert type="warning" showIcon message="Agent 暂时不可用，运行状态可能不是最新" description={loadError} /> : null}
      {(data?.errors ?? []).map((error) => <Alert key={error.repoName} type="error" showIcon message={`${error.repoName} 配置无效`} description={`${error.configPath}: ${error.message}`} />)}
      {repos.map((repo) => (
        <Flex vertical gap={space[2]} key={repo.repoName}>
          <Flex vertical gap={0}>
            <Text strong>{repo.repoName}</Text>
            <Text type="secondary" code>{repo.configPath}</Text>
          </Flex>
          {repo.scripts.map((script) => {
            const key = `${script.repoName}:${script.id}`;
            const active = script.status === 'running' || script.status === 'starting' || script.status === 'stopping';
            const details = [
              script.cwd !== '.' ? `工作目录 ${script.cwd}` : null,
              script.pid ? `PID ${script.pid}` : null,
              script.startedAt && active ? elapsed(script.startedAt) : null,
            ].filter(Boolean).join(' · ');
            return (
              <Flex vertical gap={space[2]} key={key} style={{ border: `1px solid ${s.borderSecondary}`, borderRadius: 'var(--bx-radius-md)', padding: space[3], background: s.bgContainer }}>
                <Flex justify="space-between" align="center" gap={space[2]}>
                  <Flex vertical gap={0} style={{ minWidth: 0 }}>
                    <Text strong>{script.name}</Text>
                    <Text type="secondary" code>{script.id}</Text>
                  </Flex>
                  <BusinessTag type={statusTone(script.status)}>{statusLabel(script.status)}</BusinessTag>
                </Flex>
                {script.description ? <Text type="secondary">{script.description}</Text> : null}
                <Text type="secondary">{details}</Text>
                {script.ports.length > 0 ? <Text>Ports: {script.ports.map((port) => port.port).join(', ')}</Text> : null}
                {script.configChanged ? <Alert type="warning" showIcon message="配置已变更，重启后生效" /> : null}
                {script.error ? <Alert type="error" showIcon message={script.error} /> : null}
                {(script.exitCode != null || script.signal) ? <Text type="secondary">{script.exitCode != null ? `exit ${script.exitCode}` : ''}{script.signal ? ` · ${script.signal}` : ''}</Text> : null}
                {!readOnly ? <Flex justify="end" gap={space[2]}>
                  {active ? (
                    <>
                      <Button size="small" icon={<ReloadOutlined />} loading={operating === key} disabled={script.status !== 'running'} onClick={() => void operate(script, 'restart')}>重启</Button>
                      <Popconfirm title={`停止 ${script.name}？`} description="将终止该脚本的整个进程组。" okText="停止" cancelText="取消" onConfirm={() => void operate(script, 'stop')}>
                        <Button size="small" danger icon={<StopOutlined />} loading={operating === key}>停止</Button>
                      </Popconfirm>
                    </>
                  ) : <Button size="small" type="primary" icon={<CaretRightOutlined />} loading={operating === key} onClick={() => void operate(script, 'start')}>执行</Button>}
                </Flex> : null}
                {script.runId ? <Collapse ghost size="small" items={[{ key: 'logs', label: '运行输出', children: <ScriptLogs taskId={taskId} script={script} /> }]} /> : null}
              </Flex>
            );
          })}
        </Flex>
      ))}
      {repos.length === 0 && (data?.errors?.length ?? 0) === 0 ? <Empty description="当前任务的 repo 未声明脚本" image={Empty.PRESENTED_IMAGE_SIMPLE} /> : null}
    </Flex>
  );
}
