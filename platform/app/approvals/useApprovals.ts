'use client';

import { App } from 'antd';
import { useSearchParams } from 'next/navigation';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ApprovalDetail, ApprovalList, Decision } from '@/module/team-digital-employees/approval-types';
import { ApprovalCountContext } from '../lib/approvalCount';
import { withBase } from '../lib/basePath';
import { useIsMobile } from '../lib/useIsMobile';

type View = 'pending' | 'history';
type Filters = { view: View; teamId: string; kind: string; q: string };
const initial: Filters = { view: 'pending', teamId: '', kind: '', q: '' };

async function request<T>(suffix: string, init?: RequestInit): Promise<T> {
  const res = await fetch(withBase('/api/user/approvals' + suffix), { cache: 'no-store', ...init });
  const data = await res.json();
  if (!res.ok && !(res.status === 409 && data.approval)) throw new Error(data.error || '无法读取审批单');
  return data;
}

function useList(query: string, revision: number) {
  const [list, setList] = useState<ApprovalList & { query: string }>();
  const [error, setError] = useState('');
  const [more, setMore] = useState(false);
  const requestRef = useRef<AbortController | undefined>(undefined);
  const pages = useRef(1);
  const load = useCallback(async (cursor?: string) => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setMore(!!cursor);
    try {
      // On refresh re-read the visible range with fresh cursors so inserts and
      // expired items don't shift the user back to the first page.
      const batch: ApprovalList['items'] = [];
      let nextCursor = cursor ?? null;
      const limit = cursor ? 1 : pages.current;
      for (let pageIndex = 0; pageIndex < limit; pageIndex++) {
        const page: ApprovalList = await request('?' + query + (nextCursor ? '&cursor=' + encodeURIComponent(nextCursor) : ''),
          { signal: controller.signal });
        if (controller.signal.aborted) return;
        batch.push(...page.items);
        nextCursor = page.nextCursor;
        if (!nextCursor) break;
      }
      if (cursor) pages.current++;
      setList(previous => {
        const before = cursor && previous?.query === query ? previous.items : [];
        const unique = new Map([...before, ...batch].map(item => [item.id, item]));
        return { query, nextCursor, items: Array.from(unique.values()) };
      });
      setError('');
    } catch {
      if (!controller.signal.aborted) setError('审批列表加载失败');
    } finally {
      if (!controller.signal.aborted) setMore(false);
    }
  }, [query]);
  useEffect(() => {
    pages.current = 1;
    setList(undefined);
    setError('');
    return () => requestRef.current?.abort();
  }, [query]);
  useEffect(() => { void load(); }, [load, revision]);
  return { list: list?.query === query ? list : undefined, error, more, load };
}

