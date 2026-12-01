import { ApiProperty } from '@nestjs/swagger';

export class ReportPeriodResponseDto {
  @ApiProperty({ example: '2026-11-01' })
  from!: string;

  @ApiProperty({ example: '2026-11-30' })
  to!: string;

  @ApiProperty({ example: 'Asia/Manila' })
  timeZone!: string;

  @ApiProperty({ enum: [0, 21] })
  businessDayStartHour!: 0 | 21;

  @ApiProperty({ type: String, nullable: true })
  historyFrom!: string | null;

  @ApiProperty({ type: String, nullable: true })
  historyTo!: string | null;

  @ApiProperty()
  historyComplete!: boolean;

  @ApiProperty()
  completeConversations!: number;

  @ApiProperty()
  totalConversations!: number;

  @ApiProperty({ type: [String], format: 'uuid' })
  pageIds!: string[];
}

export class ResponseMeasuresDto {
  @ApiProperty({ type: Number, nullable: true })
  avgSeconds!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  medianSeconds!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  p90Seconds!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  maxSeconds!: number | null;

  @ApiProperty()
  count!: number;
}

export class SlaMetricsDto {
  @ApiProperty()
  total!: number;

  @ApiProperty()
  within5Minutes!: number;

  @ApiProperty()
  within15Minutes!: number;

  @ApiProperty()
  within1Hour!: number;
}

export class DashboardTotalsDto {
  @ApiProperty()
  activeConversations!: number;

  @ApiProperty()
  inboundMessages!: number;

  @ApiProperty()
  humanReplies!: number;

  @ApiProperty()
  convoxReplies!: number;

  @ApiProperty()
  externalReplies!: number;

  @ApiProperty()
  automatedReplies!: number;

  @ApiProperty({ type: Number, nullable: true })
  avgFirstResponseSeconds!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  medianFirstResponseSeconds!: number | null;

  @ApiProperty()
  firstResponseCount!: number;

  @ApiProperty({ type: Number, nullable: true })
  avgResponseSeconds!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  medianResponseSeconds!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  p90ResponseSeconds!: number | null;

  @ApiProperty()
  responseCount!: number;

  @ApiProperty({ type: Number, nullable: true })
  maxResponseSeconds!: number | null;

  @ApiProperty({ type: SlaMetricsDto })
  sla!: SlaMetricsDto;

  @ApiProperty()
  needsHumanReply!: number;

  @ApiProperty()
  waiting24h!: number;

  @ApiProperty({ type: Number, nullable: true })
  oldestWaitingSeconds!: number | null;

  @ApiProperty()
  outsideReplyWindow!: number;

  @ApiProperty()
  unassignedConversations!: number;

  @ApiProperty()
  timeoutHandoffs!: number;
}

export class ResponseRangeCountsDto {
  @ApiProperty()
  under5Minutes!: number;

  @ApiProperty()
  minutes5To15!: number;

  @ApiProperty()
  minutes15To60!: number;

  @ApiProperty()
  hours1To4!: number;

  @ApiProperty()
  hours4To24!: number;

  @ApiProperty()
  over24Hours!: number;
}

export class DailyCountsDto {
  @ApiProperty({ example: '2026-11-30' })
  date!: string;

  @ApiProperty()
  inboundMessages!: number;

  @ApiProperty()
  humanReplies!: number;
}

export class DashboardPageRowDto {
  @ApiProperty({ format: 'uuid' })
  pageId!: string;

  @ApiProperty()
  pageName!: string;

  @ApiProperty()
  activeConversations!: number;

  @ApiProperty()
  inboundMessages!: number;

  @ApiProperty()
  humanReplies!: number;

  @ApiProperty({
    description:
      'Outbound Page echoes without verified human or automation attribution.',
  })
  unknownPageReplies!: number;

  @ApiProperty()
  externalReplies!: number;

  @ApiProperty({ type: Number, nullable: true })
  avgFirstResponseSeconds!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  medianFirstResponseSeconds!: number | null;

  @ApiProperty()
  firstResponseCount!: number;

  @ApiProperty({ type: Number, nullable: true })
  avgResponseSeconds!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  medianResponseSeconds!: number | null;

  @ApiProperty()
  responseCount!: number;

  @ApiProperty({ type: Number, nullable: true })
  maxResponseSeconds!: number | null;

