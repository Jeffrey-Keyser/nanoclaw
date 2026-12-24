import { CronExpressionParser } from 'cron-parser';

/** Why a schedule value does not fit its type, or null when it does. */
export function scheduleValueError(type: string, value: string): string | null {
  if (type === 'cron') {
    try {
      CronExpressionParser.parse(value);
      return null;
    } catch {
      return `Invalid cron: "${value}". Use format like "0 9 * * *" (daily 9am) or "*/5 * * * *" (every 5 min).`;
    }
  }
  if (type === 'interval') {
    return /^\s*\d+\s*$/.test(value) && Number(value) > 0
      ? null
      : `Invalid interval: "${value}". Must be positive milliseconds (e.g., "300000" for 5 min).`;
  }
  if (/[Zz]$/.test(value) || /[+-]\d{2}:\d{2}$/.test(value)) {
    return `Timestamp must be local time without timezone suffix. Got "${value}" — use format like "2026-02-01T15:30:00".`;
  }
  // Date also reads "0 9 * * *" as a day in 2000, so look for a real date first.
  return /^\d{4}-\d{2}-\d{2}/.test(value) && !isNaN(new Date(value).getTime())
    ? null
    : `Invalid timestamp: "${value}". Use local time format like "2026-02-01T15:30:00".`;
}

/**
 * The same check for update_task. A new value without a type keeps the type the
 * task already has, which the host's task snapshot holds.
 */
export function scheduleUpdateError(
  update: {
    task_id: string;
    schedule_type?: string;
    schedule_value?: string;
  },
  tasks: Array<{ id: string; schedule_type: string }>,
): string | null {
  if (!update.schedule_value) return null;
  const type =
    update.schedule_type ??
    tasks.find((t) => t.id === update.task_id)?.schedule_type;
  if (type) return scheduleValueError(type, update.schedule_value);
  return scheduleValueError('cron', update.schedule_value) === null
    ? null
    : `Task ${update.task_id} is not in the task list, so its schedule type is unknown. Send schedule_type together with schedule_value.`;
}
