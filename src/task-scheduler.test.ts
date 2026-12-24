import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./container-runner.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    runContainerAgent: vi.fn(),
    writeTasksSnapshot: vi.fn(),
  };
});

vi.mock('./group-folder.js', () => ({
  resolveGroupFolderPath: vi
    .fn()
    .mockReturnValue('/tmp/nanoclaw-test/groups/main'),
  resolveGroupIpcPath: vi.fn().mockReturnValue('/tmp/nanoclaw-test/ipc/main'),
}));

import fs from 'fs';
import {
  _initTestDatabase,
  createTask as dbCreateTask,
  deleteTask,
  getDueTasks,
  getTaskById,
  updateTask,
} from './db/index.js';
import { SCHEDULER_POLL_INTERVAL } from './config.js';
import { processTaskIpc } from './ipc.js';
import type { IpcDeps } from './ipc.js';
import {
  computeNextRun,
  runScheduledTask,
  startSchedulerLoop,
} from './task-scheduler.js';
import { runContainerAgent } from './container-runner.js';
import type { SchedulerDependencies } from './task-scheduler.js';
import type { ScheduledTask } from './types.js';
import type { GroupQueue } from './group-queue.js';

let taskCounter = 0;

/** Create a ScheduledTask and insert it into the test DB (for FK constraints). */
function makeTask(overrides?: Partial<ScheduledTask>): ScheduledTask {
  const now = new Date().toISOString();
  const task: ScheduledTask = {
    id: `test-task-${++taskCounter}`,
    group_folder: 'main',
    chat_jid: 'ceo@g.us',
    prompt: 'Check the weather',
    schedule_type: 'once',
    schedule_value: now,
    context_mode: 'isolated',
    next_run: now,
    last_run: null,
    last_result: null,
    status: 'active',
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
  // Insert into test DB so logTaskRun FK constraint is satisfied
  dbCreateTask({
    id: task.id,
    group_folder: task.group_folder,
    chat_jid: task.chat_jid,
    prompt: task.prompt,
    schedule_type: task.schedule_type,
    schedule_value: task.schedule_value,
    context_mode: task.context_mode,
    next_run: task.next_run,
    status: task.status,
    created_at: task.created_at,
  });
  return task;
}

function makeDeps(
  overrides?: Partial<SchedulerDependencies>,
): SchedulerDependencies {
  return {
    registeredGroups: () => ({
      'ceo@g.us': {
        name: 'CEO',
        folder: 'main',
        trigger: '',
        added_at: '2026-01-01T00:00:00Z',
        isMain: true,
      },
    }),
    getSessions: () => ({}),
    queue: {
      enqueueTask: vi.fn(),
      registerProcess: vi.fn(),
      closeStdin: vi.fn(),
      notifyIdle: vi.fn(),
      shutdown: vi.fn(),
    } as unknown as GroupQueue,
    onProcess: vi.fn(),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('task scheduler', () => {
  beforeEach(() => {
    _initTestDatabase();
    vi.useFakeTimers();
    // Ensure the mock group directory exists
    fs.mkdirSync('/tmp/nanoclaw-test/groups/main/logs', { recursive: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('computeNextRun anchors interval tasks to scheduled time to prevent drift', () => {
    const scheduledTime = new Date(Date.now() - 2000).toISOString(); // 2s ago
    const task = {
      id: 'drift-test',
      group_folder: 'test',
      chat_jid: 'test@g.us',
      prompt: 'test',
      schedule_type: 'interval' as const,
      schedule_value: '60000', // 1 minute
      context_mode: 'isolated' as const,
      next_run: scheduledTime,
      last_run: null,
      last_result: null,
      status: 'active' as const,
      created_at: '2026-01-01T00:00:00.000Z',
    };

    const nextRun = computeNextRun(task);
    expect(nextRun).not.toBeNull();

    // Should be anchored to scheduledTime + 60s, NOT Date.now() + 60s
    const expected = new Date(scheduledTime).getTime() + 60000;
    expect(new Date(nextRun!).getTime()).toBe(expected);
  });

  it('computeNextRun returns null for once-tasks', () => {
    const task = {
      id: 'once-test',
      group_folder: 'test',
      chat_jid: 'test@g.us',
      prompt: 'test',
      schedule_type: 'once' as const,
      schedule_value: '2026-01-01T00:00:00.000Z',
      context_mode: 'isolated' as const,
      next_run: new Date(Date.now() - 1000).toISOString(),
      last_run: null,
      last_result: null,
      status: 'active' as const,
      created_at: '2026-01-01T00:00:00.000Z',
    };

    expect(computeNextRun(task)).toBeNull();
  });

  it('computeNextRun skips missed intervals without infinite loop', () => {
    // Task was due 10 intervals ago (missed)
    const ms = 60000;
    const missedBy = ms * 10;
    const scheduledTime = new Date(Date.now() - missedBy).toISOString();

    const task = {
      id: 'skip-test',
      group_folder: 'test',
      chat_jid: 'test@g.us',
      prompt: 'test',
      schedule_type: 'interval' as const,
      schedule_value: String(ms),
      context_mode: 'isolated' as const,
      next_run: scheduledTime,
      last_run: null,
      last_result: null,
      status: 'active' as const,
      created_at: '2026-01-01T00:00:00.000Z',
    };

    const nextRun = computeNextRun(task);
    expect(nextRun).not.toBeNull();
    // Must be in the future
    expect(new Date(nextRun!).getTime()).toBeGreaterThan(Date.now());
    // Must be aligned to the original schedule grid
    const offset =
      (new Date(nextRun!).getTime() - new Date(scheduledTime).getTime()) % ms;
    expect(offset).toBe(0);
  });

  describe('/orchestrate routing suppression', () => {
    it('sends result to chat for normal scheduled tasks', async () => {
      const task = makeTask({ prompt: 'Check the weather' });
      const deps = makeDeps();

      vi.mocked(runContainerAgent).mockImplementation(
        async (_group, _input, _onProcess, onOutput) => {
          await onOutput?.({ status: 'success', result: 'Sunny today!' });
          return { status: 'success', result: 'Sunny today!' };
        },
      );

      await runScheduledTask(task, deps);

      expect(deps.sendMessage).toHaveBeenCalledWith('ceo@g.us', 'Sunny today!');
    });

    it('suppresses result sendMessage for /orchestrate tasks', async () => {
      const task = makeTask({
        prompt: '/orchestrate Fix login bug\n\nUsers cannot log in',
      });
      const deps = makeDeps();

      vi.mocked(runContainerAgent).mockImplementation(
        async (_group, _input, _onProcess, onOutput) => {
          await onOutput?.({
            status: 'success',
            result: 'Task dispatched to sub-agent',
          });
          return { status: 'success', result: 'Task dispatched to sub-agent' };
        },
      );

      await runScheduledTask(task, deps);

      // sendMessage should NOT have been called — /orchestrate results stay internal
      expect(deps.sendMessage).not.toHaveBeenCalled();
    });

    it('suppresses error alerts for /orchestrate tasks', async () => {
      const task = makeTask({
        prompt: '/orchestrate Deploy new service\n\nDeploy the service',
      });
      const deps = makeDeps();

      vi.mocked(runContainerAgent).mockImplementation(
        async (_group, _input, _onProcess, onOutput) => {
          await onOutput?.({
            status: 'error',
            result: null,
            error: 'Container crashed',
          });
          return { status: 'error', result: null, error: 'Container crashed' };
        },
      );

      await runScheduledTask(task, deps);

      // Error alerts should NOT be sent to CEO chat for /orchestrate tasks
      expect(deps.sendMessage).not.toHaveBeenCalled();
    });

    it('sends error alerts for non-orchestrate tasks', async () => {
      const task = makeTask({ prompt: 'Run weekly report' });
      const deps = makeDeps();

      vi.mocked(runContainerAgent).mockImplementation(
        async (_group, _input, _onProcess, onOutput) => {
          await onOutput?.({
            status: 'error',
            result: null,
            error: 'Report generation failed',
          });
          return {
            status: 'error',
            result: null,
            error: 'Report generation failed',
          };
        },
      );

      await runScheduledTask(task, deps);

      // Error alerts SHOULD be sent for regular tasks
      expect(deps.sendMessage).toHaveBeenCalled();
      const call = vi.mocked(deps.sendMessage).mock.calls[0];
      expect(call[1]).toContain('Scheduled task failed');
    });

    it('still returns result for /orchestrate tasks (for dispatch loop write-back)', async () => {
      const task = makeTask({
        prompt: '/orchestrate Implement feature X\n\nBuild feature X',
      });
      const deps = makeDeps();

      vi.mocked(runContainerAgent).mockImplementation(
        async (_group, _input, _onProcess, onOutput) => {
          await onOutput?.({
            status: 'success',
            result: 'Feature X implemented successfully',
          });
          return {
            status: 'success',
            result: 'Feature X implemented successfully',
          };
        },
      );

      const taskResult = await runScheduledTask(task, deps);

      // Result should still be captured for the dispatch loop to write back to Agency HQ
      expect(taskResult.result).toBe('Feature X implemented successfully');
      expect(taskResult.error).toBeNull();
      // But not sent to the CEO chat
      expect(deps.sendMessage).not.toHaveBeenCalled();
    });

    it('does not suppress messages for prompts containing /orchestrate mid-text', async () => {
      const task = makeTask({
        prompt: 'Please review the /orchestrate command documentation',
      });
      const deps = makeDeps();

      vi.mocked(runContainerAgent).mockImplementation(
        async (_group, _input, _onProcess, onOutput) => {
          await onOutput?.({
            status: 'success',
            result: 'Documentation reviewed',
          });
          return { status: 'success', result: 'Documentation reviewed' };
        },
      );

      await runScheduledTask(task, deps);

      // Should send — the prompt doesn't START with /orchestrate
      expect(deps.sendMessage).toHaveBeenCalledWith(
        'ceo@g.us',
        'Documentation reviewed',
      );
    });
  });

  describe('tasks changed after they became due', () => {
    const later = () => new Date(Date.now() + 3_600_000).toISOString();
    const reschedule = (taskId: string, at: string) =>
      processTaskIpc(
        {
          type: 'update_task',
          taskId,
          schedule_type: 'once',
          schedule_value: at,
        },
        'main',
        true,
        { registeredGroups: () => ({}) } as unknown as IpcDeps,
      );

    beforeEach(() => {
      vi.mocked(runContainerAgent).mockReset();
      vi.mocked(runContainerAgent).mockResolvedValue({
        status: 'success',
        result: null,
      });
    });

    it('moves a one-time task to its new time', async () => {
      const task = makeTask();
      const at = later();
      await reschedule(task.id, at);
      expect(getTaskById(task.id)?.next_run).toBe(at);

      await reschedule(task.id, 'tomorrow-ish');
      expect(getTaskById(task.id)?.schedule_value).toBe(at);
    });

    it('runs a finished one-time task again when it gets a new time', async () => {
      const task = makeTask();
      await runScheduledTask(task, makeDeps());
      expect(getTaskById(task.id)?.status).toBe('completed');

      await reschedule(task.id, 'tomorrow-ish');
      expect(getTaskById(task.id)?.status).toBe('completed');

      const at = later();
      await reschedule(task.id, at);
      expect(getTaskById(task.id)).toMatchObject({
        status: 'active',
        next_run: at,
      });
    });

    it('does not run a finished one-time task again when an edit repeats its old time', async () => {
      const at = new Date(Date.now() - 60_000).toISOString();
      const task = makeTask({ schedule_value: at, next_run: at });
      await runScheduledTask(task, makeDeps());

      await processTaskIpc(
        {
          type: 'update_task',
          taskId: task.id,
          prompt: 'Check the weather in Milwaukee',
          schedule_type: 'once',
          schedule_value: at,
        },
        'main',
        true,
        { registeredGroups: () => ({}) } as unknown as IpcDeps,
      );
      expect(getTaskById(task.id)).toMatchObject({
        prompt: 'Check the weather in Milwaukee',
        status: 'completed',
        next_run: null,
      });
      expect(getDueTasks()).toEqual([]);
    });

    it('runs a failed one-time task again when it gets a new time', async () => {
      vi.mocked(runContainerAgent).mockResolvedValue({
        status: 'error',
        result: null,
        error: 'boom',
      });
      const task = makeTask();
      await runScheduledTask(task, makeDeps());
      expect(getTaskById(task.id)?.status).toBe('failed');

      const at = later();
      await reschedule(task.id, at);
      expect(getTaskById(task.id)).toMatchObject({
        status: 'active',
        next_run: at,
      });
    });

    describe.each([
      ['finished', 'completed'],
      ['failed', 'failed'],
    ] as const)('a %s one-time task', (_name, status) => {
      const at = () => new Date(Date.now() - 60_000).toISOString();
      const send = (type: string, taskId: string) =>
        processTaskIpc({ type, taskId }, 'main', true, {
          registeredGroups: () => ({}),
        } as unknown as IpcDeps);
      const ran = async (time: string) => {
        if (status === 'failed') {
          vi.mocked(runContainerAgent).mockResolvedValue({
            status: 'error',
            result: null,
            error: 'boom',
          });
        }
        const task = makeTask({ schedule_value: time, next_run: time });
        await runScheduledTask(task, makeDeps());
        return task.id;
      };

      it('is not listed as active by resume_task, which could not make it run', async () => {
        const id = await ran(at());
        await send('resume_task', id);
        expect(getTaskById(id)).toMatchObject({ status, next_run: null });
      });

      it.each(['resume_task', 'pause_task'])(
        'does not run again when %s comes before its old time is repeated',
        async (type) => {
          const time = at();
          const id = await ran(time);
          await send(type, id);
          await reschedule(id, time);
          await send('resume_task', id);
          expect(getDueTasks()).toEqual([]);
        },
      );

      it('does not run again when it is moved to a new time and back', async () => {
        const time = at();
        const id = await ran(time);
        await reschedule(id, later());
        await reschedule(id, time);
        expect(getTaskById(id)).toMatchObject({
          status: 'completed',
          next_run: null,
        });
        expect(getDueTasks()).toEqual([]);
      });
    });

    it('leaves a paused task paused when it gets a new time', async () => {
      const task = makeTask({ status: 'paused' });
      await reschedule(task.id, later());
      expect(getTaskById(task.id)?.status).toBe('paused');
    });

    it.each([
      ['interval', '60000', '2099-12-25T15:30:00'],
      ['once', '2099-12-25T15:30:00', '0 9 * * *'],
    ] as const)(
      'keeps an %s task when the new value does not fit',
      async (type, value, wrong) => {
        const task = makeTask({ schedule_type: type, schedule_value: value });
        const before = getTaskById(task.id);
        await processTaskIpc(
          { type: 'update_task', taskId: task.id, schedule_value: wrong },
          'main',
          true,
          { registeredGroups: () => ({}) } as unknown as IpcDeps,
        );
        expect(getTaskById(task.id)).toEqual(before);
      },
    );

    it('keeps a one-time task that reschedules itself while running', async () => {
      const task = makeTask();
      const at = later();
      vi.mocked(runContainerAgent).mockImplementation(async () => {
        await reschedule(task.id, at);
        return { status: 'success', result: null };
      });
      await runScheduledTask(task, makeDeps());
      expect(getTaskById(task.id)).toMatchObject({
        status: 'active',
        next_run: at,
      });
    });

    it('returns the result of a task that cancels itself while running', async () => {
      const task = makeTask({
        schedule_type: 'interval',
        schedule_value: '60000',
      });
      vi.mocked(runContainerAgent).mockImplementation(async () => {
        deleteTask(task.id);
        return { status: 'success', result: 'Done, stopping' };
      });
      await expect(runScheduledTask(task, makeDeps())).resolves.toEqual({
        result: 'Done, stopping',
        error: null,
      });
    });

    it.each([
      ['cancelled', (id: string) => deleteTask(id)],
      ['paused', (id: string) => updateTask(id, { status: 'paused' })],
      ['rescheduled', (id: string) => updateTask(id, { next_run: later() })],
    ])('does not run a queued task that was %s', async (_name, change) => {
      const changed = makeTask();
      const kept = makeTask();
      const queued = new Map<string, () => Promise<void>>();
      const deps = makeDeps();
      vi.mocked(deps.queue.enqueueTask).mockImplementation((_jid, id, fn) => {
        queued.set(id, fn);
      });
      startSchedulerLoop(deps);
      vi.advanceTimersByTime(SCHEDULER_POLL_INTERVAL);

      change(changed.id);
      await queued.get(changed.id)!();
      expect(runContainerAgent).not.toHaveBeenCalled();
      await queued.get(kept.id)!();
      expect(runContainerAgent).toHaveBeenCalledTimes(1);
      vi.clearAllTimers();
    });
  });
});
