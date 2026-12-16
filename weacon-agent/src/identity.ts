import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fallbackIp, ipv4Candidates } from './advertised-ip.js';

/**
 * The Weacon work root on the host machine: ~/.weacon. Everything the agent
 * needs at runtime lives under here — the persistent agent identity
 * (agent-id), and any future working files / dependencies / caches. It is
 * created once on first `start` (see ensureWeaconHome) and reused across
 * restarts, so the same dev machine keeps the same identity and state.
 */
export function weaconHome(): string {
  return path.join(os.homedir(), '.weacon');
}

/**
 * Ensure the ~/.weacon work root exists and return its path. Called up-front
 * on `weacon-agent start` so every subsequent operation (identity, working
 * files, dependencies) has a stable home to run in. Idempotent.
 */
export function ensureWeaconHome(): string {
  const home = weaconHome();
  fs.mkdirSync(home, { recursive: true });
  return home;
}

/**
 * The repos work dir under ~/.weacon: ~/.weacon/repos. Managed git repos are
 * cloned here (one directory per repo). Grouped per DevBox on the platform's
 * repos page, which reads it live via the `repo-list` action.
 */
export function reposRoot(): string {
  return path.join(weaconHome(), 'repos');
}

/** Ensure ~/.weacon/repos exists and return its path. Idempotent. */
export function ensureReposRoot(): string {
  const dir = reposRoot();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * The tasks work dir under ~/.weacon: ~/.weacon/tasks. Each task lives in its
 * own directory named by the platform-minted taskId, holding three subdirs:
 *   <taskId>/worktree/<targetPath> — a git worktree per selected repo (branch off
 *                               the managed clone under reposRoot())
 *   <taskId>/sessions         — task-local Claude Code and Codex provider homes
 *   <taskId>/docs             — task docs
 *   <taskId>/executions       — per-run automation/script metadata and logs
 * Created lazily by the `task-create` action; listed via `task-list`.
 */
export function tasksRoot(): string {
  return path.join(weaconHome(), 'tasks');
}

/** Ensure ~/.weacon/tasks exists and return its path. Idempotent. */
export function ensureTasksRoot(): string {
  const dir = tasksRoot();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Chat resources uploaded through the platform and consumed by AI turns. */
export function resourcesRoot(): string {
  return path.join(weaconHome(), 'tmp', 'resource');
}

/** Ensure ~/.weacon/tmp/resource exists and keep it private to the local user. */
export function ensureResourcesRoot(): string {
  const dir = resourcesRoot();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Imported/native chat-session files referenced by another chat turn. */
export function chatSessionsRoot(): string {
  return path.join(weaconHome(), 'tmp', 'chat-session');
}

/** Ensure ~/.weacon/tmp/chat-session exists and keep it private. */
export function ensureChatSessionsRoot(): string {
  const dir = chatSessionsRoot();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function agentIdPath(): string {
  return path.join(weaconHome(), 'agent-id');
}

export function getAgentId(): string {
  const file = agentIdPath();
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) return existing;
  } catch {
    /* not created yet */
  }
  const id = crypto.randomUUID();
  fs.mkdirSync(weaconHome(), { recursive: true });
  fs.writeFileSync(file, id + '\n', 'utf8');
  return id;
}

/**
 * Interface-only fallback for legacy callers. Startup uses the cached route
 * resolver; container bridges must never win merely by enumeration order.
 */
export function getLocalIp(): string {
  return fallbackIp(ipv4Candidates())?.address ?? '127.0.0.1';
}

export function getHostname(): string {
  return os.hostname();
}
