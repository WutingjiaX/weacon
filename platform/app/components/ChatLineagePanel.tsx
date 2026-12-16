'use client';

import '@xyflow/react/dist/style.css';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AimOutlined, ExpandOutlined, LockOutlined, MinusOutlined, PlusOutlined } from '@ant-design/icons';
import { Alert, Button, Flex, Spin, Tag, Typography } from 'antd';
import dagre from '@dagrejs/dagre';
import {
  Background, BaseEdge, getViewportForBounds, Handle, MarkerType, Panel, Position, ReactFlow, useReactFlow,
  type Edge, type EdgeProps, type Node, type NodeOrigin, type NodeProps, type ReactFlowInstance,
} from '@xyflow/react';
import type { ChatLineageNode, ChatLineageResponse } from '@/module/tasks/chat-lineage';
import { providerLabel } from '@/module/tasks/providers';
import { useTheme } from '@/theme/ThemeProvider';
import { motion, space, typography } from '@/theme/tokens';
import { withBase } from '../lib/basePath';
import { useKeyedPollingRefresh } from '../lib/useKeyedPollingRefresh';
import { ChatRunStateIndicator } from './ChatRunStateIndicator';
import styles from './ChatLineagePanel.module.css';

const nodeWidth = 208;
const nodeHeight = 84;
const nodeOrigin: NodeOrigin = [0.5, 0.5];
const minZoom = 0.12;
const edgeLabels: ReadonlyMap<string, string> = new Map([
  ['message', '发送消息'],
  ['cli_create', 'CLI 创建'],
  ['agent_mention', '@ Agent'],
  ['agent_workspace_mention', 'Agent 派发'],
  ['subagent_dispatch', 'Subagent 派发'],
]);

type OpenChat = (node: ChatLineageNode) => void;

type LineageNode = Node<{
  chat: ChatLineageResponse['nodes'][number];
  current: boolean;
  root: boolean;
  showTaskName: boolean;
  onOpenChat: OpenChat;
}, 'chatLineage'>;

function ChatLineageNodeCard({ data }: NodeProps<LineageNode>) {
  const { chat, current, root, showTaskName, onOpenChat } = data;
  const flow = useReactFlow<LineageNode, Edge>();
  if (chat.restricted) {
    return (
      <div className={styles.node} style={{ width: nodeWidth, height: nodeHeight }}>
        <Handle className={styles.handle} type="target" position={Position.Top} isConnectable={false} />
        <div className={styles.restricted}>
          <span><LockOutlined /> 受限对话</span>
          <span className={styles.nodeMeta}>仅显示调用关系</span>
        </div>
        <Handle className={styles.handle} type="source" position={Position.Bottom} isConnectable={false} />
      </div>
    );
  }
  const title = chat.title?.trim() || '未命名对话';
  const summary = showTaskName ? `${providerLabel(chat.provider)} · ${chat.taskName}` : providerLabel(chat.provider);

  return (
    <div className={styles.node} style={{ width: nodeWidth, height: nodeHeight }}>
      <Handle className={styles.handle} type="target" position={Position.Top} isConnectable={false} />
      <button
        type="button"
        className={`weacon-select-card nopan nodrag ${styles.nodeButton}`}
        aria-current={current ? 'true' : undefined}
        data-chat-id={chat.chatId}
        onFocus={({ currentTarget }) => {
          if (!currentTarget.matches(':focus-visible')) return;
          const canvas = currentTarget.closest('[data-chat-lineage-canvas]')?.getBoundingClientRect();
          if (!canvas) return;
          const card = currentTarget.getBoundingClientRect();
          if (card.left < canvas.left || card.right > canvas.right || card.top < canvas.top || card.bottom > canvas.bottom) {
            centerOnChat(flow, chat.chatId, 0);
          }
        }}
        onClick={() => onOpenChat(chat)}
      >
        <span className={styles.nodeHeading}>
          <strong className={styles.ellipsis} title={title}>{title}</strong>
          {(current || root) && <Tag className={styles.nodeTag}>{current ? '当前对话' : '根 Chat'}</Tag>}
        </span>
        <span className={`${styles.nodeMeta} ${styles.ellipsis}`} title={summary}>{summary}</span>
        <span className={styles.nodeHeading}>
          <span className={`${styles.nodeMeta} ${styles.ellipsis}`} title={chat.devboxOwnerName || undefined}>
            DevBox 机主 · {chat.devboxOwnerName || '未知'}
          </span>
          <ChatRunStateIndicator state={chat.runState} />
        </span>
      </button>
      <Handle className={styles.handle} type="source" position={Position.Bottom} isConnectable={false} />
    </div>
  );
}

