# Trigger.dev Bun inkInternalAgent POC

This project was created with `bun init --yes` and then wired for Trigger.dev. It now contains a local-only POC for recurring `inkInternalAgent` processing using:

- a scanner schedule every minute
- drainer and processor Trigger.dev tasks
- a file-backed JSON DB for testing

Core task file:

- `src/trigger/ink-internal-agent.ts`

POC storage:

- `data/ink-internal-agent-db.json`

Important: the current file-backed DB is for local development only. It is not a valid persistence layer for Trigger.dev Cloud deployment.

## Env workflow

This project now follows the same env-copy approach as your `xpoll-server` project.

- `src/env/.env.local`
- `src/env/.env.development`
- `src/env/.env.production`

Each run script copies one of those files to root `.env` before starting Trigger.dev.

Examples:

```bash
bun run dev:local
bun run dev:development
bun run deploy:staging
bun run deploy:production
```

The existing generic commands still work:

```bash
bun run dev:trigger
bun run deploy:trigger
```

They are aliases for `dev:local` and `deploy:production`.

## What you need on the Trigger.dev website

Yes, you do need a Trigger.dev account and project in the dashboard.

1. Sign in at [trigger.dev](https://trigger.dev).
2. Create a project.
3. Open the project settings and copy the project ref.
4. Open the `API Keys` page and copy the DEV secret key.
5. Put both values into `src/env/.env.local`.

Your local env file should look like this:

```bash
TRIGGER_PROJECT_REF=proj_abc123
TRIGGER_SECRET_KEY=tr_dev_xxxxxxxxxx
```

`TRIGGER_PROJECT_REF` identifies your Trigger.dev project. `TRIGGER_SECRET_KEY` authenticates local development against that project.

## Local setup

1. Install dependencies:

```bash
bun install
```

2. Log the Trigger.dev CLI into your account:

```bash
bun run login:trigger
```

That opens your browser and connects the CLI to your Trigger.dev account.

3. Start the Trigger.dev dev server:

```bash
bun run dev:local
```

That copies `src/env/.env.local` to `.env` and then runs `trigger dev`.

In development, scheduled tasks only run while `trigger dev` is active.

## POC data commands

Reset the local JSON DB:

```bash
bun run db:reset
```

Seed three demo `inkInternalAgent` records for the next UTC minute:

```bash
bun run db:seed
```

This seeds:

- one active fast record
- one active timeout record
- one idle record

Show the current JSON DB:

```bash
bun run db:show
```

Recommended local test flow:

```bash
bun run db:reset
bun run db:seed
bun run dev:local
```

Then wait for the next UTC minute bucket to be scanned and open `Runs` in Trigger.dev.

## What the POC does

The minute scanner:

- runs every minute
- finds active `inkInternalAgent` records for that UTC minute
- materializes `inkInternalAgentTaskLog` rows into the JSON DB
- spawns bounded drainer tasks

The drainer:

- claims pending task logs
- dispatches the processor task
- keeps looping for a bounded number of claims

The processor:

- executes one task log
- fails if the `inkInternalAgent` is idle at execution time
- times out after 8 minutes
- permanently fails after 2 failed attempts

The cleanup schedule:

- runs at midnight UTC
- marks unfinished logs older than 90 days as `TOO_LATE_TO_EXECUTE`

## Where to look locally

1. `Runs` shows scanner, drainer, and processor executions.
2. `Tasks` shows:
   - `scan-current-ink-internal-agent-minute`
   - `drain-ink-internal-agent-task-logs`
   - `process-ink-internal-agent-task-log`
   - `expire-old-ink-internal-agent-task-logs`
3. `bun run db:show` shows the durable local task log state.

## Deployment note

Do not treat this exact implementation as production-deployable.

If you later want to run it on Trigger.dev Cloud, replace the JSON file DB with a real shared store such as MongoDB or Postgres first.

## Notes

- Full architecture notes are in `docs/ink-internal-agent-trigger-plan.md`.
- The POC uses UTC everywhere.
- The scanner does not catch up for downtime in V1.
