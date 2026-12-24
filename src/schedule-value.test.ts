import { describe, expect, it } from 'vitest';

import {
  scheduleUpdateError,
  scheduleValueError,
} from '../container/agent-runner/src/schedule-value.js';

const tasks = [
  { id: 'reminder', schedule_type: 'once' },
  { id: 'daily', schedule_type: 'cron' },
  { id: 'poll', schedule_type: 'interval' },
];

describe('update_task schedule check', () => {
  it.each([
    ['reminder', '2026-12-25T15:30:00'],
    ['daily', '0 9 * * *'],
    ['poll', '300000'],
    ['unknown', '0 9 * * *'],
  ])('accepts a new value for %s without schedule_type', (task_id, value) => {
    expect(
      scheduleUpdateError({ task_id, schedule_value: value }, tasks),
    ).toBeNull();
  });

  it.each([
    ['reminder', '0 9 * * *', 'Invalid timestamp'],
    ['reminder', '2026-12-25T15:30:00Z', 'without timezone suffix'],
    ['daily', '2026-12-25T15:30:00', 'Invalid cron'],
    ['poll', '2026-12-25T15:30:00', 'Invalid interval'],
    ['unknown', '2026-12-25T15:30:00', 'Send schedule_type'],
  ])('refuses %s with "%s"', (task_id, value, message) => {
    expect(
      scheduleUpdateError({ task_id, schedule_value: value }, tasks),
    ).toContain(message);
  });

  it('checks the value against a type that is sent along', () => {
    const update = { task_id: 'daily', schedule_type: 'once' };
    expect(
      scheduleUpdateError(
        { ...update, schedule_value: '2026-12-25T15:30:00' },
        tasks,
      ),
    ).toBeNull();
    expect(scheduleUpdateError(update, tasks)).toBeNull();
    expect(scheduleValueError('interval', '0')).toContain('Invalid interval');
  });
});
