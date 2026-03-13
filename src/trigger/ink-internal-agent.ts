import { schedules, task, tasks } from "@trigger.dev/sdk";
import { setTimeout as sleep } from "node:timers/promises";

import {
  DRAINERS_PER_SCAN,
  DRAINER_LOOP_LIMIT,
  DRAINER_TASK_MAX_DURATION_SECONDS,
  PER_LOG_TIMEOUT_MS,
  PROCESSOR_TASK_MAX_DURATION_SECONDS,
} from "../lib/ink-internal-agent-constants.ts";
import {
  claimNextInkInternalAgentTaskLog,
  expireOldInkInternalAgentTaskLogs as expireOldInkInternalAgentTaskLogsInDb,
  findEligibleInkInternalAgentsForMinute,
  getInkInternalAgentById,
  getInkInternalAgentTaskLogById,
  getInkInternalAgentTaskLogCounts,
  getUtcMinuteBucket,
  materializeInkInternalAgentTaskLogsForMinute,
  markInkInternalAgentTaskLogCompleted,
  recordInkInternalAgentTaskLogFailure,
} from "../lib/ink-internal-agent-db.ts";

type DrainerPayload = {
  spawnedBy: "scanner";
  scheduledForUtc: string;
  spawnIndex: number;
};

type ProcessPayload = {
  taskLogId: string;
  claimOwnerId: string;
};

function getErrorMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

