'use client';

import { useVirtualizer } from '@tanstack/react-virtual';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { BranchesOutlined, CaretUpOutlined, ColumnHeightOutlined, FileOutlined, ReloadOutlined, VerticalAlignMiddleOutlined } from '@ant-design/icons';
import { unifiedMergeView } from '@codemirror/merge';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import CodeMirror from '@uiw/react-codemirror';
import { Alert, Button, Empty, Flex, Spin, Typography } from 'antd';
import type { GitRepositoryError } from '@/module/agents/git';
import { useTheme } from '@/theme/ThemeProvider';
import { radius, space, typography } from '@/theme/tokens';
import { getSemantic } from '@/theme/tokens';
import { fmtLocalTime } from '../lib/datetime';
import { withBase } from '../lib/basePath';
import { languageExtensionForPath } from '../lib/codeMirrorLanguage';

const { Text } = Typography;

export interface GitChangedFile {
  path: string;
  status: string;
  additions: number | null;
  deletions: number | null;
}

interface GitCommit {
  hash: string;
  shortHash: string;
  author: string;
  authoredAt: string;
  subject: string;
}

export interface GitRepository {
  name: string;
  workspacePath?: string;
  branch: string;
  ahead?: number | null;
  behind?: number | null;
  remoteSynced?: boolean | null;
  remoteSyncing?: boolean;
  files: GitChangedFile[];
  commits: GitCommit[];
}

export interface GitResponse {
  ok: boolean;
  repositories?: GitRepository[];
  repositoryErrors?: Array<GitRepositoryError & { workspacePath?: string }>;
  diff?: string;
  truncated?: boolean;
  error?: string;
}

interface GitCommitsResponse {
  ok: boolean;
  repo?: string;
  commits?: GitCommit[];
  error?: string;
}

interface GitRemoteStatusResponse {
  ok: boolean;
  repositories?: Array<Pick<GitRepository, 'name' | 'remoteSynced' | 'remoteSyncing'>>;
  error?: string;
}

interface FileDiffState {
  content: string;
  truncated: boolean;
  error?: string;
}

const COLLAPSED_FILE_HEIGHT = 37;
const EXPANDED_FILE_HEIGHT = 397;
const FILE_OVERSCAN = 3;
const MAX_CONCURRENT_DIFF_REQUESTS = 4;

function splitUnifiedDiff(content: string): { original: string; modified: string } {
  const original: string[] = [];
  const modified: string[] = [];
  let inHunk = false;

  for (const line of content.replace(/\n$/, '').split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      const originalStart = Number(hunk[1]);
      const modifiedStart = Number(hunk[2]);
      // Git only sends context around changes. Blank placeholders preserve the
      // source coordinates; CodeMirror collapses these unknown ranges below.
      while (original.length < originalStart - 1) original.push('');
      while (modified.length < modifiedStart - 1) modified.push('');
      inHunk = true;
    } else if (!inHunk || line === '\\ No newline at end of file') {
      continue;
    } else if (line.startsWith('+')) {
      modified.push(line.slice(1));
    } else if (line.startsWith('-')) {
      original.push(line.slice(1));
    } else {
      const text = line.startsWith(' ') ? line.slice(1) : line;
      original.push(text);
      modified.push(text);
    }
  }

  return { original: original.join('\n'), modified: modified.join('\n') };
}