const nodeTypes = { chatLineage: ChatLineageNodeCard };

type EdgeRoute = { path: string; labelX: number; labelY: number };

function LineageEdge({ data, style, markerEnd, label, labelStyle, labelBgStyle, labelBgPadding }: EdgeProps<Edge<EdgeRoute>>) {
  if (!data) return null;
  return <BaseEdge {...data} style={style} markerEnd={markerEnd} label={label}
    labelStyle={labelStyle} labelBgStyle={labelBgStyle} labelBgPadding={labelBgPadding} />;
}

const edgeTypes = { lineage: LineageEdge };

function layoutLineage({ nodes, edges }: ChatLineageResponse) {
  // Dagre routes each direction and kind separately, including return paths
  // around intermediate cards. Reserve label space independently of live counts.
  const graph = new dagre.graphlib.Graph({ multigraph: true });
  graph.setGraph({ rankdir: 'TB', nodesep: space[7], edgesep: space[5], ranksep: space[10] });
  for (const chat of nodes) graph.setNode(chat.chatId, { width: nodeWidth, height: nodeHeight });
  const keys = edges.map(({ sourceChatId: v, targetChatId: w, kind }) => {
    const key = { v, w, name: kind };
    graph.setEdge(key, { width: 92, height: space[5], labelpos: 'c' });
    return key;
  });
  // Preserve sibling order in creation-only trees and bound crossing reduction on dense graphs.
  dagre.layout(graph, { disableOptimalOrderHeuristic: edges.length > 100 || !edges.some(e => e.kind === 'message') });
  const positions: Node[] = nodes.map(({ chatId }) => {
    const { x, y } = graph.node(chatId);
    return { id: chatId, position: { x, y }, initialWidth: nodeWidth, initialHeight: nodeHeight, data: {} };
  });
  const routes: EdgeRoute[] = keys.map(key => {
    const { points, x, y } = graph.edge(key) as dagre.GraphEdge;
    return { path: 'M' + points.map(point => `${point.x},${point.y}`).join(' L'), labelX: x, labelY: y };
  });
  const { width, height } = graph.graph();
  return { positions, routes, bounds: { x: 0, y: 0, width: width!, height: height! } };
}

type LineageLayout = ReturnType<typeof layoutLineage>;

function hasSameLayout(previous: ChatLineageResponse, next: ChatLineageResponse): boolean {
  return previous.nodes.length === next.nodes.length && previous.edges.length === next.edges.length
    && previous.nodes.every((node, index) => node.chatId === next.nodes[index].chatId)
    && previous.edges.every((edge, index) => {
      const nextEdge = next.edges[index];
      return edge.sourceChatId === nextEdge.sourceChatId && edge.targetChatId === nextEdge.targetChatId && edge.kind === nextEdge.kind;
    });
}

