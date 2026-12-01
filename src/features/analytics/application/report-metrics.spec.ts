import {
  countResponseRanges,
  isFirstResponseSample,
  summarizeResponseTimes,
} from './report-metrics';

describe('analytics response metrics', () => {
  it('uses median and nearest-rank p90 from pooled reply latencies', () => {
    expect(summarizeResponseTimes([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toEqual({
      avgSeconds: 6,
      medianSeconds: 6,
      p90Seconds: 9,
      maxSeconds: 10,
      count: 10,
    });
    expect(summarizeResponseTimes([1, 2, 3, 4])).toEqual({
      avgSeconds: 3,
      medianSeconds: 3,
      p90Seconds: 4,
      maxSeconds: 4,
      count: 4,
    });
  });

  it('places replies on the legacy minute/hour ranges and SLA thresholds', () => {
    const samples = [
      0, 299, 300, 899, 900, 3_599, 3_600, 14_399, 14_400, 86_399, 86_400,
    ];

    expect(countResponseRanges(samples)).toEqual({
      under5Minutes: 2,
      minutes5To15: 2,
      minutes15To60: 2,
      hours1To4: 2,
      hours4To24: 2,
      over24Hours: 1,
    });
    expect(samples.filter((seconds) => seconds < 300)).toHaveLength(2);
    expect(samples.filter((seconds) => seconds < 900)).toHaveLength(4);
    expect(samples.filter((seconds) => seconds < 3_600)).toHaveLength(6);
  });

  it('counts first-ever response samples only when history is complete', () => {
    expect(isFirstResponseSample(0, true)).toBe(true);
    expect(isFirstResponseSample(0, false)).toBe(false);
    expect(isFirstResponseSample(1, true)).toBe(false);
  });
});