function CodeDiff({ content, filePath, truncated }: { content: string; filePath: string; truncated: boolean }) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const [languageExtension, setLanguageExtension] = useState<Extension>([]);
  const documents = useMemo(() => splitUnifiedDiff(content), [content]);

  useEffect(() => {
    let cancelled = false;
    void languageExtensionForPath(filePath).then((extension) => {
      if (!cancelled) setLanguageExtension(extension);
    });
    return () => { cancelled = true; };
  }, [filePath]);

  const extensions = useMemo(() => [
    unifiedMergeView({
      original: documents.original,
      highlightChanges: true,
      gutter: true,
      syntaxHighlightDeletions: true,
      mergeControls: false,
      allowInlineDiffs: false,
      collapseUnchanged: { margin: 2, minSize: 4 },
    }),
    EditorView.theme({
      '&': { backgroundColor: s.bgBase, color: s.textPrimary },
      '.cm-scroller': { fontFamily: typography.fontFamilyCode },
      '.cm-gutters': { backgroundColor: s.bgBase, color: s.textTertiary, border: 'none' },
      '.cm-changedLine': { backgroundColor: `${s.colorSuccess}2b` },
      '.cm-deletedChunk': { backgroundColor: `${s.colorError}2b` },
      '.cm-changedText': { backgroundColor: `${s.colorSuccess}45` },
      '.cm-deletedText': { backgroundColor: `${s.colorError}45` },
      '.cm-changedLineGutter': { backgroundColor: `${s.colorSuccess} !important` },
      '.cm-deletedLineGutter': { backgroundColor: `${s.colorError} !important` },
      '.cm-line': { paddingInline: `${space[2]}px` },
    }),
    languageExtension,
  ], [documents.original, languageExtension, s]);

  return (
    <div style={{ overflow: 'auto', maxHeight: 360, background: s.bgBase, borderTop: `1px solid ${s.borderSecondary}` }}>
      {content && (documents.original || documents.modified) ? (
        <CodeMirror
          value={documents.modified}
          theme={mode === 'dark' ? 'dark' : 'light'}
          editable={false}
          extensions={extensions}
          basicSetup={{ lineNumbers: true, foldGutter: false, highlightActiveLine: false, highlightActiveLineGutter: false }}
          style={{ fontSize: typography.fontSize.xs }}
        />
      ) : <div style={{ padding: space[3] }}><Text type="secondary">该文件没有可展示的文本 diff。</Text></div>}
      {truncated ? <div style={{ padding: space[2], borderTop: `1px solid ${s.borderSecondary}` }}><Text type="secondary">Diff 较大，仅展示前 1 MiB。</Text></div> : null}
    </div>
  );
}

function ChangeCount({ value, kind }: { value: number | null; kind: 'add' | 'delete' }) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  return <Text style={{ color: kind === 'add' ? s.colorSuccess : s.colorError, fontSize: typography.fontSize.sm }}>{kind === 'add' ? '+' : '-'}{value ?? '–'}</Text>;
}

interface VirtualGitFileListProps {
  repo: GitRepository;
  scrollRef: RefObject<HTMLDivElement | null>;
  expandedFiles: Set<string>;
  diffs: Record<string, FileDiffState>;
  diffLoading: Set<string>;
  loadDiff: (repo: string, filePath: string) => Promise<void>;
  toggleFile: (repo: string, filePath: string) => void;
}

