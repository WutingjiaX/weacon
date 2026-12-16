'use client';

import { ArrowLeftOutlined, CheckOutlined, CloseOutlined, ClockCircleOutlined, MessageOutlined,
  ReloadOutlined, SearchOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { Alert, Button, Empty, Flex, Input, Modal, Select, Spin, Tabs, Tag, Tooltip } from 'antd';
import type { ApprovalItem } from '@/module/team-digital-employees/approval-types';
import { space } from '@/theme/tokens';
import { useShellHeader } from '../(shell)/ShellContext';
import { useTeamSpace } from '../(shell)/TeamSpaceContext';
import { ApprovalSheet, StatusTag, approver, impact, left, mode, time, title } from './ApprovalSheet';
import { useApprovals } from './useApprovals';
import styles from './approvals.module.css';

function highlight(text: string, search: string) {
  const q = search.trim();
  const index = text.toLowerCase().indexOf(q.toLowerCase());
  if (!q || index < 0) return text;
  return <>{text.slice(0, index)}<mark>{text.slice(index, index + q.length)}</mark>{text.slice(index + q.length)}</>;
}

function Row({ row, now, search }: { row: ApprovalItem; now: number; search: string }) {
  const pending = row.status === 'pending';
  const remaining = row.expiresAt - now;
  const target = row.display.agentName || row.display.deviceName || row.display.taskName || row.id.slice(0, 8);
  return <>
    <span className={styles.rowLine}>
      <span>{row.display.workspace === 'orca' ? 'Orca Bot 派单' : row.agentId ? <><ThunderboltOutlined /> Agent 派单</> : <><MessageOutlined /> 跨机发送</>}</span>
      {pending ? <span className={remaining <= 3600_000 ? styles.warn : undefined}>
        <ClockCircleOutlined /> {left(remaining)}</span> : <StatusTag row={row} />}
    </span>
    <strong className={styles.ellipsis} title={title(row)}>{highlight(title(row), search)}</strong>
    <span className={styles.rowTarget}>
      <span className={styles.ellipsis}>{highlight(target, search)}</span>
      {row.decision && row.status === 'failed' ? <span className={styles.fail}>派发失败</span> : <Tag>{mode(row)}</Tag>}
    </span>
    <span className={styles.rowLine}>
      <span className={styles.ellipsis}>{highlight(row.team, search)} · {highlight(row.account, search)}</span>
      <span>{pending ? time(row.expiresAt) + ' 截止' : row.recordedAt ? time(row.recordedAt) : '时间未记录'}</span>
    </span>
  </>;
}

export default function ApprovalsView() {
  const { teams } = useTeamSpace();
  const {
    list, listError, load, more, count, filters, filter, keyword, setKeyword, selected, select, active,
    error, confirm, setConfirm, saving, submit, expired, closed, now, refresh, mobile, pending,
  } = useApprovals();
  const refreshButton = <Tooltip title="刷新审批单"><Button type="text" aria-label="刷新审批单"
    icon={<ReloadOutlined />} onClick={refresh} disabled={saving} /></Tooltip>;
  useShellHeader({ title: '审批中心', actions: refreshButton, fullBleed: true }, [saving, refresh]);

  const filtered = !!(keyword || filters.teamId || filters.kind);
  const empty = filtered ? '没有符合条件的审批单' : pending ? '待审批已清空' : '暂无审批记录';
  const next = list?.items.find(row => row.id !== selected);
  const verb = confirm === 'reject' ? '拒绝派单' : active?.agentId || active?.display.workspace === 'orca' ? '同意派单' : '同意发送';
  const retry = <Button size="small" onClick={refresh}>重试</Button>;
  const mobileDetail = mobile && selected !== null;
  return <div className={styles.root}>
    <section className={styles.master} hidden={mobileDetail} aria-label="审批单列表">
      <div className={styles.filters}>
        <Tabs activeKey={filters.view} tabBarGutter={0} tabBarStyle={{ margin: 0 }}
          classNames={{ header: styles.tabHeader, item: styles.tab }}
          onChange={key => filter({ view: key as 'pending' | 'history' })}
          items={[
            { key: 'pending', label: <>待我审批{count > 0 && <span className={styles.count}>{count}</span>}</> },
            { key: 'history', label: '审批记录' },
          ]} />
        <Flex align="center" gap={space[2]}>
          <Input prefix={<SearchOutlined />} allowClear maxLength={120} aria-label="搜索审批单" placeholder="搜索需求、目标或派单账号"
            value={keyword} disabled={saving} onChange={e => setKeyword(e.target.value)} />
          {mobile && refreshButton}
        </Flex>
        <Flex gap={space[2]}>
          <Select aria-label="按团队筛选" className={styles.select} value={filters.teamId} disabled={saving}
            options={[{ value: '', label: '全部团队' }, ...teams.map(t => ({ value: String(t.id), label: t.name }))]}
            onChange={teamId => filter({ teamId })} />
          <Select aria-label="按类型筛选" className={styles.select} value={filters.kind} disabled={saving}
            options={[{ value: '', label: '全部类型' }, { value: 'agent', label: 'Agent 派单' }, { value: 'chat', label: '跨机发送' }, { value: 'orca', label: 'Orca Bot 派单' }]}
            onChange={kind => filter({ kind })} />
        </Flex>
        <div className={styles.rowLine}><span>{list ? `${list.items.length}${list.nextCursor ? '+' : ''} 条${pending ? '待审批' : '记录'}` : ''}</span>
          <span>{pending ? '最早截止优先' : '最近处理优先'}</span></div>
      </div>
      <div className={styles.rows} key={JSON.stringify(filters)}>
        {listError && <Alert type="error" title={listError} action={retry} />}
        {!list && !listError && <Spin />}
        {list && !listError && !list.items.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={empty}>
          {filtered ? <Button onClick={() => filter({ kind: '', teamId: '', q: '' })}>清除筛选</Button>
            : <Button onClick={() => filter({ view: pending ? 'history' : 'pending' })}>{pending ? '查看审批记录' : '返回待我审批'}</Button>}
        </Empty>}
        {list?.items.map(row => <button className={`weacon-select-card ${styles.row}`} key={row.id}
          aria-current={selected === row.id} onClick={() => select(row.id)}>
          <Row row={row} now={now} search={filters.q} />
        </button>)}
        {list?.nextCursor && <Button loading={more} onClick={() => void load(list.nextCursor!)}>加载更多</Button>}
      </div>
    </section>
    <section className={styles.detail} hidden={mobile && !mobileDetail} aria-label="审批单详情">
      {mobile && <div className={styles.back}>
        <Button type="text" icon={<ArrowLeftOutlined />} onClick={() => select(null)}>返回列表</Button>{refreshButton}
      </div>}
      {error ? <div className={styles.center}><Alert type="error" title={error} action={retry} /></div>
        : !active ? <div className={styles.center}>
          {selected !== null || !list && !listError ? <Spin /> : <Empty description={listError || empty} />}
        </div> : <>
          <div className={styles.scroll} key={active.id}><ApprovalSheet row={active} /></div>
          <footer className={styles.footer}>
            {active.status === 'pending' ? <>
              <div>
                <strong className={active.expiresAt - now <= 3600_000 ? styles.warn : undefined}>
                  <ClockCircleOutlined /> {time(active.expiresAt)} 截止 · {left(active.expiresAt - now)}
                </strong>
                <small>由你审批 · {approver(active)} · 北京时间</small>
              </div>
              <Flex gap={space[2]} className={styles.actions}>
                <Button icon={<CloseOutlined />} disabled={saving || expired || !active.text} onClick={() => setConfirm('reject')}>拒绝</Button>
                <Button type="primary" icon={<CheckOutlined />} disabled={saving || expired || !active.text} onClick={() => setConfirm('approve')}>
                  {active.agentId || active.display.workspace === 'orca' ? '同意派单' : '同意发送'}</Button>
              </Flex>
            </> : <>
              <StatusTag row={active} />
              {closed && next ? <Button onClick={() => select(next.id)}>查看下一单</Button>
                : <Button onClick={() => filter({ view: pending ? 'history' : 'pending' })}>{pending ? '查看审批记录' : '返回待我审批'}</Button>}
            </>}
          </footer>
        </>}
    </section>
    <Modal title={`确认${verb}？`} open={!!confirm && !!active && !expired}
      cancelText="取消" okText={`确认${verb}`} okButtonProps={{ danger: confirm === 'reject' }}
      confirmLoading={saving} closable={!saving} cancelButtonProps={{ autoFocus: true, disabled: saving }}
      onCancel={() => !saving && setConfirm(undefined)} onOk={() => void submit()}>
      {active && <Flex vertical gap={space[3]}>
        <strong>{title(active)}</strong>
        <div>{confirm === 'approve' ? impact(active) : '本次指令不会发送。如需继续，须重新发起派单。'}</div>
        <div>决定提交后不能撤回。</div>
      </Flex>}
    </Modal>
  </div>;
}
