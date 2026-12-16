'use client';

import { Button, Popconfirm, Tag, Tooltip, Typography } from 'antd';
import { DownloadOutlined } from '@ant-design/icons';
import { useCallback, useEffect, useRef, useState } from 'react';
import { withBase } from '../lib/basePath';

type Provider = 'claude-code' | 'codex' | 'traex' | 'pi';
type Mutation = 'plugin-install' | 'plugin-uninstall';
interface Selection { actionType: Mutation; providers: Provider[] }
interface Result { provider: Provider; providerHome: string; status: string; message?: string; cleanupPending?: boolean }
interface Operation { actionId: string; actionType?: Mutation; status: string; providers?: string[]; results?: Result[]; error?: string }
interface Snapshot { results: Result[]; operation?: Operation; checkedAt: string; agentId?: string }
const labels: Record<string, string> = {
  ready: '已生效', 'needs-trust': '待信任', installed: '已安装，需修复',
  'not-installed': '未安装', unsupported: '不可用', failed: '失败', offline: '离线', uninstalled: '未安装',
};
const providers: Provider[] = ['claude-code', 'codex', 'traex', 'pi'];
const mutationLabel = (actionType?: Mutation) => actionType === 'plugin-uninstall' ? '卸载' : '安装';
function completed(actionType: Mutation | undefined, item: Result): boolean {
  return actionType === 'plugin-uninstall'
    ? (item.status === 'uninstalled' || item.status === 'not-installed') && !item.cleanupPending
    : item.status === 'ready' || item.status === 'needs-trust';
}

async function request(agentId: string, type: string, payload: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetch(withBase(`/api/agents/${encodeURIComponent(agentId)}/action`), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type, payload }),
    cache: 'no-store', signal: signal ?? AbortSignal.timeout(75_000),
  });
  const json = await response.json();
  const body = json.body ?? json;
  if (!response.ok || !body?.ok) throw new Error(body?.error || json.error || 'Plugin 请求失败');
  return body.result;
}

