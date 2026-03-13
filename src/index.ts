import {
  createInkInternalAgent,
  getFileDbPath,
  getInkInternalAgentDbSnapshot,
  getUtcMinuteOfDay,
  resetInkInternalAgentDb,
} from "./lib/ink-internal-agent-db.ts";

function formatUtcMinuteOfDay(minuteOfDayUtc: number) {
  const hours = Math.floor(minuteOfDayUtc / 60)
    .toString()
    .padStart(2, "0");
  const minutes = (minuteOfDayUtc % 60).toString().padStart(2, "0");

  return `${hours}:${minutes} UTC`;
}

async function seedPocInkInternalAgents() {
  const now = new Date();
  const nextMinute = new Date(now.getTime() + 60_000);
  const nextMinuteOfDayUtc = getUtcMinuteOfDay(nextMinute);

  const created = await Promise.all([
    createInkInternalAgent({
      name: "POC Active Fast",
      runAtMinuteOfDayUtc: nextMinuteOfDayUtc,
      status: "active",
      simulatedWorkMs: 1_000,
    }),
    createInkInternalAgent({
      name: "POC Active Timeout",
      runAtMinuteOfDayUtc: nextMinuteOfDayUtc,
      status: "active",
      simulatedWorkMs: 8 * 60 * 1000 + 5_000,
    }),
    createInkInternalAgent({
      name: "POC Idle",
      runAtMinuteOfDayUtc: nextMinuteOfDayUtc,
      status: "idle",
      simulatedWorkMs: 1_000,
    }),
  ]);

  console.log("Seeded POC inkInternalAgents", {
    dbPath: getFileDbPath(),
    minuteBucket: formatUtcMinuteOfDay(nextMinuteOfDayUtc),
    created,
  });
}

async function showDbSnapshot() {
  const snapshot = await getInkInternalAgentDbSnapshot();

  console.log(
    JSON.stringify(
      {
        dbPath: getFileDbPath(),
        ...snapshot,
      },
      null,
      2
    )
  );
}

async function main() {
  const command = process.argv[2] ?? "help";

  switch (command) {
    case "seed":
      await seedPocInkInternalAgents();
      return;
    case "show":
      await showDbSnapshot();
      return;
    case "reset":
      await resetInkInternalAgentDb();
      console.log(`Reset POC DB at ${getFileDbPath()}`);
      return;
    default:
      console.log("Available POC commands:");
      console.log("  bun run src/index.ts seed   # seed next-minute inkInternalAgents");
      console.log("  bun run src/index.ts show   # print the current JSON DB");
      console.log("  bun run src/index.ts reset  # reset the JSON DB");
      console.log("  bun run dev:local           # start Trigger.dev locally");
  }
}

await main();
