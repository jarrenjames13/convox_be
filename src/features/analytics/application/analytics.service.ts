import { Inject, Injectable } from '@nestjs/common';
import { ANALYTICS_REPOSITORY } from './analytics-repository.port';
import type { AnalyticsRepository } from './analytics-repository.port';
import { normalizeReportQuery } from './report-period';
import type { ReportQuery } from './report-period';

@Injectable()
export class AnalyticsService {
  constructor(
    @Inject(ANALYTICS_REPOSITORY)
    private readonly repository: AnalyticsRepository,
  ) {}
  overview(query: ReportQuery) {
    const filters = normalizeReportQuery(query, new Date(), {
      defaultDays: 7,
      requireStartForEnd: true,
    });
    return this.repository.overview(filters);
  }

  pages(query: ReportQuery) {
    const filters = normalizeReportQuery(query, new Date(), {
      defaultDays: 1,
      requireStartForEnd: true,
    });
    return this.repository.pages(filters);
  }

  handoffs(query: ReportQuery & { agentId?: string }) {
    const filters = {
      ...normalizeReportQuery(query, new Date(), {
        defaultDays: 7,
        requireStartForEnd: true,
      }),
      ...(query.agentId ? { agentId: query.agentId } : {}),
    };
    return this.repository.handoffs(filters);
  }
  agents() {
    return this.repository.agents();
  }
}
