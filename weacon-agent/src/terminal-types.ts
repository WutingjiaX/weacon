import type * as pty from 'node-pty';
import type { WebSocket } from 'ws';

export type TerminalOperation = 'list' | 'create' | 'rename' | 'attach' | 'restart' | 'terminate' | 'status' | 'purge' | 'restore';

export interface TicketEntry {
  cwd: string;
  taskId: string;
  shellId: string;
  sessionName: string;
  generation: number;
  expiresAt: number;
}

export interface TerminalMetadata {
  version: 3;
  taskId: string;
  shellId: string;
  name: string;
  sessionName: string;
  cwd: string;
  generation: number;
  createdAt: string;
  restartedAt?: string;
}

export interface ActiveAttachment {
  taskId: string;
  shellId: string;
  terminal: pty.IPty;
  socket: WebSocket;
  output: { dispose: () => void };
  resumeTimer?: NodeJS.Timeout;
  finalizing: boolean;
}

export interface TerminalTicket {
  ticket?: string;
  taskId: string;
  shellId?: string;
  name?: string;
  expiresAt?: string;
  running: boolean;
  generation: number;
}

export interface TerminalList {
  taskId: string;
  shells: TerminalTicket[];
}
