export type InkInternalAgentStatus = "active" | "idle";

export type InkInternalAgentTaskLogState =
  | "queued"
  | "running"
  | "completed"
  | "failed";

export type InkInternalAgentTaskLogFailureCode =
  | "ITEM_IDLE_AT_EXECUTION"
  | "PROCESSING_ERROR"
  | "PROCESSING_TIMEOUT"
  | "TOO_LATE_TO_EXECUTE";

export type InkInternalAgent = {
  id: string;
  name: string;
  runAtMinuteOfDayUtc: number;
  status: InkInternalAgentStatus;
  simulatedWorkMs: number;
  createdAtUtc: string;
  updatedAtUtc: string;
  lastHelloAtUtc: string | null;
};

export type InkInternalAgentTaskLogFailure = {
  attemptNo: number;
  atUtc: string;
  code: InkInternalAgentTaskLogFailureCode;
  message: string;
};

export type InkInternalAgentTaskLog = {
  id: string;
  inkInternalAgentId: string;
  scheduledForUtc: string;
  state: InkInternalAgentTaskLogState;
  attemptCount: number;
  failedAttempts: number;
  claimedUntilUtc: string | null;
  claimedByTaskRunId: string | null;
  retryAfterUtc: string | null;
  completedAtUtc: string | null;
  failedAtUtc: string | null;
  lastFailureCode: InkInternalAgentTaskLogFailureCode | null;
  lastFailureMessage: string | null;
  failures: InkInternalAgentTaskLogFailure[];
  createdAtUtc: string;
  updatedAtUtc: string;
};

export type InkInternalAgentDb = {
  meta: {
    version: 1;
    createdAtUtc: string;
    updatedAtUtc: string;
  };
  inkInternalAgents: InkInternalAgent[];
  inkInternalAgentTaskLogs: InkInternalAgentTaskLog[];
};

export type InkInternalAgentTaskLogFailureResult =
  | {
      outcome: "requeued";
      taskLog: InkInternalAgentTaskLog;
    }
  | {
      outcome: "failed";
      taskLog: InkInternalAgentTaskLog;
    }
  | {
      outcome: "missing" | "stale";
    };
