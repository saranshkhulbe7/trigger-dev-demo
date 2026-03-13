import { randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  CLAIM_LEASE_MS,
  FILE_DB_PATH_SEGMENTS,
  MAX_FAILED_ATTEMPTS,
  RETRY_BACKOFF_MS,
  TOO_LATE_AFTER_MS,
} from "./ink-internal-agent-constants.ts";
import type {
  InkInternalAgent,
  InkInternalAgentDb,
  InkInternalAgentStatus,
  InkInternalAgentTaskLog,
  InkInternalAgentTaskLogFailureCode,
  InkInternalAgentTaskLogFailureResult,
} from "./ink-internal-agent-types.ts";

const FILE_DB_PATH = resolve(process.cwd(), ...FILE_DB_PATH_SEGMENTS);
const FILE_DB_LOCK_PATH = `${FILE_DB_PATH}.lock`;
const FILE_DB_LOCK_TIMEOUT_MS = 10_000;
const FILE_DB_LOCK_POLL_MS = 50;
const FILE_DB_STALE_LOCK_MS = 30_000;

type CreateInkInternalAgentInput = {
  name: string;
  runAtMinuteOfDayUtc: number;
  status?: InkInternalAgentStatus;
  simulatedWorkMs?: number;
};

type ScannerMaterializeResult = {
  insertedCount: number;
  existingCount: number;
  taskLogIds: string[];
};

type PendingTaskLogCounts = {
  queued: number;
  running: number;
  failed: number;
  completed: number;
};

function nowIso(date = new Date()) {
  return date.toISOString();
}

function defaultDb(now = new Date()): InkInternalAgentDb {
  const nowUtc = nowIso(now);

  return {
    meta: {
      version: 1,
      createdAtUtc: nowUtc,
      updatedAtUtc: nowUtc,
    },
    inkInternalAgents: [],
    inkInternalAgentTaskLogs: [],
  };
}

async function ensureDbFileExists() {
  await mkdir(dirname(FILE_DB_PATH), { recursive: true });

  try {
    await stat(FILE_DB_PATH);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }

    await writeDbUnsafe(defaultDb());
  }
}

async function readDbUnsafe() {
  await ensureDbFileExists();

  const raw = await readFile(FILE_DB_PATH, "utf8");
  return JSON.parse(raw) as InkInternalAgentDb;
}

async function writeDbUnsafe(db: InkInternalAgentDb) {
  await mkdir(dirname(FILE_DB_PATH), { recursive: true });
  const tempFilePath = `${FILE_DB_PATH}.${randomUUID()}.tmp`;

  await writeFile(tempFilePath, `${JSON.stringify(db, null, 2)}\n`, "utf8");
  await rename(tempFilePath, FILE_DB_PATH);
}

