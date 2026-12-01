import { TimeoutHandoffService } from '../../application/timeout-handoff.service';
import {
  TIMEOUT_HANDOFF_INTERVAL_MS,
  TIMEOUT_HANDOFF_SCHEDULE_JOB,
} from '../../application/timeout-handoff.constants';
import { TimeoutHandoffScheduler } from './timeout-handoff.scheduler';

describe('TimeoutHandoffScheduler', () => {
  it('registers a repeatable timeout sweep and dispatches it through the service', async () => {
    const handoffs = {
      processDueDeadlines: jest.fn().mockResolvedValue({}),
    };
    const queue = {
      upsertJobScheduler: jest.fn().mockResolvedValue(undefined),
    };
    const scheduler = new TimeoutHandoffScheduler(
      handoffs as unknown as TimeoutHandoffService,
      queue as never,
    );

    await scheduler.onModuleInit();
    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      'conversation-timeout-handoff-schedule',
      { every: TIMEOUT_HANDOFF_INTERVAL_MS },
      expect.objectContaining({
        name: TIMEOUT_HANDOFF_SCHEDULE_JOB,
        data: {},
      }),
    );

    await scheduler.dispatch();
    expect(handoffs.processDueDeadlines).toHaveBeenCalledTimes(1);
  });
});
