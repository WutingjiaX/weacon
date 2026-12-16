export const BOT_ANALYTICS_DAYS = [7, 14, 30] as const;
export const BOT_CARD_TYPES = [
  'subagent_resumed',
  'chat_completed',
  'chat_failed',
  'collaboration_requested',
  'scheduled_task_triggered',
  'user_attention_required',
  'orchestrator_approval_requested',
] as const;
export const BOT_PROVIDERS = ['claude-code', 'codex', 'traex', 'dsh'] as const;

export type BotAnalyticsDays = (typeof BOT_ANALYTICS_DAYS)[number];
export type BotAnalyticsCardType = (typeof BOT_CARD_TYPES)[number];
export type BotAnalyticsProvider = (typeof BOT_PROVIDERS)[number];

export interface BotAnalyticsFilters {
  days: BotAnalyticsDays;
  cardType?: BotAnalyticsCardType;
  provider?: BotAnalyticsProvider;
}

export interface BotAnalyticsMetrics {
  sent: number;
  clicked: number;
  landed: number;
  answered: number;
  answerFailed: number;
  rawCtr: number | null;
  effectiveCtr: number | null;
  answerRate: number | null;
  averageLandingMs: number | null;
}

export interface BotAnalyticsTrendPoint extends BotAnalyticsMetrics {
  date: string;
}

export interface BotAnalyticsBreakdown extends BotAnalyticsMetrics {
  cardType: BotAnalyticsCardType | 'unknown';
}

export interface BotAnalyticsReport {
  filters: BotAnalyticsFilters;
  range: { from: string; to: string };
  summary: BotAnalyticsMetrics;
  previous: BotAnalyticsMetrics;
  trend: BotAnalyticsTrendPoint[];
  breakdown: BotAnalyticsBreakdown[];
  quality: {
    orphanClicks: number;
    landedWithoutClick: number;
    repeatClicks: number;
    lastEventAt: string | null;
  };
  generatedAt: string;
  product: {
    activeUsers: number;
    effectiveCollaborationUsers: number;
    completedTurns: number;
    failedTurns: number;
    completionRate: number | null;
    sessions: number;
    engagementMs: number;
    prompts: number;
    rightPanelOpens: number;
    funnel: Array<{ eventName: string; users: number; conversion: number | null }>;
  };
  users: ProductAnalyticsUser[];
  modules: ProductAnalyticsModule[];
  tabs: ProductAnalyticsTab[];
  daily: ProductAnalyticsDaily[];
  teams: ProductAnalyticsTeam[];
}

export interface ProductAnalyticsUser {
  ssoId: string;
  name: string;
  email: string;
  avatar: string | null;
  activeDays: number;
  sessions: number;
  engagementMs: number;
  pageViews: number;
  prompts: number;
  chats: number;
  completedTurns: number;
  failedTurns: number;
  completionRate: number | null;
  rightPanelOpens: number;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
}

export interface ProductAnalyticsModule {
  ssoId: string;
  pageName: string;
  entries: number;
  engagementMs: number;
}

export interface ProductAnalyticsTab {
  ssoId: string;
  tabName: string;
  selections: number;
  engagementMs: number;
}

export interface ProductAnalyticsDaily {
  ssoId: string;
  date: string;
  sessions: number;
  engagementMs: number;
  pageViews: number;
  prompts: number;
  chats: number;
  completedTurns: number;
  failedTurns: number;
  rightPanelOpens: number;
}

export interface ProductAnalyticsTeam {
  id: number;
  name: string;
  userIds: string[];
}