async function runWithTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number
) {
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  try {
    timeoutId = setTimeout(() => {
      controller.abort();
    }, timeoutMs);

    return await work(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("PROCESSING_TIMEOUT");
    }

    throw error;
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

export const processInkInternalAgentTaskLog = task({
  id: "process-ink-internal-agent-task-log",
  maxDuration: PROCESSOR_TASK_MAX_DURATION_SECONDS,
  retry: {
    maxAttempts: 1,
  },
  run: async (payload: ProcessPayload) => {
    const taskLog = await getInkInternalAgentTaskLogById(payload.taskLogId);

    if (!taskLog) {
      return {
        status: "missing-task-log",
        taskLogId: payload.taskLogId,
      };
    }

    const inkInternalAgent = await getInkInternalAgentById(taskLog.inkInternalAgentId);

    if (!inkInternalAgent || inkInternalAgent.status !== "active") {
      const failure = await recordInkInternalAgentTaskLogFailure(
        taskLog.id,
        payload.claimOwnerId,
        "ITEM_IDLE_AT_EXECUTION",
        "inkInternalAgent is idle or missing at execution time"
      );

      return {
        status: failure.outcome,
        taskLogId: taskLog.id,
        inkInternalAgentId: taskLog.inkInternalAgentId,
        failureCode: "ITEM_IDLE_AT_EXECUTION",
      };
    }

    try {
      await runWithTimeout(async (signal) => {
        await sleep(inkInternalAgent.simulatedWorkMs, undefined, { signal });

        console.log(`hello inkInternalAgent ${inkInternalAgent.id}`, {
          inkInternalAgentId: inkInternalAgent.id,
          inkInternalAgentName: inkInternalAgent.name,
          scheduledForUtc: taskLog.scheduledForUtc,
          simulatedWorkMs: inkInternalAgent.simulatedWorkMs,
        });
      }, PER_LOG_TIMEOUT_MS);

      const completedTaskLog = await markInkInternalAgentTaskLogCompleted(
        taskLog.id,
        payload.claimOwnerId
      );

      return {
        status: completedTaskLog ? "completed" : "stale",
        taskLogId: taskLog.id,
        inkInternalAgentId: inkInternalAgent.id,
        scheduledForUtc: taskLog.scheduledForUtc,
      };
    } catch (error) {
      const failureCode =
        error instanceof Error && error.message === "PROCESSING_TIMEOUT"
          ? "PROCESSING_TIMEOUT"
          : "PROCESSING_ERROR";

      const failure = await recordInkInternalAgentTaskLogFailure(
        taskLog.id,
        payload.claimOwnerId,
        failureCode,
        getErrorMessage(error)
      );

      return {
        status: failure.outcome,
        taskLogId: taskLog.id,
        inkInternalAgentId: inkInternalAgent.id,
        scheduledForUtc: taskLog.scheduledForUtc,
        failureCode,
      };
    }
  },
});

export const drainInkInternalAgentTaskLogs = task({
  id: "drain-ink-internal-agent-task-logs",
  maxDuration: DRAINER_TASK_MAX_DURATION_SECONDS,
  retry: {
    maxAttempts: 1,
  },
  run: async (payload: DrainerPayload, { ctx }) => {
    const drainerRunId = ctx.run.id;
    const processedTaskLogIds: string[] = [];

    for (let index = 0; index < DRAINER_LOOP_LIMIT; index += 1) {
      const claimedTaskLog = await claimNextInkInternalAgentTaskLog(drainerRunId);

      if (!claimedTaskLog) {
        break;
      }

      processedTaskLogIds.push(claimedTaskLog.id);

      const result = await tasks.triggerAndWait<typeof processInkInternalAgentTaskLog>(
        "process-ink-internal-agent-task-log",
        {
          taskLogId: claimedTaskLog.id,
          claimOwnerId: drainerRunId,
        },
        {
          idempotencyKey: `process:${claimedTaskLog.id}:attempt:${claimedTaskLog.attemptCount}`,
          maxAttempts: 1,
          maxDuration: PROCESSOR_TASK_MAX_DURATION_SECONDS,
        }
      );

      if (!result.ok) {
        await recordInkInternalAgentTaskLogFailure(
          claimedTaskLog.id,
          drainerRunId,
          "PROCESSING_ERROR",
          getErrorMessage(result.error)
        );
      }
    }

    const counts = await getInkInternalAgentTaskLogCounts();

    return {
      status: "drained",
      drainerRunId,
      spawnIndex: payload.spawnIndex,
      scheduledForUtc: payload.scheduledForUtc,
      processedCount: processedTaskLogIds.length,
      processedTaskLogIds,
      counts,
    };
  },
});

export const scanCurrentInkInternalAgentMinute = schedules.task({
  id: "scan-current-ink-internal-agent-minute",
  cron: "* * * * *",
  retry: {
    maxAttempts: 3,
  },
  run: async (payload) => {
    const scheduledForUtc = getUtcMinuteBucket(payload.timestamp);
    const eligibleInkInternalAgents = await findEligibleInkInternalAgentsForMinute(
      scheduledForUtc
    );
    const materialized = await materializeInkInternalAgentTaskLogsForMinute(
      scheduledForUtc,
      eligibleInkInternalAgents
    );

    const counts = await getInkInternalAgentTaskLogCounts();
    const shouldSpawnDrainers =
      counts.queued > 0 || counts.running > 0 || materialized.insertedCount > 0;

    if (shouldSpawnDrainers) {
      await Promise.all(
        Array.from({ length: DRAINERS_PER_SCAN }, (_, spawnIndex) =>
          tasks.trigger<typeof drainInkInternalAgentTaskLogs>(
            "drain-ink-internal-agent-task-logs",
            {
              spawnedBy: "scanner",
              scheduledForUtc: scheduledForUtc.toISOString(),
              spawnIndex,
            },
            {
              idempotencyKey: `drainer:${scheduledForUtc.toISOString()}:${spawnIndex}`,
              maxAttempts: 1,
              maxDuration: DRAINER_TASK_MAX_DURATION_SECONDS,
            }
          )
        )
      );
    }

    console.log("scanCurrentInkInternalAgentMinute fired", {
      scheduleId: payload.scheduleId,
      scheduledForUtc: scheduledForUtc.toISOString(),
      eligibleInkInternalAgentCount: eligibleInkInternalAgents.length,
      insertedTaskLogCount: materialized.insertedCount,
      existingTaskLogCount: materialized.existingCount,
      spawnedDrainers: shouldSpawnDrainers ? DRAINERS_PER_SCAN : 0,
      counts,
    });

    return {
      status: "scanned",
      scheduledForUtc: scheduledForUtc.toISOString(),
      eligibleInkInternalAgentCount: eligibleInkInternalAgents.length,
      insertedTaskLogCount: materialized.insertedCount,
      existingTaskLogCount: materialized.existingCount,
      spawnedDrainers: shouldSpawnDrainers ? DRAINERS_PER_SCAN : 0,
      counts,
    };
  },
});

export const expireOldInkInternalAgentTaskLogs = schedules.task({
  id: "expire-old-ink-internal-agent-task-logs",
  cron: "0 0 * * *",
  retry: {
    maxAttempts: 3,
  },
  run: async (payload) => {
    const expired = await expireOldInkInternalAgentTaskLogsInDb();
    const counts = await getInkInternalAgentTaskLogCounts();

    console.log("expireOldInkInternalAgentTaskLogs fired", {
      scheduleId: payload.scheduleId,
      expiredCount: expired.expiredCount,
      cutoffUtc: expired.cutoffUtc,
      counts,
    });

    return {
      status: "expired",
      ...expired,
      counts,
    };
  },
});