function VirtualGitFileList({ repo, scrollRef, expandedFiles, diffs, diffLoading, loadDiff, toggleFile }: VirtualGitFileListProps) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const listRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);

  const virtualizer = useVirtualizer({
    count: repo.files.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => `${repo.name}\0${repo.files[index].path}`,
    estimateSize: (index) => expandedFiles.has(`${repo.name}\0${repo.files[index].path}`)
      ? EXPANDED_FILE_HEIGHT
      : COLLAPSED_FILE_HEIGHT,
    overscan: FILE_OVERSCAN,
    scrollMargin,
  });

  useLayoutEffect(() => {
    const list = listRef.current;
    const scrollElement = scrollRef.current;
    if (!list || !scrollElement) return;
    const nextMargin = scrollElement.scrollTop + list.getBoundingClientRect().top - scrollElement.getBoundingClientRect().top;
    setScrollMargin((current) => Math.abs(current - nextMargin) < 0.5 ? current : nextMargin);
  });

  useLayoutEffect(() => {
    virtualizer.measure();
  }, [expandedFiles, virtualizer]);

  const virtualItems = virtualizer.getVirtualItems();
  const visibleExpandedFiles = virtualItems
    .map((item) => repo.files[item.index])
    .filter((file) => expandedFiles.has(`${repo.name}\0${file.path}`));
  const visibleExpandedKey = visibleExpandedFiles.map((file) => file.path).join('\0');

  useEffect(() => {
    for (const file of visibleExpandedFiles) void loadDiff(repo.name, file.path);
  }, [loadDiff, repo.name, visibleExpandedKey]);

  return (
    <div ref={listRef} style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
      {virtualItems.map((virtualItem) => {
        const file = repo.files[virtualItem.index];
        const key = `${repo.name}\0${file.path}`;
        const expanded = expandedFiles.has(key);
        const fileDiff = diffs[key];
        return (
          <div
            key={key}
            ref={virtualizer.measureElement}
            data-index={virtualItem.index}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              borderTop: `1px solid ${s.borderSecondary}`,
              transform: `translateY(${virtualItem.start - scrollMargin}px)`,
            }}
          >
            <button
              type="button"
              onClick={() => toggleFile(repo.name, file.path)}
              style={{ width: '100%', border: 0, background: expanded ? s.bgActive : 'transparent', color: s.textPrimary, padding: `${space[2]}px ${space[3]}px`, cursor: 'pointer', textAlign: 'left' }}
            >
              <Flex align="center" gap={space[2]}>
                <CaretUpOutlined style={{ fontSize: 10, transform: expanded ? 'rotate(180deg)' : 'rotate(90deg)' }} />
                <FileOutlined style={{ color: s.textTertiary }} />
                <Text ellipsis title={file.path} style={{ flex: 1, minWidth: 0, fontFamily: typography.fontFamilyCode, fontSize: typography.fontSize.sm }}>{file.path}</Text>
                <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>{file.status}</Text>
                <ChangeCount value={file.additions} kind="add" />
                <ChangeCount value={file.deletions} kind="delete" />
              </Flex>
            </button>
            {expanded ? diffLoading.has(key) || !fileDiff ? <Flex align="center" justify="center" style={{ height: 360 }}><Spin size="small" /></Flex> : fileDiff.error ? <div style={{ padding: space[3] }}><Text type="danger">{fileDiff.error}</Text></div> : <CodeDiff content={fileDiff.content} filePath={file.path} truncated={fileDiff.truncated} /> : null}
          </div>
        );
      })}
    </div>
  );
}

