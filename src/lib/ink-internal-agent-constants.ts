export const MAX_FAILED_ATTEMPTS = 2;
export const PER_LOG_TIMEOUT_MS = 8 * 60 * 1000;
export const TOO_LATE_AFTER_MS = 90 * 24 * 60 * 60 * 1000;

export const CLAIM_LEASE_MS = 10 * 60 * 1000;
export const RETRY_BACKOFF_MS = 60 * 1000;
export const DRAINERS_PER_SCAN = 5;
export const DRAINER_LOOP_LIMIT = 25;
export const PROCESSOR_TASK_MAX_DURATION_SECONDS = 10 * 60;
export const DRAINER_TASK_MAX_DURATION_SECONDS = 15 * 60;
export const FILE_DB_PATH_SEGMENTS = ["data", "ink-internal-agent-db.json"] as const;