// Prepare both visual states once per snapshot. A click only swaps the affected
// node/edge references. React Flow keeps the other elements and their positions.
function prepareLineage(lineage: ChatLineageResponse, layout: LineageLayout, onOpenChat: OpenChat) {
  const chats = new Map(lineage.nodes.map((chat) => [chat.chatId, chat]));
  const parents = new Map<string, string[]>();
  for (const { sourceChatId, targetChatId } of lineage.edges) {
    const incoming = parents.get(targetChatId) ?? [];
    incoming.push(sourceChatId);
    parents.set(targetChatId, incoming);
  }
  const roots = lineage.nodes.filter(chat => !parents.has(chat.chatId));
  const nodes = layout.positions.map((position, index) => {
    const chat = lineage.nodes[index];
    const incoming = parents.get(chat.chatId) ?? [];
    const node: LineageNode = {
      ...position,
      type: 'chatLineage',
      data: {
        chat, current: false, root: roots.length === 1 && roots[0] === chat,
        showTaskName: !chat.restricted, onOpenChat,
      },
    };
    const sameTaskParents = !chat.restricted && incoming.every(id => {
      const parent = chats.get(id);
      return parent && !parent.restricted && parent.taskId === chat.taskId;
    });
    const sameTask = sameTaskParents ? { ...node, data: { ...node.data, showTaskName: false } } : node;
    return { node, sameTask };
  });
  const edges = lineage.edges.map(({ sourceChatId, targetChatId, kind, messageCount }, index) => {
    const label = edgeLabels.get(kind) ?? '创建对话';
    const edge: Edge = {
      id: `${sourceChatId}:${targetChatId}:${kind}`,
      type: 'lineage',
      data: layout.routes[index],
      source: sourceChatId,
      target: targetChatId,
      label: messageCount && messageCount > 1 ? `${label} × ${messageCount}` : label,
      labelStyle: { fill: 'var(--bx-text-secondary)', fontSize: typography.fontSize.xs },
      labelBgStyle: { fill: 'var(--bx-bg-subtle)' },
      labelBgPadding: [space[1], space[1]],
    };
    const styled = (color: string, strokeWidth: number): Edge => ({
      ...edge,
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 14, height: 14 },
      style: { stroke: color, strokeWidth, strokeDasharray: kind === 'message' ? '5 4' : undefined, strokeLinejoin: 'round' },
    });
    return { normal: styled('var(--bx-text-tertiary)', 1.3), active: styled('var(--bx-color-accent)', 1.8) };
  });

  return (currentChatId: string, runState?: ChatLineageNode['runState']) => {
    const current = chats.get(currentChatId);
    const currentTaskId = current?.restricted ? undefined : current?.taskId;
    // Set iteration visits newly added ancestors once, even with reciprocal calls.
    const upstream = new Set([currentChatId]);
    for (const id of upstream) {
      for (const parent of parents.get(id) ?? []) upstream.add(parent);
    }
    return {
      nodes: nodes.map(({ node, sameTask }) => {
        const { chat } = node.data;
        if (chat.restricted || chat.taskId !== currentTaskId) return node;
        if (chat.chatId !== currentChatId) return sameTask;
        return {
          ...sameTask,
          data: { ...sameTask.data, current: true, chat: runState ? { ...chat, runState } : chat },
        };
      }),
      edges: edges.map(({ normal, active }) => upstream.has(normal.target) ? active : normal),
    };
  };
}

function viewportAnimation() {
  return { duration: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : motion.duration.base };
}

function centerOnChat(flow: ReactFlowInstance<LineageNode, Edge>, chatId: string, duration: number) {
  const node = flow.getNode(chatId);
  if (!node) return;
  void flow.setCenter(node.position.x, node.position.y, { duration, zoom: Math.max(flow.getZoom(), 0.88) });
}