export function TaskGit({ taskId, scrollRef }: { taskId: string; scrollRef: RefObject<HTMLDivElement | null> }) {
  const { mode } = useTheme();
  const s = getSemantic(mode);
  const [repositories, setRepositories] = useState<GitRepository[]>([]);
  const [repositoryErrors, setRepositoryErrors] = useState<NonNullable<GitResponse['repositoryErrors']>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedFiles, setExpandedFiles] = useState<Set<string>>(new Set());
  const [diffs, setDiffs] = useState<Record<string, FileDiffState>>({});
  const [diffLoading, setDiffLoading] = useState<Set<string>>(new Set());
  const [collapsedRepositories, setCollapsedRepositories] = useState<Set<string>>(new Set());
  const [expandedCommits, setExpandedCommits] = useState<Set<string>>(new Set());
  const [commitsByRepository, setCommitsByRepository] = useState<Record<string, GitCommit[]>>({});
  const [commitLoading, setCommitLoading] = useState<Set<string>>(new Set());
  const [commitErrors, setCommitErrors] = useState<Record<string, string>>({});
  const diffRequestSequenceRef = useRef(0);
  const diffRequestRef = useRef<Record<string, number>>({});
  const diffsRef = useRef<Record<string, FileDiffState>>({});
  const diffLoadingRef = useRef<Set<string>>(new Set());
  const activeDiffRequestsRef = useRef(0);
  const diffRequestQueueRef = useRef<Array<() => void>>([]);
  const commitRequestRef = useRef<Record<string, number>>({});
  const summaryRequestRef = useRef(0);
  const remotePollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const remotePollRequestRef = useRef(0);

  const load = useCallback(async (refreshRemote: boolean, showLoading: boolean): Promise<boolean | null> => {
    const requestId = summaryRequestRef.current + 1;
    summaryRequestRef.current = requestId;
    if (showLoading) setLoading(true);
    setError(null);
    try {
      const suffix = refreshRemote ? '' : '?refreshRemote=0';
      const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/git${suffix}`), { cache: 'no-store' });
      const body = await response.json() as GitResponse;
      if (!response.ok || !body.ok) throw new Error(body.error || 'Git 状态加载失败');
      if (summaryRequestRef.current !== requestId) return null;
      setRepositories(body.repositories ?? []);
      setRepositoryErrors(body.repositoryErrors ?? []);
      return body.repositories?.some((repo) => repo.remoteSyncing === true) ?? false;
    } catch (loadError) {
      if (summaryRequestRef.current === requestId) setError(loadError instanceof Error ? loadError.message : String(loadError));
      return null;
    } finally {
      if (showLoading && summaryRequestRef.current === requestId) setLoading(false);
    }
  }, [taskId]);

  const loadAndPoll = useCallback(async () => {
    if (remotePollTimerRef.current) clearTimeout(remotePollTimerRef.current);
    const pollRequestId = remotePollRequestRef.current + 1;
    remotePollRequestRef.current = pollRequestId;
    const syncing = await load(true, true);
    if (!syncing || remotePollRequestRef.current !== pollRequestId) return;
    const poll = async () => {
      try {
        const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/git?operation=remote-status`), { cache: 'no-store' });
        const body = await response.json() as GitRemoteStatusResponse;
        if (!response.ok || !body.ok) throw new Error(body.error || 'Git 远端状态加载失败');
        if (remotePollRequestRef.current !== pollRequestId) return;
        if (body.repositories?.some((repo) => repo.remoteSyncing === true)) {
          remotePollTimerRef.current = setTimeout(() => void poll(), 300);
          return;
        }
        await load(false, false);
      } catch (pollError) {
        if (remotePollRequestRef.current === pollRequestId) {
          setError(pollError instanceof Error ? pollError.message : String(pollError));
        }
      }
    };
    remotePollTimerRef.current = setTimeout(() => void poll(), 300);
  }, [load, taskId]);

  useEffect(() => {
    diffsRef.current = {};
    diffLoadingRef.current = new Set();
    setExpandedFiles(new Set());
    setDiffs({});
    setDiffLoading(new Set());
    void loadAndPoll();
    return () => {
      summaryRequestRef.current += 1;
      remotePollRequestRef.current += 1;
      diffRequestRef.current = {};
      diffLoadingRef.current = new Set();
      diffRequestQueueRef.current = [];
      if (remotePollTimerRef.current) clearTimeout(remotePollTimerRef.current);
    };
  }, [loadAndPoll]);

  const acquireDiffRequestSlot = useCallback(() => new Promise<void>((resolve) => {
    if (activeDiffRequestsRef.current < MAX_CONCURRENT_DIFF_REQUESTS) {
      activeDiffRequestsRef.current += 1;
      resolve();
      return;
    }
    diffRequestQueueRef.current.push(() => {
      activeDiffRequestsRef.current += 1;
      resolve();
    });
  }), []);

  const releaseDiffRequestSlot = useCallback(() => {
    activeDiffRequestsRef.current = Math.max(0, activeDiffRequestsRef.current - 1);
    const next = diffRequestQueueRef.current.shift();
    if (next) next();
  }, []);

  const loadDiff = useCallback(async (repo: string, filePath: string) => {
    const key = `${repo}\0${filePath}`;
    if (diffsRef.current[key] || diffLoadingRef.current.has(key)) return;
    const requestId = diffRequestSequenceRef.current + 1;
    diffRequestSequenceRef.current = requestId;
    diffRequestRef.current[key] = requestId;
    diffLoadingRef.current = new Set(diffLoadingRef.current).add(key);
    setDiffLoading(new Set(diffLoadingRef.current));
    let acquiredSlot = false;
    try {
      await acquireDiffRequestSlot();
      acquiredSlot = true;
      if (diffRequestRef.current[key] !== requestId) return;
      const params = new URLSearchParams({ operation: 'diff', repo, path: filePath });
      const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/git?${params}`), { cache: 'no-store' });
      const body = await response.json() as GitResponse;
      if (!response.ok || !body.ok) throw new Error(body.error || 'Diff 加载失败');
      if (diffRequestRef.current[key] === requestId) {
        const next = { ...diffsRef.current, [key]: { content: body.diff ?? '', truncated: body.truncated === true } };
        diffsRef.current = next;
        setDiffs(next);
      }
    } catch (diffError) {
      if (diffRequestRef.current[key] === requestId) {
        const next = { ...diffsRef.current, [key]: { content: '', truncated: false, error: diffError instanceof Error ? diffError.message : String(diffError) } };
        diffsRef.current = next;
        setDiffs(next);
      }
    } finally {
      if (acquiredSlot) releaseDiffRequestSlot();
      if (diffRequestRef.current[key] === requestId) {
        diffLoadingRef.current = new Set(diffLoadingRef.current);
        diffLoadingRef.current.delete(key);
        setDiffLoading(new Set(diffLoadingRef.current));
      }
    }
  }, [acquireDiffRequestSlot, releaseDiffRequestSlot, taskId]);

  const toggleFile = useCallback((repo: string, filePath: string) => {
    const key = `${repo}\0${filePath}`;
    setExpandedFiles((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else {
        next.add(key);
        void loadDiff(repo, filePath);
      }
      return next;
    });
  }, [loadDiff]);

  const toggleAllFiles = useCallback((repo: GitRepository) => {
    const files = repo.files.map((file) => ({ ...file, key: `${repo.name}\0${file.path}` }));
    const shouldCollapse = files.length > 0 && files.every((file) => expandedFiles.has(file.key));
    setExpandedFiles((current) => {
      const next = new Set(current);
      for (const file of files) {
        if (shouldCollapse) next.delete(file.key);
        else next.add(file.key);
      }
      return next;
    });
  }, [expandedFiles]);

  const toggleRepository = useCallback((repo: string) => {
    setCollapsedRepositories((current) => {
      const next = new Set(current);
      if (next.has(repo)) next.delete(repo);
      else next.add(repo);
      return next;
    });
  }, []);

  const toggleCommits = useCallback(async (repo: string) => {
    if (expandedCommits.has(repo)) {
      setExpandedCommits((current) => {
        const next = new Set(current);
        next.delete(repo);
        return next;
      });
      return;
    }

    setExpandedCommits((current) => new Set(current).add(repo));
    setCommitLoading((current) => new Set(current).add(repo));
    setCommitErrors((current) => {
      const next = { ...current };
      delete next[repo];
      return next;
    });
    const requestId = (commitRequestRef.current[repo] ?? 0) + 1;
    commitRequestRef.current[repo] = requestId;
    try {
      const params = new URLSearchParams({ operation: 'commits', repo });
      const response = await fetch(withBase(`/api/tasks/${encodeURIComponent(taskId)}/git?${params}`), { cache: 'no-store' });
      const body = await response.json() as GitCommitsResponse;
      if (!response.ok || !body.ok) throw new Error(body.error || '最近提交加载失败');
      if (commitRequestRef.current[repo] === requestId) {
        setCommitsByRepository((current) => ({ ...current, [repo]: body.commits ?? [] }));
      }
    } catch (commitError) {
      if (commitRequestRef.current[repo] === requestId) {
        setCommitErrors((current) => ({ ...current, [repo]: commitError instanceof Error ? commitError.message : String(commitError) }));
      }
    } finally {
      if (commitRequestRef.current[repo] === requestId) {
        setCommitLoading((current) => {
          const next = new Set(current);
          next.delete(repo);
          return next;
        });
      }
    }
  }, [expandedCommits, taskId]);

  const hasRepositoryResults = repositories.length > 0 || repositoryErrors.length > 0;
  if (loading && !hasRepositoryResults) return <Flex justify="center" style={{ padding: space[6] }}><Spin /></Flex>;
  if (error && !hasRepositoryResults) return <Empty description={error} image={Empty.PRESENTED_IMAGE_SIMPLE}><Button size="small" onClick={() => void loadAndPoll()}>重试</Button></Empty>;

  const allRepositoriesCollapsed = repositories.length > 0 && repositories.every((repo) => collapsedRepositories.has(repo.name));

  return (
    <Flex vertical gap={space[4]} style={{ padding: `0 ${space[3]}px ${space[4]}px` }}>
      <Flex justify="flex-end" gap={space[1]}>
        {repositories.length > 0 ? <Button
          type="text"
          size="small"
          icon={allRepositoriesCollapsed ? <ColumnHeightOutlined /> : <VerticalAlignMiddleOutlined />}
          onClick={() => setCollapsedRepositories(allRepositoriesCollapsed ? new Set() : new Set(repositories.map((repo) => repo.name)))}
        >
          {allRepositoriesCollapsed ? '全部展开' : '全部收起'}
        </Button> : null}
        <Button type="text" size="small" icon={<ReloadOutlined spin={loading} />} onClick={() => void loadAndPoll()}>刷新</Button>
      </Flex>
      {error ? <Alert type="error" showIcon title={error} /> : null}
      {repositoryErrors.map((repo) => (
        <Alert
          key={repo.name}
          type="warning"
          showIcon
          title={`${repo.name} · 仓库不可用`}
          description={repo.workspacePath && repo.workspacePath !== repo.name
            ? <><Text code>{repo.workspacePath}</Text> {repo.error}</>
            : repo.error}
        />
      ))}
      {repositories.map((repo) => {
        const repositoryCollapsed = collapsedRepositories.has(repo.name);
        const commitsExpanded = expandedCommits.has(repo.name);
        const commits = commitsByRepository[repo.name] ?? [];
        const allFilesExpanded = repo.files.length > 0 && repo.files.every((file) => expandedFiles.has(`${repo.name}\0${file.path}`));
        return (
        <section key={repo.name} style={{ border: `1px solid ${s.border}`, borderRadius: radius.md, overflow: 'hidden', background: s.bgContainer }}>
          <button
            type="button"
            onClick={() => toggleRepository(repo.name)}
            style={{ display: 'block', width: '100%', padding: `${space[3]}px`, border: 0, background: 'transparent', cursor: 'pointer', textAlign: 'left' }}
          >
            <Flex align="center" gap={space[2]}>
              <CaretUpOutlined style={{ color: s.textTertiary, fontSize: 10, transform: repositoryCollapsed ? 'rotate(90deg)' : 'rotate(180deg)' }} />
              <Text strong ellipsis title={repo.name}>{repo.name}</Text>
              <Text type="secondary" ellipsis title={repo.workspacePath} style={{ minWidth: 0, fontFamily: typography.fontFamilyCode, fontSize: typography.fontSize.xs }}>{repo.workspacePath}</Text>
            </Flex>
          </button>
          {repositoryCollapsed ? null : <>
          <Flex vertical gap={space[1]} style={{ padding: `0 ${space[3]}px ${space[3]}px` }}>
            <Flex align="center" gap={space[2]}>
              <Flex align="center" gap={space[1]} style={{ minWidth: 0 }}>
                <BranchesOutlined style={{ color: s.textTertiary }} />
                <Text code ellipsis title={repo.branch}>{repo.branch}</Text>
              </Flex>
              {repo.ahead != null && repo.behind != null ? (
                <Text
                  type={repo.remoteSynced === false ? 'warning' : 'secondary'}
                  title={repo.remoteSyncing === true
                    ? '远端正在后台同步，提交数基于本地缓存'
                    : repo.remoteSynced === false
                      ? '上次远端同步失败，提交数基于本地缓存，可能已过期'
                      : repo.remoteSynced === true
                      ? '相对于最近一次成功同步的远端提交数'
                      : '提交数基于本地缓存'}
                  style={{ flex: 'none', fontSize: typography.fontSize.xs }}
                >
                  {repo.ahead} ↑&nbsp;&nbsp;{repo.behind} ↓
                </Text>
              ) : null}
            </Flex>
          </Flex>

          <div style={{ borderTop: `1px solid ${s.borderSecondary}` }}>
            <Flex align="center" justify="space-between" style={{ padding: `${space[1]}px ${space[3]}px` }}>
              <Text strong style={{ fontSize: typography.fontSize.sm }}>变更文件 · {repo.files.length}</Text>
              {repo.files.length > 0 ? (
                <Button type="text" size="small" icon={allFilesExpanded ? <VerticalAlignMiddleOutlined /> : <ColumnHeightOutlined />} onClick={() => toggleAllFiles(repo)}>
                  {allFilesExpanded ? '全部收起' : '全部展开'}
                </Button>
              ) : null}
            </Flex>
            {repo.files.length === 0
              ? <Text type="secondary" style={{ display: 'block', padding: `0 ${space[3]}px ${space[3]}px` }}>工作区干净</Text>
              : <VirtualGitFileList repo={repo} scrollRef={scrollRef} expandedFiles={expandedFiles} diffs={diffs} diffLoading={diffLoading} loadDiff={loadDiff} toggleFile={toggleFile} />}
          </div>

          <div style={{ borderTop: `1px solid ${s.borderSecondary}` }}>
            <button
              type="button"
              onClick={() => void toggleCommits(repo.name)}
              style={{ width: '100%', padding: `${space[2]}px ${space[3]}px`, border: 0, background: 'transparent', cursor: 'pointer', textAlign: 'left' }}
            >
              <Flex align="center" gap={space[2]}>
                <CaretUpOutlined style={{ color: s.textTertiary, fontSize: 10, transform: commitsExpanded ? 'rotate(180deg)' : 'rotate(90deg)' }} />
                <Text strong style={{ fontSize: typography.fontSize.sm }}>最近提交</Text>
              </Flex>
            </button>
            {commitsExpanded ? <div style={{ padding: `0 ${space[3]}px ${space[3]}px` }}>
            {commitLoading.has(repo.name) ? <Flex justify="center" style={{ padding: space[3] }}><Spin size="small" /></Flex> : commitErrors[repo.name] ? <Text type="danger">{commitErrors[repo.name]}</Text> : commits.length === 0 ? <Text type="secondary">暂无提交</Text> : commits.map((commit) => (
              <Flex key={commit.hash} vertical gap={space[1]} style={{ padding: `${space[2]}px 0`, borderTop: `1px solid ${s.borderSecondary}` }}>
                <Text ellipsis title={commit.subject}>{commit.subject}</Text>
                <Flex gap={space[2]} wrap="wrap">
                  <Text code>{commit.shortHash}</Text>
                  <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>{commit.author}</Text>
                  <Text type="secondary" style={{ fontSize: typography.fontSize.xs }}>{fmtLocalTime(commit.authoredAt)}</Text>
                </Flex>
              </Flex>
            ))}
            </div> : null}
          </div>
          </>}
        </section>
      );})}
      {!hasRepositoryResults ? <Empty description="任务中暂无仓库" image={Empty.PRESENTED_IMAGE_SIMPLE} /> : null}
    </Flex>
  );
}