export function useApprovals() {
  const mobile = useIsMobile();
  const { message } = App.useApp();
  const { count, refresh: refreshCount } = useContext(ApprovalCountContext);
  const search = useSearchParams();
  const deepLink = search.get('approval');
  const [filters, setFilters] = useState(initial);
  const [keyword, setKeyword] = useState('');
  const [selected, setSelected] = useState<string | null>(deepLink);
  const [detail, setDetail] = useState<ApprovalDetail>();
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<Decision>();
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);
  const [now, setNow] = useState(Date.now);
  const pending = filters.view === 'pending';
  const list = useList(new URLSearchParams(filters).toString(), revision);
  const detailRequest = useRef<AbortController | undefined>(undefined);
  const savingRef = useRef(false);
  const linked = useRef(deepLink);
  const active = selected !== null && detail?.id === selected ? detail : undefined;
  const expired = active?.status === 'pending' && active.expiresAt <= now;
  const refresh = useCallback(() => {
    setRevision(v => v + 1);
    setNow(Date.now());
    refreshCount();
  }, [refreshCount]);

  const select = useCallback((id: string | null) => {
    if (savingRef.current || id !== null && id === selected) return;
    detailRequest.current?.abort();
    setError('');
    setConfirm(undefined);
    setDetail(undefined);
    setSelected(id);
    linked.current = null;
    const url = new URL(window.location.href);
    if (id === null) url.searchParams.delete('approval');
    else url.searchParams.set('approval', id);
    window.history.replaceState(null, '', url);
  }, [selected]);

  const filter = useCallback((patch: Partial<Filters>) => {
    if (savingRef.current) return;
    setFilters(current => ({ ...current, ...patch }));
    if (patch.q !== undefined) setKeyword(patch.q);
    select(null);
  }, [select]);

  useEffect(() => {
    if (keyword === filters.q) return;
    const timer = setTimeout(() => filter({ q: keyword }), 250);
    return () => clearTimeout(timer);
  }, [keyword, filters.q, filter, saving]);

  // Only an explicit navigation opens details on small screens. A bad deep link
  // stays on its own error, and a resolved item stays selected until dismissed.
  const first = list.list?.items[0]?.id;
  useEffect(() => {
    if (!mobile && selected === null && first) setSelected(first);
  }, [first, mobile, selected]);

  useEffect(() => {
    if (selected === null || saving) return;
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(selected)) {
      setError('审批单不存在或你无权查看');
      return;
    }
    const controller = new AbortController();
    detailRequest.current = controller;
    void request<{ approval: ApprovalDetail }>('/' + encodeURIComponent(selected), { signal: controller.signal })
      .then(({ approval }) => {
        if (controller.signal.aborted) return;
        if (approval.id !== selected) throw new Error('审批单不匹配');
        setError('');
        setDetail(approval);
        if (approval.status !== 'pending' || !approval.text) setConfirm(undefined);
        if (linked.current === selected) {
          linked.current = null;
          if (!['pending', 'notifying'].includes(approval.status)) setFilters(prev => ({ ...prev, view: 'history' }));
        }
      }).catch(err => {
        if (!controller.signal.aborted) {
          setError(err.message === '审批单不存在或你无权查看' ? err.message : '审批详情加载失败');
          setConfirm(undefined);
          setDetail(undefined);
        }
      });
    return () => controller.abort();
  }, [selected, revision, saving]);

  const closed = !!(pending && active && !['pending', 'notifying'].includes(active.status));
  useEffect(() => {
    if (closed) refresh();
  }, [closed, refresh]);
  useEffect(() => {
    if (active?.status !== 'pending') return;
    const timer = setTimeout(() => { setConfirm(undefined); refresh(); }, Math.max(1000, active.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [active?.id, active?.status, active?.expiresAt, refresh]);
  useEffect(() => {
    const poll = () => {
      if (!document.hidden && !savingRef.current) {
        setNow(Date.now());
        if (pending || active?.status === 'approved' || active?.status === 'notifying'
          || active?.status === 'sent' && (active.execution === 'running'
            || !['failed', 'cancelled', 'accepted'].includes(active.dispatch ?? ''))) {
          setRevision(v => v + 1);
        }
      }
    };
    const timer = setInterval(poll, 15_000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [pending, active?.status, active?.dispatch, active?.execution]);

  async function submit() {
    if (savingRef.current || !confirm || !active?.text || active.status !== 'pending' || expired) return;
    savingRef.current = true;
    detailRequest.current?.abort();
    setSaving(true);
    try {
      const result = await request<{ ok: boolean; approval: ApprovalDetail; error?: string }>(
        '/' + active.id + '/decision', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ decision: confirm }), signal: AbortSignal.timeout(20_000),
        });
      if (result.approval.id !== active.id) throw new Error('审批单不匹配');
      setDetail(result.approval);
      if (!result.ok) message.warning(result.error || '审批状态已变化');
      else message.success(confirm === 'approve' ? '已同意派单' : '已拒绝派单');
    } catch {
      setDetail(undefined);
      message.warning('未能确认提交结果，正在重新查询原审批单');
    } finally {
      savingRef.current = false;
      setSaving(false);
      setConfirm(undefined);
    }
  }
  return {
    list: list.list, load: list.load, more: list.more, listError: list.error, count, filters, filter, keyword, setKeyword, selected, select, active,
    error, confirm, setConfirm, saving, submit, expired, closed, now, refresh, mobile, pending,
  };
}