  @ApiProperty()
  unassignedConversations!: number;

  @ApiProperty()
  queueCount!: number;

  @ApiProperty({ type: Number, nullable: true })
  queueOldestSeconds!: number | null;

  @ApiProperty()
  connectionStatus!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastSyncAt!: Date | null;

  @ApiProperty()
  backfillPending!: boolean;
}

export class AgentWorkloadRowDto {
  @ApiProperty({ format: 'uuid' })
  agentId!: string;

  @ApiProperty()
  agentName!: string;

  @ApiProperty()
  currentAssigned!: number;

  @ApiProperty()
  periodReplies!: number;

  @ApiProperty({ type: Number, nullable: true })
  avgResponseSeconds!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  medianResponseSeconds!: number | null;

  @ApiProperty()
  responseCount!: number;
}

export class DashboardOverviewResponseDto {
  @ApiProperty({ type: ReportPeriodResponseDto })
  period!: ReportPeriodResponseDto;

  @ApiProperty({ type: DashboardTotalsDto })
  totals!: DashboardTotalsDto;

  @ApiProperty({ type: ResponseRangeCountsDto })
  responseRanges!: ResponseRangeCountsDto;

  @ApiProperty({ type: [DailyCountsDto] })
  daily!: DailyCountsDto[];

  @ApiProperty({ type: [DashboardPageRowDto] })
  byPage!: DashboardPageRowDto[];

  @ApiProperty({ type: [AgentWorkloadRowDto] })
  workload!: AgentWorkloadRowDto[];

  @ApiProperty()
  totalConversations!: number;

  @ApiProperty()
  openConversations!: number;

  @ApiProperty()
  unassignedConversations!: number;

  @ApiProperty()
  resolvedConversations!: number;

  @ApiProperty()
  incomingMessageCount!: number;

  @ApiProperty()
  outgoingMessageCount!: number;

  @ApiProperty()
  manualReassignmentCount!: number;

  @ApiProperty({ type: Number, nullable: true })
  averageFirstResponseSeconds!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  averageResolutionSeconds!: number | null;

  @ApiProperty({ type: [Object] })
  volumeByPage!: Array<{ pageId: string; name: string; conversations: number }>;
}

export class WaitingMetricsDto {
  @ApiProperty()
  count!: number;

  @ApiProperty()
  over24h!: number;

  @ApiProperty({ type: Number, nullable: true })
  oldestSeconds!: number | null;
}

export class HourlyMetricsDto {
  @ApiProperty({ minimum: 0, maximum: 23 })
  hour!: number;

  @ApiProperty()
  inboundMessages!: number;

  @ApiProperty()
  humanReplies!: number;
}

export class PageTelemetryItemDto {
  @ApiProperty({ format: 'uuid' })
  pageId!: string;

  @ApiProperty()
  pageName!: string;

  @ApiProperty({ type: String, nullable: true })
  category!: string | null;

  @ApiProperty()
  activeConversations!: number;

  @ApiProperty()
  customers!: number;

  @ApiProperty()
  inboundMessages!: number;

  @ApiProperty()
  humanReplies!: number;

  @ApiProperty()
  convoxReplies!: number;

  @ApiProperty()
  externalReplies!: number;

  @ApiProperty({
    description:
      'Outbound Page echoes without verified human or automation attribution.',
  })
  unknownPageReplies!: number;

  @ApiProperty()
  automatedReplies!: number;

  @ApiProperty()
  conversationsReplied!: number;

  @ApiProperty({ type: Number, nullable: true })
  responseRate!: number | null;

  @ApiProperty()
  waitingFromPeriod!: number;

  @ApiProperty({ type: WaitingMetricsDto })
  waiting!: WaitingMetricsDto;

  @ApiProperty()
  unassignedConversations!: number;

  @ApiProperty({ type: ResponseMeasuresDto })
  firstResponse!: ResponseMeasuresDto;

  @ApiProperty({ type: ResponseMeasuresDto })
  response!: ResponseMeasuresDto;

  @ApiProperty({ type: SlaMetricsDto })
  sla!: SlaMetricsDto;

  @ApiProperty({ type: [HourlyMetricsDto] })
  hourly!: HourlyMetricsDto[];

  @ApiProperty()
  connectionStatus!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastSyncAt!: Date | null;

  @ApiProperty()
  backfillPending!: boolean;

