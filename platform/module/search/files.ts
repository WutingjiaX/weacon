import 'server-only';
import type { SessionIdentity } from '../auth';
import { teamActorIds } from '../teams/http';
import { dispatchAction, getAgent, listAgentsByOwner } from '../agents/registry';
import { isFileSearchPath, fileResourceUrl } from '../../app/lib/globalFileSearch';
import type { SearchResponse } from './types';

export class FileSearchError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface FileChunk {
  exists: true;
  kind: 'file';
  size: number;
  dataBase64: string;
  offset: number;
  contentLength: number;
  eof: boolean;
}

/** This entry point grants host reads only to the actual owner, never DevBox/Chat collaborators. */
export async function readOwnedFileChunk(
  identity: SessionIdentity, agentId: string, path: string, offset = 0, length = 1024 * 1024,
): Promise<FileChunk | null> {
  if (!isFileSearchPath(path)) throw new FileSearchError(400, '请输入完整的绝对路径或 ~/ 路径');
  const agent = await getAgent(agentId);
  if (!agent || !teamActorIds(identity).includes(agent.owner_sso_id ?? '')) {
    throw new FileSearchError(404, '文件不存在或无权访问');
  }
  const dispatch = await dispatchAction(agentId, {
    type: 'file-read', payload: { path, encoding: 'base64', offset, length },
  }, { timeoutMs: 6_000, persist: false, affectsCircuitBreaker: false });
  const body = dispatch.body as { ok?: boolean; result?: Omit<Partial<FileChunk>, 'exists' | 'kind'> & { exists?: boolean; kind?: string } } | null;
  if (!dispatch.ok || body?.ok !== true || !body.result) throw new FileSearchError(502, '机器暂不可读取，请检查连接或升级 Weacon Agent 后重试');
  const chunk = body.result;
  if (chunk.exists === false || chunk.kind === 'missing' || chunk.kind === 'directory') return null;
  if (chunk.kind !== 'file' || chunk.exists !== true || !Number.isSafeInteger(chunk.size) || chunk.size! < 0
    || chunk.offset !== offset || typeof chunk.dataBase64 !== 'string'
    || !Number.isSafeInteger(chunk.contentLength) || chunk.contentLength! < 0 || chunk.contentLength! > length
    || Buffer.from(chunk.dataBase64, 'base64').length !== chunk.contentLength
    || chunk.contentLength !== Math.min(length, chunk.size! - offset)) {
    throw new FileSearchError(502, '文件读取结果异常，请重试');
  }
  // Binding revocation while the machine was reading must take effect before disclosure.
  const current = await getAgent(agentId);
  if (!current || !teamActorIds(identity).includes(current.owner_sso_id ?? '')) {
    throw new FileSearchError(404, '文件不存在或无权访问');
  }
  return chunk as FileChunk;
}

export async function searchFiles(identity: SessionIdentity, query: string, options: { signal?: AbortSignal } = {}): Promise<SearchResponse> {
  const response: SearchResponse = { results: [], hasMore: false, warnings: [] };
  if (!isFileSearchPath(query) || options.signal?.aborted) return response;
  const machines = (await Promise.all(teamActorIds(identity).map(listAgentsByOwner))).flat();
  const agents = [...new Map(machines.map((agent) => [agent.agent_id, agent])).values()];
  const matches = new Map<string, SearchResponse['results'][number]>();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, agents.length) }, async () => {
    while (next < agents.length && !options.signal?.aborted) {
      const agent = agents[next++];
      const name = agent.name || agent.hostname || '机器';
      if (agent.status === 'offline') { response.warnings.push(`${name}：机器离线，未检查文件路径。`); continue; }
      try {
        // A one-byte read checks regular files without transferring their full contents.
        const chunk = await readOwnedFileChunk(identity, agent.agent_id, query, 0, 1);
        if (!chunk || options.signal?.aborted) continue;
        const file = { agentId: agent.agent_id, path: query, size: chunk.size, deviceType: agent.device_type };
        matches.set(agent.agent_id, {
          id: `${agent.agent_id}:${query}`, type: 'file', title: query.split('/').at(-1) || query,
          subtitle: name, snippet: query, href: fileResourceUrl(file, 'download-absolute'), file,
        });
      } catch { response.warnings.push(`${name}：文件路径检查失败，请检查连接或升级 Weacon Agent 后重试。`); }
    }
  }));
  if (options.signal?.aborted) return { results: [], hasMore: false, warnings: [] };
  const visible = await Promise.all(agents.filter((agent) => matches.has(agent.agent_id)).map(async (agent) => {
    const current = await getAgent(agent.agent_id);
    return current && teamActorIds(identity).includes(current.owner_sso_id ?? '') ? matches.get(agent.agent_id)! : null;
  }));
  response.results = options.signal?.aborted ? [] : visible.filter((result): result is SearchResponse['results'][number] => result !== null);
  return response;
}
