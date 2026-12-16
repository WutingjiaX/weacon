import 'server-only';
import jwt from 'jsonwebtoken';
import { sessionSecret } from '../auth';

export interface TerminalGatewayClaims {
  agentId?: string;
  transport?: 'reverse-ws';
  agentHost: string;
  agentPort: number;
  agentTicket: string;
  sessionId: string;
  taskId: string;
  shellId: string;
  ownerSsoId: string;
}

export function signTerminalGatewayToken(claims: TerminalGatewayClaims): string {
  return jwt.sign(claims, sessionSecret(), {
    algorithm: 'HS256',
    audience: 'weacon-terminal-gateway',
    issuer: 'weacon-platform',
    expiresIn: 45,
    jwtid: crypto.randomUUID(),
  });
}