async function maybeDeleteStaleLock() {
  try {
    const lockStat = await stat(FILE_DB_LOCK_PATH);

    if (Date.now() - lockStat.mtimeMs > FILE_DB_STALE_LOCK_MS) {
      await rm(FILE_DB_LOCK_PATH, { force: true });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function withFileLock<T>(fn: () => Promise<T>) {
  await mkdir(dirname(FILE_DB_PATH), { recursive: true });
  const startedAt = Date.now();

  while (true) {
    try {
      const handle = await open(FILE_DB_LOCK_PATH, "wx");

      try {
        return await fn();
      } finally {
        await handle.close();
        await rm(FILE_DB_LOCK_PATH, { force: true });
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;

      if (code !== "EEXIST") {
        throw error;
      }

      await maybeDeleteStaleLock();

      if (Date.now() - startedAt >= FILE_DB_LOCK_TIMEOUT_MS) {
        throw new Error(
          `Timed out waiting for the inkInternalAgent file DB lock at ${FILE_DB_LOCK_PATH}`
        );
      }

      await sleep(FILE_DB_LOCK_POLL_MS);
    }
  }
}

async function withDbRead<T>(reader: (db: InkInternalAgentDb) => T | Promise<T>) {
  return withFileLock(async () => reader(await readDbUnsafe()));
}

async function withDbWrite<T>(
  writer: (db: InkInternalAgentDb) => T | Promise<T>
) {
  return withFileLock(async () => {
    const db = await readDbUnsafe();
    const result = await writer(db);
    db.meta.updatedAtUtc = nowIso();
    await writeDbUnsafe(db);
    return result;
  });
}

function sortTaskLogs(taskLogs: InkInternalAgentTaskLog[]) {
  taskLogs.sort((left, right) => {
    const scheduledDiff =
      Date.parse(left.scheduledForUtc) - Date.parse(right.scheduledForUtc);

    if (scheduledDiff !== 0) {
      return scheduledDiff;
    }

    return left.createdAtUtc.localeCompare(right.createdAtUtc);
  });
}

function minuteOfDayUtc(date: Date) {
  return date.getUTCHours() * 60 + date.getUTCMinutes();
}

function truncateToUtcMinute(date: Date) {
  return new Date(
    Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate(),
      date.getUTCHours(),
      date.getUTCMinutes(),
      0,
      0
    )
  );
}

function isClaimableTaskLog(taskLog: InkInternalAgentTaskLog, now: Date) {
  if (taskLog.state === "failed" || taskLog.state === "completed") {
    return false;
  }

  if (taskLog.failedAttempts >= MAX_FAILED_ATTEMPTS) {
    return false;
  }

  if (Date.parse(taskLog.scheduledForUtc) > now.getTime()) {
    return false;
  }

  if (
    taskLog.retryAfterUtc !== null &&
    Date.parse(taskLog.retryAfterUtc) > now.getTime()
  ) {
    return false;
  }

  if (taskLog.state === "queued") {
    return true;
  }

  if (taskLog.state === "running") {
    return (
      taskLog.claimedUntilUtc === null ||
      Date.parse(taskLog.claimedUntilUtc) <= now.getTime()
    );
  }

  return false;
}

function sanitizeRunAtMinuteOfDayUtc(value: number) {
  if (!Number.isInteger(value) || value < 0 || value > 1_439) {
    throw new Error("runAtMinuteOfDayUtc must be an integer between 0 and 1439");
  }

  return value;
}

function sanitizeSimulatedWorkMs(value: number | undefined) {
  if (value === undefined) {
    return 1_000;
  }

  if (!Number.isFinite(value) || value < 0) {
    throw new Error("simulatedWorkMs must be a non-negative number");
  }

  return Math.floor(value);
}

export function getFileDbPath() {
  return FILE_DB_PATH;
}

export function getUtcMinuteOfDay(date: Date) {
  return minuteOfDayUtc(date);
}

export function getUtcMinuteBucket(date: Date) {
  return truncateToUtcMinute(date);
}

export async function resetInkInternalAgentDb() {
  await withFileLock(async () => {
    await writeDbUnsafe(defaultDb());
  });
}

export async function getInkInternalAgentDbSnapshot() {
  return withDbRead((db) => structuredClone(db));
}

export async function createInkInternalAgent(input: CreateInkInternalAgentInput) {
  const createdAt = new Date();

  return withDbWrite((db) => {
    const inkInternalAgent: InkInternalAgent = {
      id: randomUUID(),
      name: input.name,
      runAtMinuteOfDayUtc: sanitizeRunAtMinuteOfDayUtc(
        input.runAtMinuteOfDayUtc
      ),
      status: input.status ?? "active",
      simulatedWorkMs: sanitizeSimulatedWorkMs(input.simulatedWorkMs),
      createdAtUtc: nowIso(createdAt),
      updatedAtUtc: nowIso(createdAt),
      lastHelloAtUtc: null,
    };

    db.inkInternalAgents.push(inkInternalAgent);
    return inkInternalAgent;
  });
}

export async function findEligibleInkInternalAgentsForMinute(
  scheduledForUtc: Date
) {
  const bucket = truncateToUtcMinute(scheduledForUtc);
  const scheduledForMs = bucket.getTime();

  return withDbRead((db) =>
    db.inkInternalAgents
      .filter(
        (inkInternalAgent) =>
          inkInternalAgent.status === "active" &&
          inkInternalAgent.runAtMinuteOfDayUtc === minuteOfDayUtc(bucket) &&
          Date.parse(inkInternalAgent.createdAtUtc) < scheduledForMs
      )
      .map((inkInternalAgent) => structuredClone(inkInternalAgent))
  );
}

export async function materializeInkInternalAgentTaskLogsForMinute(
  scheduledForUtc: Date,
  inkInternalAgents: InkInternalAgent[]
): Promise<ScannerMaterializeResult> {
  const bucketIso = nowIso(truncateToUtcMinute(scheduledForUtc));

  return withDbWrite((db) => {
    let insertedCount = 0;
    let existingCount = 0;
    const taskLogIds: string[] = [];

    for (const inkInternalAgent of inkInternalAgents) {
      const existingTaskLog = db.inkInternalAgentTaskLogs.find(
        (taskLog) =>
          taskLog.inkInternalAgentId === inkInternalAgent.id &&
          taskLog.scheduledForUtc === bucketIso
      );

      if (existingTaskLog) {
        existingCount += 1;
        taskLogIds.push(existingTaskLog.id);
        continue;
      }

      const createdAtUtc = nowIso();
      const taskLog: InkInternalAgentTaskLog = {
        id: randomUUID(),
        inkInternalAgentId: inkInternalAgent.id,
        scheduledForUtc: bucketIso,
        state: "queued",
        attemptCount: 0,
        failedAttempts: 0,
        claimedUntilUtc: null,
        claimedByTaskRunId: null,
        retryAfterUtc: null,
        completedAtUtc: null,
        failedAtUtc: null,
        lastFailureCode: null,
        lastFailureMessage: null,
        failures: [],
        createdAtUtc,
        updatedAtUtc: createdAtUtc,
      };

      db.inkInternalAgentTaskLogs.push(taskLog);
      taskLogIds.push(taskLog.id);
      insertedCount += 1;
    }

    sortTaskLogs(db.inkInternalAgentTaskLogs);

    return {
      insertedCount,
      existingCount,
      taskLogIds,
    };
  });
}

export async function claimNextInkInternalAgentTaskLog(claimOwnerId: string) {
  const now = new Date();

  return withDbWrite((db) => {
    sortTaskLogs(db.inkInternalAgentTaskLogs);

    const taskLog = db.inkInternalAgentTaskLogs.find((candidate) =>
      isClaimableTaskLog(candidate, now)
    );

    if (!taskLog) {
      return null;
    }

    taskLog.state = "running";
    taskLog.attemptCount += 1;
    taskLog.claimedByTaskRunId = claimOwnerId;
    taskLog.claimedUntilUtc = nowIso(new Date(now.getTime() + CLAIM_LEASE_MS));
    taskLog.retryAfterUtc = null;
    taskLog.updatedAtUtc = nowIso(now);

    return structuredClone(taskLog);
  });
}

export async function getInkInternalAgentTaskLogById(taskLogId: string) {
  return withDbRead((db) => {
    const taskLog = db.inkInternalAgentTaskLogs.find(
      (candidate) => candidate.id === taskLogId
    );

    return taskLog ? structuredClone(taskLog) : null;
  });
}

export async function getInkInternalAgentById(inkInternalAgentId: string) {
  return withDbRead((db) => {
    const inkInternalAgent = db.inkInternalAgents.find(
      (candidate) => candidate.id === inkInternalAgentId
    );

    return inkInternalAgent ? structuredClone(inkInternalAgent) : null;
  });
}

export async function markInkInternalAgentTaskLogCompleted(
  taskLogId: string,
  claimOwnerId: string
) {
  const completedAt = new Date();

  return withDbWrite((db) => {
    const taskLog = db.inkInternalAgentTaskLogs.find(
      (candidate) => candidate.id === taskLogId
    );

    if (
      !taskLog ||
      taskLog.state !== "running" ||
      taskLog.claimedByTaskRunId !== claimOwnerId
    ) {
      return null;
    }

    taskLog.state = "completed";
    taskLog.completedAtUtc = nowIso(completedAt);
    taskLog.claimedByTaskRunId = null;
    taskLog.claimedUntilUtc = null;
    taskLog.retryAfterUtc = null;
    taskLog.updatedAtUtc = nowIso(completedAt);

    const inkInternalAgent = db.inkInternalAgents.find(
      (candidate) => candidate.id === taskLog.inkInternalAgentId
    );

    if (inkInternalAgent) {
      inkInternalAgent.lastHelloAtUtc = nowIso(completedAt);
      inkInternalAgent.updatedAtUtc = nowIso(completedAt);
    }

    return structuredClone(taskLog);
  });
}

export async function recordInkInternalAgentTaskLogFailure(
  taskLogId: string,
  claimOwnerId: string,
  code: InkInternalAgentTaskLogFailureCode,
  message: string
): Promise<InkInternalAgentTaskLogFailureResult> {
  const failedAt = new Date();

  return withDbWrite((db) => {
    const taskLog = db.inkInternalAgentTaskLogs.find(
      (candidate) => candidate.id === taskLogId
    );

    if (!taskLog) {
      return { outcome: "missing" };
    }

    if (
      taskLog.state !== "running" ||
      taskLog.claimedByTaskRunId !== claimOwnerId
    ) {
      return { outcome: "stale" };
    }

    taskLog.failedAttempts += 1;
    taskLog.lastFailureCode = code;
    taskLog.lastFailureMessage = message;
    taskLog.failures.push({
      attemptNo: taskLog.attemptCount,
      atUtc: nowIso(failedAt),
      code,
      message,
    });
    taskLog.claimedByTaskRunId = null;
    taskLog.claimedUntilUtc = null;
    taskLog.updatedAtUtc = nowIso(failedAt);

    if (taskLog.failedAttempts >= MAX_FAILED_ATTEMPTS) {
      taskLog.state = "failed";
      taskLog.failedAtUtc = nowIso(failedAt);
      taskLog.retryAfterUtc = null;

      return {
        outcome: "failed",
        taskLog: structuredClone(taskLog),
      };
    }

    taskLog.state = "queued";
    taskLog.retryAfterUtc = nowIso(
      new Date(failedAt.getTime() + RETRY_BACKOFF_MS)
    );

    return {
      outcome: "requeued",
      taskLog: structuredClone(taskLog),
    };
  });
}

export async function expireOldInkInternalAgentTaskLogs() {
  const cutoff = new Date(Date.now() - TOO_LATE_AFTER_MS);
  const cutoffMs = cutoff.getTime();

  return withDbWrite((db) => {
    let expiredCount = 0;
    const expiredTaskLogIds: string[] = [];

    for (const taskLog of db.inkInternalAgentTaskLogs) {
      if (taskLog.state === "completed" || taskLog.state === "failed") {
        continue;
      }

      if (Date.parse(taskLog.scheduledForUtc) >= cutoffMs) {
        continue;
      }

      taskLog.state = "failed";
      taskLog.failedAtUtc = nowIso();
      taskLog.claimedByTaskRunId = null;
      taskLog.claimedUntilUtc = null;
      taskLog.retryAfterUtc = null;
      taskLog.lastFailureCode = "TOO_LATE_TO_EXECUTE";
      taskLog.lastFailureMessage = "Too late to execute";
      taskLog.failures.push({
        attemptNo: taskLog.attemptCount,
        atUtc: taskLog.failedAtUtc,
        code: "TOO_LATE_TO_EXECUTE",
        message: "Too late to execute",
      });
      taskLog.updatedAtUtc = taskLog.failedAtUtc;
      expiredCount += 1;
      expiredTaskLogIds.push(taskLog.id);
    }

    return {
      cutoffUtc: nowIso(cutoff),
      expiredCount,
      expiredTaskLogIds,
    };
  });
}

export async function getInkInternalAgentTaskLogCounts(): Promise<PendingTaskLogCounts> {
  return withDbRead((db) => {
    const counts: PendingTaskLogCounts = {
      queued: 0,
      running: 0,
      failed: 0,
      completed: 0,
    };

    for (const taskLog of db.inkInternalAgentTaskLogs) {
      counts[taskLog.state] += 1;
    }

    return counts;
  });
}