function ChatLineageCanvas({ lineage, layout, currentChatId, currentRunState, onOpenChat }: {
  lineage: ChatLineageResponse;
  layout: LineageLayout;
  currentChatId: string;
  currentRunState?: ChatLineageNode['runState'];
  onOpenChat: OpenChat;
}) {
  const { mode } = useTheme();
  const [flow, setFlow] = useState<ReactFlowInstance<LineageNode, Edge> | null>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const viewportTouched = useRef(false);
  const selectedId = useRef(currentChatId);
  useLayoutEffect(() => { selectedId.current = currentChatId; }, [currentChatId]);
  // The navigation callback closes over the latest route query.
  const openRef = useRef(onOpenChat);
  useLayoutEffect(() => { openRef.current = onOpenChat; }, [onOpenChat]);
  const select = useMemo(() => prepareLineage(lineage, layout, (node) => openRef.current(node)), [lineage, layout]);
  const { nodes, edges } = useMemo(() => select(currentChatId, currentRunState), [select, currentChatId, currentRunState]);
  const { bounds } = layout;

  function controlViewport(operation: (instance: ReactFlowInstance<LineageNode, Edge>) => void) {
    if (!flow) return;
    viewportTouched.current = true;
    operation(flow);
  }

  const fitLineage = useCallback((instance: ReactFlowInstance<LineageNode, Edge>, duration: number) => {
    const canvas = canvasRef.current;
    if (!canvas?.clientWidth || !canvas.clientHeight) return;
    const view = getViewportForBounds(bounds, canvas.clientWidth, canvas.clientHeight, minZoom, 1, 0.12);
    // Start near the current card when a full overview would make every label
    // unreadable. The explicit fit button always requests the whole graph.
    if (!viewportTouched.current && view.zoom < 0.65) {
      const card = instance.getNode(selectedId.current);
      if (card) {
        view.zoom = 0.88;
        const offset = (size: number, extent: number, center: number) => {
          const spare = size - extent * view.zoom;
          if (spare >= 0) return spare / 2;
          return Math.min(space[4], Math.max(spare - space[4], size / 2 - center * view.zoom));
        };
        view.x = offset(canvas.clientWidth, bounds.width, card.position.x);
        view.y = offset(canvas.clientHeight, bounds.height, card.position.y);
      }
    }
    void instance.setViewport(view, { duration });
  }, [bounds]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !flow) return;
    // Follow the opening drawer until the user takes control of the viewport.
    const fit = () => { if (!viewportTouched.current) fitLineage(flow, 0); };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [fitLineage, flow]);

  return (
    <Flex vertical gap={space[3]} className={styles.panel}>
      <Flex align="center" justify="space-between" gap={space[2]}>
        <Typography.Text strong>对话调用关系</Typography.Text>
        <Button size="small" aria-label="定位当前" icon={<AimOutlined />} disabled={!flow}
          onClick={() => controlViewport((instance) => centerOnChat(instance, currentChatId, viewportAnimation().duration))}>
          定位当前
        </Button>
      </Flex>
      {lineage.truncated && <Alert type="info" showIcon title="调用链较大，仅展示部分关联对话和连线。" />}
      {!lineage.truncated && edges.length === 0 && <Typography.Text type="secondary">暂无关联对话</Typography.Text>}
      <div ref={canvasRef} className={styles.canvas} role="region" aria-label="Chat 调用链流程" data-chat-lineage-canvas
        onFocusCapture={(event) => { if (event.target.matches(':focus-visible')) viewportTouched.current = true; }}>
        <ReactFlow<LineageNode, Edge>
          nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} nodeOrigin={nodeOrigin}
          onInit={setFlow} minZoom={minZoom} maxZoom={1.65}
          colorMode={mode} nodesDraggable={false} nodesConnectable={false} nodesFocusable={false}
          edgesFocusable={false} elementsSelectable={false} deleteKeyCode={null}
          onMoveStart={(event) => { if (event) viewportTouched.current = true; }}
        >
          <Background gap={space[4]} size={1} color="var(--bx-border-strong)" />
          <Panel position="bottom-left">
            <Flex gap={space[1]}>
              <Button aria-label="放大" title="放大" icon={<PlusOutlined />} disabled={!flow}
                onClick={() => controlViewport((instance) => { void instance.zoomIn(viewportAnimation()); })} />
              <Button aria-label="缩小" title="缩小" icon={<MinusOutlined />} disabled={!flow}
                onClick={() => controlViewport((instance) => { void instance.zoomOut(viewportAnimation()); })} />
              <Button aria-label="适应画布" title="适应画布" icon={<ExpandOutlined />} disabled={!flow}
                onClick={() => controlViewport((instance) => fitLineage(instance, viewportAnimation().duration))} />
            </Flex>
          </Panel>
        </ReactFlow>
      </div>
    </Flex>
  );
}

