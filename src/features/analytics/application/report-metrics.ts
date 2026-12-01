import type { ResponseMeasures } from './analytics-repository.port';

export const RESPONSE_BUCKET_LIMITS = [
  300, 900, 3_600, 14_400, 86_400,
] as const;

export type ResponseRangeCounts = {
  under5Minutes: number;
  minutes5To15: number;
  minutes15To60: number;
  hours1To4: number;
  hours4To24: number;
  over24Hours: number;
};

export function isFirstResponseSample(
  responseGroup: number,
  historyComplete: boolean,
): boolean {
  return responseGroup === 0 && historyComplete;
}

export function summarizeResponseTimes(samples: number[]): ResponseMeasures {
  if (samples.length === 0) {
    return {
      avgSeconds: null,
      medianSeconds: null,
      p90Seconds: null,
      maxSeconds: null,
      count: 0,
    };
  }
  const sorted = [...samples].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const medianSeconds =
    sorted.length % 2 === 0
      ? (sorted[middle - 1] + sorted[middle]) / 2
      : sorted[middle];
  return {
    avgSeconds: Math.round(
      samples.reduce((sum, value) => sum + value, 0) / samples.length,
    ),
    medianSeconds: Math.round(medianSeconds),
    p90Seconds: Math.round(
      sorted[Math.max(0, Math.ceil(sorted.length * 0.9) - 1)],
    ),
    maxSeconds: Math.round(sorted[sorted.length - 1]),
    count: samples.length,
  };
}

export function countResponseRanges(samples: number[]): ResponseRangeCounts {
  return samples.reduce<ResponseRangeCounts>(
    (counts, seconds) => {
      if (seconds < RESPONSE_BUCKET_LIMITS[0]) counts.under5Minutes += 1;
      else if (seconds < RESPONSE_BUCKET_LIMITS[1]) counts.minutes5To15 += 1;
      else if (seconds < RESPONSE_BUCKET_LIMITS[2]) counts.minutes15To60 += 1;
      else if (seconds < RESPONSE_BUCKET_LIMITS[3]) counts.hours1To4 += 1;
      else if (seconds < RESPONSE_BUCKET_LIMITS[4]) counts.hours4To24 += 1;
      else counts.over24Hours += 1;
      return counts;
    },
    {
      under5Minutes: 0,
      minutes5To15: 0,
      minutes15To60: 0,
      hours1To4: 0,
      hours4To24: 0,
      over24Hours: 0,
    },
  );
}
