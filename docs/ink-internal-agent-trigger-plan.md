# inkInternalAgent Trigger.dev Plan

## Purpose

This document defines the V1 Trigger.dev design for running recurring `inkInternalAgent` work safely and predictably.

The design is intentionally simple:

- no catch-up for minutes missed during scheduler downtime
- full guarantee only for minutes that were actually materialized while the scheduler was up
- some delay under backlog is acceptable
- duplicate external side effects are acceptable in rare retry/crash scenarios
- for this POC, persistence is a local file-backed JSON DB, not MongoDB

## Terminology

- `inkInternalAgent`
  A recurring job definition stored in the application persistence layer.
- `inkInternalAgentTaskLog`
  One concrete execution record for one `inkInternalAgent` occurrence at one UTC minute.
- `scanner`
  The scheduled Trigger.dev task that runs every minute and materializes work for the current UTC minute.
- `drainer`
  A normal Trigger.dev task that pulls pending `inkInternalAgentTaskLog` rows from the persistence layer and dispatches execution.
- `processor`
  A normal Trigger.dev task that processes exactly one `inkInternalAgentTaskLog`.

## V1 Policy

### Guarantees

- If the scanner successfully runs for a minute, all eligible `inkInternalAgent` rows for that minute are materialized into `inkInternalAgentTaskLog`.
- Once a `inkInternalAgentTaskLog` row exists, it will eventually become one of:
  - `completed`
  - `failed`
- If the scanner is down for a minute, that minute is intentionally skipped forever.

### Non-goals

- No catch-up across scheduler downtime
- No exactly-once guarantee for external side effects
- No automatic replay of permanently failed task logs

## Trigger.dev Tasks

### 1. `scanCurrentInkInternalAgentMinute`

- Type: scheduled task
- Cron: `* * * * *`
- Responsibility:
  - determine the exact UTC minute bucket for the scheduled run
  - find all active `inkInternalAgent` rows due in that minute
  - upsert `inkInternalAgentTaskLog` rows for that minute
  - trigger a bounded number of drainers

### 2. `drainInkInternalAgentTaskLogs`

- Type: normal task
- Responsibility:
  - claim one pending `inkInternalAgentTaskLog` at a time
  - dispatch `processInkInternalAgentTaskLog`
  - continue claiming until no more claimable rows remain or a local loop limit is reached

### 3. `processInkInternalAgentTaskLog`

- Type: normal task
- Responsibility:
  - process exactly one claimed `inkInternalAgentTaskLog`
  - enforce the 8-minute per-log timeout
  - mark the log as completed or failed

### 4. `expireOldInkInternalAgentTaskLogs`

- Type: scheduled task
- Cron: once every midnight UTC
- Responsibility:
  - find unfinished task logs older than 90 days
  - mark them permanently failed with reason `TOO_LATE_TO_EXECUTE`

## Why 3 Runtime Tasks Instead of 2

The 8-minute rule applies to a single log execution, not to the whole drainer loop.

If the drainer itself is hard-killed after 8 minutes:

- it may not get a chance to persist failure state
- it may lose context about which row was being processed
- it cannot cleanly move to the next row

So the 8-minute timeout is enforced inside `processInkInternalAgentTaskLog`, which processes one log only.

## POC Persistence

For the current implementation inside this repository:

- the DB is a JSON file at `data/ink-internal-agent-db.json`
- it is protected by a simple lock file for local concurrency
- it is suitable only for local development and POC work
- it is not a valid production persistence model for Trigger.dev Cloud deployment

The logical collection names stay the same so the file DB can later be replaced by MongoDB with minimal design changes.

## Collections

## `inkInternalAgent`

Recurring schedule definition.

Suggested fields:

```ts
type InkInternalAgent = {
  _id: ObjectId;
  runAtMinuteOfDayUtc: number; // 0..1439
  status: "active" | "idle";
  createdAtUtc: Date;
  updatedAtUtc: Date;
};
```

Notes:

- `runAtMinuteOfDayUtc` is preferred over storing a full UTC `Date`, because the schedule repeats daily.
- Example:
  - `14:03 UTC` => `14 * 60 + 3 = 843`

## `inkInternalAgentTaskLog`

One concrete occurrence of one `inkInternalAgent`.

Suggested fields:

```ts
type InkInternalAgentTaskLog = {
  _id: ObjectId;
  inkInternalAgentId: ObjectId;
  scheduledForUtc: Date;
  state: "queued" | "running" | "completed" | "failed";
  attemptCount: number;
  failedAttempts: number;
  claimedUntilUtc: Date | null;
  claimedByTaskRunId: string | null;
  completedAtUtc: Date | null;
  failedAtUtc: Date | null;
  lastFailureCode: FailureCode | null;
  lastFailureMessage: string | null;
  retryAfterUtc: Date | null;
  failures: Array<{
    attemptNo: number;
    atUtc: Date;
    code: FailureCode;
    message: string;
  }>;
  createdAtUtc: Date;
  updatedAtUtc: Date;
};
```

Failure codes:

```ts
type FailureCode =
  | "ITEM_IDLE_AT_EXECUTION"
  | "PROCESSING_ERROR"
  | "PROCESSING_TIMEOUT"
  | "TOO_LATE_TO_EXECUTE";
```

## Indexes

### `inkInternalAgent`

- `{ status: 1, runAtMinuteOfDayUtc: 1, createdAtUtc: 1 }`

### `inkInternalAgentTaskLog`

- unique: `{ inkInternalAgentId: 1, scheduledForUtc: 1 }`
- claim/drain query:
  `{ state: 1, retryAfterUtc: 1, claimedUntilUtc: 1, scheduledForUtc: 1 }`
- cleanup query:
  `{ state: 1, scheduledForUtc: 1 }`

## State Model

`inkInternalAgentTaskLog.state`

- `queued`
  waiting to be claimed
- `running`
  currently leased by a processor flow
- `completed`
  finished successfully
- `failed`
  permanently failed, no further retries

Transitions:

- `queued -> running`
- `running -> completed`
- `running -> queued`
  on first failure
- `running -> failed`
  on second failure
- `queued -> failed`
  for rows older than 90 days
- `running -> failed`
  for rows older than 90 days if cleanup policy chooses to force-close expired work

## Core Rules

### Rule 1: UTC everywhere

All dates and comparisons use UTC:

- minute bucketing
- `scheduledForUtc`
- `createdAtUtc`
- `claimedUntilUtc`
- cleanup cutoffs

### Rule 2: Scan only the current scheduled minute

No catch-up window is used in V1.

If the scheduled minute was missed because the scanner was down, it is ignored forever.

### Rule 3: Only active agents are materialized

Scanner only creates task logs for:

- `status = "active"`

### Rule 4: Created-after-minute starts tomorrow

If `inkInternalAgent.createdAtUtc >= scheduledForUtc`, that occurrence is skipped.

This enforces the chosen policy:

- created before today’s occurrence => run today
- created after today’s occurrence => first run tomorrow

### Rule 5: Idle-at-execution counts as failure

If the scanner materialized a log while the agent was active, but the processor sees the current item as `idle` at execution time, that attempt fails.

### Rule 6: Maximum 2 failed attempts

- first failure => requeue once
- second failure => permanently fail

### Rule 7: Per-log timeout is 8 minutes

If one `inkInternalAgentTaskLog` execution exceeds 8 minutes:

- mark failure code `PROCESSING_TIMEOUT`
- count the attempt
- after second failure, mark permanently failed

### Rule 8: Older than 90 days is too late

If a task log remains unfinished for more than 90 days:

- mark as permanently failed
- failure code: `TOO_LATE_TO_EXECUTE`

## Scanner Design

## Scheduled Minute Bucket

The scanner must use the scheduled task timestamp bucket, not raw wall clock at execution time.

For example:

- Trigger.dev scheduled timestamp: `2026-03-13T14:03:00Z`
- scanner should materialize exactly the `14:03 UTC` bucket

Derived values:

```ts
scheduledForUtc = 2026-03-13T14:03:00.000Z
minuteOfDayUtc = 14 * 60 + 3 = 843
```

## Scanner Query

Scanner finds all matching `inkInternalAgent` rows:

```ts
{
  status: "active",
  runAtMinuteOfDayUtc: minuteOfDayUtc,
  createdAtUtc: { $lt: scheduledForUtc }
}
```

## Scanner Write

For each matching row, upsert:

```ts
{
  inkInternalAgentId,
  scheduledForUtc
}
```

Initial values:

```ts
{
  state: "queued",
  attemptCount: 0,
  failedAttempts: 0,
  claimedUntilUtc: null,
  claimedByTaskRunId: null,
  completedAtUtc: null,
  failedAtUtc: null,
  lastFailureCode: null,
  lastFailureMessage: null,
  retryAfterUtc: null,
  failures: [],
  createdAtUtc: now,
  updatedAtUtc: now
}
```

The unique index on `(inkInternalAgentId, scheduledForUtc)` makes scanner retries safe.

## Scanner Output

After successful materialization, scanner triggers a bounded number of drainers.

Suggested starting point:

- `10` drainers per scanner run

This number can be adjusted later.

## Drainer Design

The drainer does not do the item business work directly. It claims logs and dispatches single-log processors.

This keeps timeout and failure handling simple.

## Claimable Log Conditions

```ts
{
  state: "queued",
  failedAttempts: { $lt: 2 },
  scheduledForUtc: { $lte: nowUtc },
  $or: [
    { retryAfterUtc: null },
    { retryAfterUtc: { $lte: nowUtc } }
  ],
  $or: [
    { claimedUntilUtc: null },
    { claimedUntilUtc: { $lte: nowUtc } }
  ]
}
```

## Claim Update

Atomic `findOneAndUpdate`:

```ts
{
  $set: {
    state: "running",
    claimedUntilUtc: nowPlusLease,
    claimedByTaskRunId: currentTriggerRunId,
    updatedAtUtc: nowUtc
  },
  $inc: {
    attemptCount: 1
  }
}
```

Suggested lease:

- `10 minutes`

That is longer than the expected max single-log runtime of 8 minutes.

## Drainer Loop

Each drainer:

1. claims one task log
2. triggers `processInkInternalAgentTaskLog` for that log
3. repeats until no more claimable logs or loop limit reached

Suggested loop limit:

- `50` to `200` dispatches per drainer run

This prevents a single drainer from becoming effectively infinite.

## Processor Design

`processInkInternalAgentTaskLog` handles one claimed task log only.

Steps:

1. load the task log by id
2. load the corresponding `inkInternalAgent`
3. if missing or `idle`, record failure `ITEM_IDLE_AT_EXECUTION`
4. otherwise run the business work
5. enforce an 8-minute application-level timeout
6. on success, mark completed
7. on failure, record failure and either requeue once or permanently fail

## Success Path

Update:

```ts
{
  state: "completed",
  completedAtUtc: nowUtc,
  claimedUntilUtc: null,
  claimedByTaskRunId: null,
  updatedAtUtc: nowUtc
}
```

## Failure Path

On failure:

- append a failure entry to `failures`
- increment `failedAttempts`
- set `lastFailureCode`
- set `lastFailureMessage`
- clear the lease fields

If `failedAttempts` becomes `1`:

```ts
{
  state: "queued",
  retryAfterUtc: nowUtc + backoff,
  updatedAtUtc: nowUtc
}
```

Suggested backoff:

- `5 minutes`

If `failedAttempts` becomes `2`:

```ts
{
  state: "failed",
  failedAtUtc: nowUtc,
  retryAfterUtc: null,
  updatedAtUtc: nowUtc
}
```

## Timeout Handling

Per-log execution must be wrapped in an 8-minute timeout.

If the timeout is reached:

- record failure code `PROCESSING_TIMEOUT`
- process using normal failure rules

The timeout should be application-level so Mongo state can be updated cleanly.

## Cleanup Design

## Midnight Cleanup Task

Run once every midnight UTC.

Find unfinished task logs older than 90 days:

```ts
{
  state: { $in: ["queued", "running"] },
  scheduledForUtc: { $lt: ninetyDaysAgoUtc }
}
```

For each match:

```ts
{
  state: "failed",
  failedAtUtc: nowUtc,
  lastFailureCode: "TOO_LATE_TO_EXECUTE",
  lastFailureMessage: "Too late to execute.",
  retryAfterUtc: null,
  claimedUntilUtc: null,
  claimedByTaskRunId: null,
  updatedAtUtc: nowUtc
}
```

## API Flow

When the application creates a new `inkInternalAgent`:

1. insert into `inkInternalAgent`
2. no Trigger.dev task needs to run immediately
3. first eligible occurrence is determined by scanner minute logic

Example:

- created at `2026-03-13T14:05:00Z`
- `runAtMinuteOfDayUtc = 843` (`14:03 UTC`)

Result:

- today’s `14:03` is skipped
- first run is tomorrow at `14:03 UTC`

## Dry Run Example

Assume:

- current time is `2026-03-13T14:00:00Z`
- no `inkInternalAgent` rows exist
- no `inkInternalAgentTaskLog` rows exist

### Step 1: API creates one agent

At `2026-03-13T14:01:20Z`, API inserts:

```json
{
  "_id": "42",
  "runAtMinuteOfDayUtc": 843,
  "status": "active",
  "createdAtUtc": "2026-03-13T14:01:20.000Z"
}
```

No task log is created immediately.

### Step 2: Scanner runs at 14:02

Minute bucket:

- `scheduledForUtc = 2026-03-13T14:02:00Z`
- `minuteOfDayUtc = 842`

The row does not match, so scanner creates nothing.

### Step 3: Scanner runs at 14:03

Minute bucket:

- `scheduledForUtc = 2026-03-13T14:03:00Z`
- `minuteOfDayUtc = 843`

Query matches because:

- `status = active`
- `runAtMinuteOfDayUtc = 843`
- `createdAtUtc < scheduledForUtc`

Scanner upserts one `inkInternalAgentTaskLog`:

```json
{
  "inkInternalAgentId": "42",
  "scheduledForUtc": "2026-03-13T14:03:00.000Z",
  "state": "queued",
  "attemptCount": 0,
  "failedAttempts": 0
}
```

Scanner triggers 10 drainers.

### Step 4: Drainer claims the log

Drainer atomically updates it to:

```json
{
  "state": "running",
  "attemptCount": 1,
  "claimedUntilUtc": "2026-03-13T14:13:00.000Z"
}
```

Then drainer triggers `processInkInternalAgentTaskLog`.

### Step 5A: Success case

Processor sees item still active and completes work in 1 second.

Result:

```json
{
  "state": "completed",
  "completedAtUtc": "2026-03-13T14:03:01.000Z"
}
```

### Step 5B: Idle-at-execution case

If the item became `idle` after scanner ran but before processor started:

- failure code: `ITEM_IDLE_AT_EXECUTION`
- `failedAttempts = 1`
- log requeues with `retryAfterUtc`

If the same thing happens again:

- `failedAttempts = 2`
- log becomes `failed`

### Step 5C: Timeout case

If processing exceeds 8 minutes:

- failure code: `PROCESSING_TIMEOUT`
- first timeout => one retry
- second timeout => permanent `failed`

## Operational Monitoring

Even in V1, these metrics should be tracked:

- count of `queued` task logs
- count of `running` task logs
- count of permanently `failed` task logs
- oldest non-completed `scheduledForUtc`
- scanner success count per hour/day
- cleanup task success count

## Known Tradeoffs

These are accepted in V1:

1. If scanner is down for a minute, that minute is skipped forever.
2. If scanner fails completely for a live minute and all retries fail, that minute may be lost.
3. External side effects may happen more than once in rare retry/crash cases.
4. Large bursts plus slow processing can create delay, but not loss after materialization.

## Recommended Starting Numbers

- scanner cron: `* * * * *`
- scanner concurrency: `1`
- drainers triggered per scanner run: `10`
- processor timeout per log: `8 minutes`
- claim lease: `10 minutes`
- retry backoff after first failure: `5 minutes`
- permanent failure after: `2 failed attempts`
- cleanup schedule: daily at midnight UTC
- stale cutoff: `90 days`

## Summary

This V1 design uses Trigger.dev as the orchestrator and MongoDB as the durable execution ledger.

The system is intentionally simple:

- recurring definitions live in `inkInternalAgent`
- concrete per-minute runs live in `inkInternalAgentTaskLog`
- one scanner schedule materializes the current UTC minute only
- drainers and processors handle backlog safely
- failures are capped at 2 attempts
- old unfinished logs are failed at 90 days

This design is a good fit for a first production version where:

- downtime catch-up is not required
- some delay is acceptable
- duplicate side effects are acceptable
- losing already-materialized work is not acceptable