type RequestState = { chatId: string; attempt: number } & (
  { status: 'ready'; lineage: ChatLineageResponse; layout: LineageLayout } | { status: 'error'; message: string }
);

export function ChatLineagePanel({ chatId, currentRunState, onOpenChat, onNodesChange }: {
  chatId: string;
  currentRunState?: ChatLineageNode['runState'];
  onOpenChat: OpenChat;
  onNodesChange: (nodes: readonly ChatLineageNode[] | null) => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [request, setRequest] = useState<RequestState | null>(null);
  // Only a real, authorized node may reuse the entry Chat's graph. Keep polling
  // that entry on its existing schedule, even when the selected Task changes.
  const result = request?.status === 'ready' && request.lineage.nodes.some((node) => !node.restricted && node.chatId === chatId)
    ? request : null;
  const entryChatId = result?.chatId ?? chatId;
  const error = request?.status === 'error' && request.chatId === chatId && request.attempt === attempt ? request.message : null;

  useLayoutEffect(() => {
    if (!result) return;
    onNodesChange(result.lineage.nodes.filter((node): node is ChatLineageNode => !node.restricted));
    return () => onNodesChange(null);
  }, [result, onNodesChange]);

  const refresh = useKeyedPollingRefresh(error ? [] : [entryChatId], async (entryId, signal) => {
    if (document.visibilityState === 'hidden') return;
    const scope = { chatId: entryId, attempt };
    try {
      const response = await fetch(withBase(`/api/tasks/chat/${encodeURIComponent(entryId)}/lineage?v=3`), { cache: 'no-store', signal });
      const body = await response.json().catch(() => null) as ChatLineageResponse | { ok: false; code?: string } | null;
      if (signal.aborted) return;
      if (response.ok && body?.ok && body.currentChatId === entryId) {
        setRequest((previous) => {
          if (previous?.status === 'ready' && JSON.stringify(previous.lineage) === JSON.stringify(body)) return previous;
          const layout = previous?.status === 'ready' && hasSameLayout(previous.lineage, body) ? previous.layout : layoutLineage(body);
          return { ...scope, status: 'ready', lineage: body, layout };
        });
      } else if (!result || response.status < 500 || (body && !body.ok && body.code === 'chat_lineage_unavailable')) {
        setRequest({ ...scope, status: 'error', message: body && !body.ok && body.code === 'chat_lineage_unavailable'
          ? '调用链暂不可用' : '加载调用链失败' });
      }
    } catch {
      if (!signal.aborted && !result) setRequest({ ...scope, status: 'error', message: '加载调用链失败' });
    }
  }, 10_000);

  useEffect(() => {
    if (error) return;
    const resume = () => { if (document.visibilityState === 'visible') void refresh(entryChatId, false); };
    document.addEventListener('visibilitychange', resume);
    return () => document.removeEventListener('visibilitychange', resume);
  }, [entryChatId, error, refresh]);

  if (error) {
    return (
      <section className={styles.panel}>
        <Alert type="error" showIcon title={error}
          action={<Button size="small" aria-label="重试" onClick={() => setAttempt((previous) => previous + 1)}>重试</Button>} />
      </section>
    );
  }
  if (!result) return <Flex align="center" justify="center" className={styles.panel} role="status" aria-label="加载调用链"><Spin /></Flex>;
  return <ChatLineageCanvas key={result.lineage.rootChatId} lineage={result.lineage} layout={result.layout}
    currentChatId={chatId} currentRunState={currentRunState} onOpenChat={onOpenChat} />;
}