export function useDevboxPlugin(agentId: string, online: boolean, manageable: boolean, supported: boolean | null,
  available: Array<{ provider: string; available: boolean }>, uninstallSupported: boolean | null = null) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  const [mutationError, setMutationError] = useState<(Selection & { message: string }) | null>(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [pending, setPending] = useState<Selection | null>(null);
  const submittingRef = useRef(false);
  const requestRef = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const active = pending ?? (snapshot?.operation?.status === 'running' ? snapshot.operation : null);
  const running = Boolean(active);
  // pluginManagement:1 predates Pi. Only a live Pi result from this device
  // proves it understands Pi installation; historical receipts are not capability evidence.
  const piDeclared = snapshot?.agentId === agentId && snapshot.results.some(result => result.provider === 'pi');
  const piSupported = piDeclared && !loading && !error;
  const targets = providers.filter(provider => (provider !== 'pi' || piSupported)
    && available.some(row => row.provider === provider && row.available));

  const refresh = useCallback(async () => {
    if (!online || supported !== true || !manageable || submittingRef.current) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    const timer = window.setTimeout(() => controller.abort(), 75_000);
    setLoading(true);
    try {
      const result = await request(agentId, 'plugin-status', undefined, controller.signal) as unknown as Snapshot;
      if (requestRef.current !== controller) return;
      setSnapshot({ ...result, agentId });
      setError('');
      setPending(null);
      setMutationError(previous => {
        if (!previous || result.operation?.status === 'running') return null;
        const unresolved = previous.providers.filter(provider => !result.results.some(item =>
          item.provider === provider && completed(previous.actionType, item)));
        return unresolved.length ? { ...previous, providers: unresolved } : null;
      });
    } catch (failure) {
      if (requestRef.current !== controller) return;
      setError(controller.signal.aborted ? 'Plugin 检测超时，请重试' : failure instanceof Error ? failure.message : String(failure));
    } finally {
      window.clearTimeout(timer);
      if (requestRef.current === controller) { requestRef.current = null; setLoading(false); }
    }
  }, [agentId, online, supported, manageable]);

  useEffect(() => {
    generation.current += 1;
    setSnapshot(null); setError(''); setMutationError(null); setPending(null); setSubmitting(false);
    submittingRef.current = false;
    return () => { generation.current += 1; requestRef.current?.abort(); requestRef.current = null; };
  }, [agentId]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    if (!online || !manageable || supported !== true || !running || loading || submitting) return;
    const timer = window.setTimeout(() => void refresh(), 3_000);
    return () => window.clearTimeout(timer);
  }, [online, manageable, supported, running, loading, submitting, refresh]);

  const renderStatus = (provider: string) => {
    if (!providers.includes(provider as Provider)) return <Typography.Text type="secondary">暂不支持</Typography.Text>;
    if (!manageable) return <Typography.Text type="secondary">仅所有者可查看</Typography.Text>;
    if (!online) return <Typography.Text type="secondary">离线</Typography.Text>;
    if (supported === false) return <Tooltip title="升级 weacon-agent 后支持远程 Plugin 管理">需升级 Agent</Tooltip>;
    if (supported === null) return <Typography.Text type="secondary">待检测</Typography.Text>;
    if (error) return <Tooltip title={error}><Typography.Text type="warning">检测失败</Typography.Text></Tooltip>;
    if (active?.providers?.includes(provider as Provider)) {
      return <Typography.Text type="secondary">{mutationLabel(active.actionType)}中</Typography.Text>;
    }
    if (provider === 'pi' && snapshot?.agentId === agentId && snapshot.results.length > 0 && !piDeclared) {
      return <Tooltip title="当前 Agent 尚未声明 Pi 插件支持，请先升级 weacon-agent">需升级 Agent</Tooltip>;
    }
    const operation = snapshot?.operation;
    const current = snapshot?.results.find(result => result.provider === provider);
    const attempted = operation?.results?.find(result => result.provider === provider);
    const requestError = mutationError?.providers.includes(provider as Provider) ? mutationError.message : '';
    const actionLabel = mutationLabel(operation?.actionType);
    const operationError = operation?.providers?.includes(provider)
      ? operation.status === 'unknown' ? `最近一次${actionLabel}结果未知：${operation.error || `请重新检测，必要时重试${actionLabel}`}`
        : operation.status === 'failed' && (operation.error || attempted && !completed(operation.actionType, attempted))
          ? `最近一次${actionLabel}失败：${attempted?.message || operation.error || labels[attempted?.status || 'failed']}` : ''
      : '';
    // Current checks describe the configuration now; receipts describe a past attempt.
    if (!current && requestError) {
      return <Tooltip title={requestError}><Typography.Text type="warning">{mutationLabel(mutationError?.actionType)}请求异常</Typography.Text></Tooltip>;
    }
    if (!current && operationError && (operation?.status === 'unknown' || operation?.error)) {
      return <Tooltip title={operationError}>
        <Typography.Text type="warning">{actionLabel}{operation.status === 'unknown' ? '结果未知' : '失败'}</Typography.Text>
      </Tooltip>;
    }
    const item = current ?? attempted;
    if (!item) return <Typography.Text type="secondary">{loading ? '检测中' : '待检测'}</Typography.Text>;
    const hint = item.status === 'needs-trust' ? '请在原生 /hooks 中审查并信任 Weacon 条目，安装完成后建议新开原生会话'
      : item.status === 'ready' ? '当前配置检查通过；已运行会话可能需要重新打开' : '';
    return <Tooltip title={`${item.message || ''} ${hint} ${item.providerHome} ${snapshot?.checkedAt || ''} ${operationError} ${requestError}`}>
      <Tag color={item.status === 'ready' ? 'success' : item.cleanupPending || item.status === 'needs-trust' || item.status === 'installed' ? 'warning' : undefined}>
        {item.cleanupPending ? '清理待完成' : labels[item.status] || '未知'}
      </Tag>
    </Tooltip>;
  };

  const mutate = async (actionType: Mutation) => {
    const uninstall = actionType === 'plugin-uninstall';
    const selected = uninstall ? providers : targets;
    if (submittingRef.current || running || !online || !manageable || supported !== true
      || (uninstall ? uninstallSupported !== true : !selected.length)) return;
    const selection = { actionType, providers: selected };
    const currentGeneration = generation.current;
    submittingRef.current = true;
    requestRef.current?.abort(); requestRef.current = null;
    setLoading(false); setSubmitting(true); setPending(selection); setError(''); setMutationError(null);
    try {
      const operation = await request(agentId, actionType, uninstall ? undefined : { providers: selected }) as unknown as Operation;
      if (generation.current !== currentGeneration) return;
      setSnapshot(previous => ({
        agentId,
        results: previous?.agentId === agentId ? previous.results : [],
        checkedAt: previous?.agentId === agentId ? previous.checkedAt : '',
        operation: { ...operation, ...selection },
      }));
    } catch (failure) {
      if (generation.current !== currentGeneration) return;
      setMutationError({ ...selection, message: `${failure instanceof Error ? failure.message : String(failure)}。请重新探测确认${mutationLabel(actionType)}结果，必要时重试` });
      setPending(null);
    } finally {
      if (generation.current === currentGeneration) {
        submittingRef.current = false;
        setSubmitting(false); void refresh();
      }
    }
  };

  const controls = manageable ? <Tooltip title={supported === false ? '请先升级 weacon-agent' : '为所有支持且可用的 Agent 安装或修复 Weacon plugin'}>
    <Button size="small" icon={<DownloadOutlined />} loading={running && active?.actionType !== 'plugin-uninstall'}
      disabled={!online || supported !== true || !targets.length || running}
      onClick={() => void mutate('plugin-install')}>Install plugin</Button>
  </Tooltip> : null;
  const canUninstall = online && supported === true && uninstallSupported === true && !running;
  const uninstallButton = <Button type="text" size="small" disabled={!canUninstall}
    loading={active?.actionType === 'plugin-uninstall'}>Uninstall plugin</Button>;
  const uninstallControl = manageable ? uninstallSupported === false
    ? <Tooltip title="升级 weacon-agent 后可远程卸载">{uninstallButton}</Tooltip>
    : <Popconfirm title="卸载 Weacon Plugin？" placement="bottomRight"
      description={<div style={{ maxWidth: 260 }}>将移除当前配置目录中的 Weacon 终端接入组件并停止同步。原生会话文件会保留。</div>}
      okText="卸载" cancelText="取消" okButtonProps={{ danger: true }} disabled={!canUninstall}
      onConfirm={() => void mutate('plugin-uninstall')}>
      {uninstallButton}
    </Popconfirm> : null;
  return { controls, uninstallControl, renderStatus, refresh };
}