  @ApiProperty()
  historyComplete!: boolean;
}

export class PageTelemetryOverallDto {
  @ApiProperty()
  activeConversations!: number;

  @ApiProperty()
  customers!: number;

  @ApiProperty()
  inboundMessages!: number;

  @ApiProperty()
  humanReplies!: number;

  @ApiProperty()
  convoxReplies!: number;

  @ApiProperty()
  externalReplies!: number;

  @ApiProperty({
    description:
      'Outbound Page echoes without verified human or automation attribution.',
  })
  unknownPageReplies!: number;

  @ApiProperty()
  automatedReplies!: number;

  @ApiProperty()
  conversationsReplied!: number;

  @ApiProperty({ type: Number, nullable: true })
  responseRate!: number | null;

  @ApiProperty()
  waitingFromPeriod!: number;

  @ApiProperty({ type: WaitingMetricsDto })
  waiting!: WaitingMetricsDto;

  @ApiProperty()
  unassignedConversations!: number;

  @ApiProperty({ type: ResponseMeasuresDto })
  firstResponse!: ResponseMeasuresDto;

  @ApiProperty({ type: ResponseMeasuresDto })
  response!: ResponseMeasuresDto;

  @ApiProperty({ type: SlaMetricsDto })
  sla!: SlaMetricsDto;

  @ApiProperty({ type: [HourlyMetricsDto] })
  hourly!: HourlyMetricsDto[];
}

export class CategoryTotalDto {
  @ApiProperty()
  category!: string;

  @ApiProperty()
  customers!: number;

  @ApiProperty()
  inboundMessages!: number;

  @ApiProperty()
  humanReplies!: number;

  @ApiProperty({ type: Number, nullable: true })
  responseRate!: number | null;
}

export class PageTelemetryResponseDto {
  @ApiProperty({ type: ReportPeriodResponseDto })
  period!: ReportPeriodResponseDto;

  @ApiProperty({ type: PageTelemetryOverallDto })
  overall!: PageTelemetryOverallDto;

  @ApiProperty({ type: [PageTelemetryItemDto] })
  items!: PageTelemetryItemDto[];

  @ApiProperty({ type: [CategoryTotalDto] })
  categoryTotals!: CategoryTotalDto[];
}

export class HandoffItemDto {
  @ApiProperty({ format: 'uuid' })
  assignmentId!: string;

  @ApiProperty({ format: 'uuid' })
  conversationId!: string;

  @ApiProperty()
  contactName!: string;

  @ApiProperty({ format: 'uuid' })
  pageId!: string;

  @ApiProperty()
  pageName!: string;

  @ApiProperty({ format: 'uuid' })
  originalAgentId!: string;

  @ApiProperty()
  originalAgentName!: string;

  @ApiProperty({ format: 'uuid' })
  replacementAgentId!: string;

  @ApiProperty()
  replacementAgentName!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  replyWaitStartedAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  replyDeadlineAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  actualHandoffAt!: Date;

  @ApiProperty()
  thresholdHours!: number;
}

export class OverdueHandoffItemDto {
  @ApiProperty({ format: 'uuid' })
  conversationId!: string;

  @ApiProperty()
  contactName!: string;

  @ApiProperty({ format: 'uuid' })
  pageId!: string;

  @ApiProperty()
  pageName!: string;

  @ApiProperty({ format: 'uuid' })
  originalAgentId!: string;

  @ApiProperty()
  originalAgentName!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  replyWaitStartedAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  replyDeadlineAt!: Date;

  @ApiProperty()
  thresholdHours!: number;
}

export class HandoffByAgentDto {
  @ApiProperty({ format: 'uuid' })
  agentId!: string;

  @ApiProperty()
  agentName!: string;

  @ApiProperty()
  count!: number;
}

export class AgentHandoffsResponseDto {
  @ApiProperty({ type: ReportPeriodResponseDto })
  period!: ReportPeriodResponseDto;

  @ApiProperty({ type: [HandoffByAgentDto] })
  byAgent!: HandoffByAgentDto[];

  @ApiProperty({ type: [HandoffItemDto] })
  items!: HandoffItemDto[];

  @ApiProperty({ type: [OverdueHandoffItemDto] })
  overdueItems!: OverdueHandoffItemDto[];

  @ApiProperty()
  total!: number;
}
