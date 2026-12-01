import { Inject, Injectable } from '@nestjs/common';
import { ANALYTICS_REPOSITORY } from './analytics-repository.port';
import type { AnalyticsRepository } from './analytics-repository.port';
import { normalizeReportQuery } from './report-period';
import type { ReportQuery } from './report-period';

const REPORT_CACHE_TTL_MS = 60_000;
const REPORT_CACHE_MAX_ENTRIES = 200;

type CacheEntry = { expiresAt: number; value: unknown };

@Injectable()
export class AnalyticsService {
  private readonly reportCache = new Map<string, CacheEntry>();

  constructor(
    @Inject(ANALYTICS_REPOSITORY)
    private readonly repository: AnalyticsRepository,
  ) {}
  overview(query: ReportQuery) {
    const filters = normalizeReportQuery(query, new Date(), {
      defaultDays: 7,
      requireStartForEnd: true,
    });
    return this.cached('overview', filters, () =>
      this.repository.overview(filters),
    );
  }

  pages(query: ReportQuery) {
    const filters = normalizeReportQuery(query, new Date(), {
      defaultDays: 1,
      requireStartForEnd: true,
    });
    return this.cached('pages', filters, () => this.repository.pages(filters));
  }

  handoffs(query: ReportQuery & { agentId?: string }) {
    const filters = {
      ...normalizeReportQuery(query, new Date(), {
        defaultDays: 7,
        requireStartForEnd: true,
      }),
      ...(query.agentId ? { agentId: query.agentId } : {}),
    };
    return this.cached('handoffs', filters, () =>
      this.repository.handoffs(filters),
    );
  }
  agents() {
    return this.repository.agents();
  }

  private cached<T>(
    report: string,
    scope: {
      from: string;
      to: string;
      timeZone: string;
      pageIds?: string[];
      businessDayStartHour: number;
      [key: string]: unknown;
    },
    load: () => Promise<T>,
  ): Promise<T> {
    const key = JSON.stringify({
      authorizationScope: 'analytics:view:all-active-pages',
      report,
      from: scope.from,
      to: scope.to,
      timeZone: scope.timeZone,
      pageIds: scope.pageIds ? [...scope.pageIds].sort() : null,
      businessDayStartHour: scope.businessDayStartHour,
      agentId: scope.agentId ?? null,
    });
    const now = Date.now();
    const hit = this.reportCache.get(key);
    if (hit && hit.expiresAt > now) return Promise.resolve(hit.value as T);
    this.reportCache.delete(key);
    return load().then((value) => {
      if (this.reportCache.size >= REPORT_CACHE_MAX_ENTRIES) {
        for (const [entryKey, entry] of this.reportCache) {
          if (entry.expiresAt <= now) this.reportCache.delete(entryKey);
        }
        if (this.reportCache.size >= REPORT_CACHE_MAX_ENTRIES) {
          const oldestKey = this.reportCache.keys().next().value as
            string | undefined;
          if (oldestKey) this.reportCache.delete(oldestKey);
        }
      }
      this.reportCache.set(key, {
        value,
        expiresAt: now + REPORT_CACHE_TTL_MS,
      });
      return value;
    });
  }
}
