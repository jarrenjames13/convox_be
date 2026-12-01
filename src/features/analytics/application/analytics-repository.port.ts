import type { ReportFilters } from './report-period';

export const ANALYTICS_REPOSITORY = Symbol('ANALYTICS_REPOSITORY');
export interface AnalyticsOverview {
  totalConversations: number;
  openConversations: number;
  unassignedConversations: number;
  resolvedConversations: number;
  incomingMessageCount: number;
  outgoingMessageCount: number;
  manualReassignmentCount: number;
  averageFirstResponseSeconds: number | null;
  averageResolutionSeconds: number | null;
  volumeByPage: Array<{ pageId: string; name: string; conversations: number }>;
}
export interface AgentAnalytics {
  agentId: string;
  fullName: string;
  totalConversations: number;
  activeConversations: number;
  averageFirstResponseSeconds: number | null;
  averageResolutionSeconds: number | null;
}
export interface AnalyticsRepository {
  overview(filters: ReportFilters): Promise<DashboardOverview>;
  pages(filters: ReportFilters): Promise<PageTelemetryReport>;
  handoffs(
    filters: ReportFilters & { agentId?: string },
  ): Promise<AgentHandoffsReport>;
  agents(): Promise<AgentAnalytics[]>;
}

export interface ReportPeriod {
  from: string;
  to: string;
  timeZone: string;
  businessDayStartHour: 0 | 21;
  historyFrom: string | null;
  historyTo: string | null;
  historyComplete: boolean;
  completeConversations: number;
  totalConversations: number;
  pageIds: string[];
}

export interface ResponseMeasures {
  avgSeconds: number | null;
  medianSeconds: number | null;
  p90Seconds: number | null;
  maxSeconds: number | null;
  count: number;
}

export interface DashboardOverview {
  period: ReportPeriod;
  totals: {
    activeConversations: number;
    inboundMessages: number;
    humanReplies: number;
    convoxReplies: number;
    externalReplies: number;
    automatedReplies: number;
    avgFirstResponseSeconds: number | null;
    medianFirstResponseSeconds: number | null;
    firstResponseCount: number;
    avgResponseSeconds: number | null;
    medianResponseSeconds: number | null;
    p90ResponseSeconds: number | null;
    responseCount: number;
    maxResponseSeconds: number | null;
    sla: {
      total: number;
      within5Minutes: number;
      within15Minutes: number;
      within1Hour: number;
    };
    needsHumanReply: number;
    waiting24h: number;
    oldestWaitingSeconds: number | null;
    outsideReplyWindow: number;
    unassignedConversations: number;
    timeoutHandoffs: number;
  };
  responseRanges: {
    under5Minutes: number;
    minutes5To15: number;
    minutes15To60: number;
    hours1To4: number;
    hours4To24: number;
    over24Hours: number;
  };
  daily: Array<{
    date: string;
    inboundMessages: number;
    humanReplies: number;
  }>;
  byPage: Array<{
    pageId: string;
    pageName: string;
    activeConversations: number;
    inboundMessages: number;
    humanReplies: number;
    unknownPageReplies: number;
    externalReplies: number;
    avgFirstResponseSeconds: number | null;
    medianFirstResponseSeconds: number | null;
    firstResponseCount: number;
    avgResponseSeconds: number | null;
    medianResponseSeconds: number | null;
    responseCount: number;
    maxResponseSeconds: number | null;
    unassignedConversations: number;
    queueCount: number;
    queueOldestSeconds: number | null;
    connectionStatus: string;
    lastSyncAt: Date | null;
    backfillPending: boolean;
  }>;
  workload: Array<{
    agentId: string;
    agentName: string;
    currentAssigned: number;
    periodReplies: number;
    avgResponseSeconds: number | null;
    medianResponseSeconds: number | null;
    responseCount: number;
  }>;
  // Kept for the earlier unfiltered analytics contract during frontend migration.
  totalConversations: number;
  openConversations: number;
  unassignedConversations: number;
  resolvedConversations: number;
  incomingMessageCount: number;
  outgoingMessageCount: number;
  manualReassignmentCount: number;
  averageFirstResponseSeconds: number | null;
  averageResolutionSeconds: number | null;
  volumeByPage: Array<{ pageId: string; name: string; conversations: number }>;
}

export interface PageMetricRow {
  pageId: string;
  pageName: string;
  category: string | null;
  activeConversations: number;
  customers: number;
  inboundMessages: number;
  humanReplies: number;
  convoxReplies: number;
  externalReplies: number;
  unknownPageReplies: number;
  automatedReplies: number;
  conversationsReplied: number;
  responseRate: number | null;
  waitingFromPeriod: number;
  waiting: { count: number; over24h: number; oldestSeconds: number | null };
  unassignedConversations: number;
  firstResponse: ResponseMeasures;
  response: ResponseMeasures;
  sla: {
    total: number;
    within5Minutes: number;
    within15Minutes: number;
    within1Hour: number;
  };
  hourly: Array<{
    hour: number;
    inboundMessages: number;
    humanReplies: number;
  }>;
  connectionStatus: string;
  lastSyncAt: Date | null;
  backfillPending: boolean;
  historyComplete: boolean;
}

export interface PageTelemetryReport {
  period: ReportPeriod;
  overall: Omit<
    PageMetricRow,
    | 'pageId'
    | 'pageName'
    | 'category'
    | 'connectionStatus'
    | 'lastSyncAt'
    | 'backfillPending'
    | 'historyComplete'
  >;
  items: PageMetricRow[];
  categoryTotals: Array<{
    category: string;
    customers: number;
    inboundMessages: number;
    humanReplies: number;
    responseRate: number | null;
  }>;
}

export interface AgentHandoffItem {
  assignmentId: string;
  conversationId: string;
  contactName: string;
  pageId: string;
  pageName: string;
  originalAgentId: string;
  originalAgentName: string;
  replacementAgentId: string;
  replacementAgentName: string;
  replyWaitStartedAt: Date;
  replyDeadlineAt: Date;
  actualHandoffAt: Date;
  thresholdHours: number;
}

export interface OverdueHandoffItem {
  conversationId: string;
  contactName: string;
  pageId: string;
  pageName: string;
  originalAgentId: string;
  originalAgentName: string;
  replyWaitStartedAt: Date;
  replyDeadlineAt: Date;
  thresholdHours: number;
}

export interface AgentHandoffsReport {
  period: ReportPeriod;
  byAgent: Array<{ agentId: string; agentName: string; count: number }>;
  items: AgentHandoffItem[];
  overdueItems: OverdueHandoffItem[];
  total: number;
}
