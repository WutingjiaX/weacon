export interface OrcaConnector {
  id: string;
  name: string;
  device: string;
  owner: string;
  online: boolean;
  dispatchEnabled: boolean;
  receiving: boolean;
  lastSeenAt: string;
  canRemove: boolean;
}

export interface OrcaRegistration {
  id: string;
  token: string;
  expiresAt: number;
}

export const orcaStatusLabels = {
  queued: '等待领取', running: '正在投递', accepted: '已接收，等待回信', replied: '已回复',
  no_reply: '已接收，未收到匹配回信', unknown: '投递结果未知', failed: '派发失败',
};
export type OrcaStatus = keyof typeof orcaStatusLabels;
export interface OrcaTurn {
  id: string;
  actor: string;
  instruction: string;
  reply: string | null;
  code: string | null;
  status: OrcaStatus;
  createdAt: string;
}
