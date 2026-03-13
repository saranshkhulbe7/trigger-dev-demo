import { defineConfig } from "@trigger.dev/sdk";

const FALLBACK_PROJECT_REF = "proj_placeholder";

function loadEnvFileFromCli() {
  const envFileArg = process.argv.find((arg) => arg.startsWith("--env-file"));

  if (envFileArg?.includes("=")) {
    const [, value] = envFileArg.split("=", 2);
    return value;
  }

  const envFileIndex = process.argv.indexOf("--env-file");
  if (envFileIndex !== -1) {
    return process.argv[envFileIndex + 1];
  }

  return ".env";
}

if (!process.env.TRIGGER_PROJECT_REF) {
  const envFile = loadEnvFileFromCli();

  try {
    process.loadEnvFile(envFile);
  } catch {
    // Trigger.dev will still surface a clear error below if the project ref is missing.
  }
}

// Trigger.dev imports this config again inside managed deploy workers, where your local
// .env file is not available. Use a harmless fallback here and let the CLI-provided
// project ref override it during normal dev/deploy commands.
const project = process.env.TRIGGER_PROJECT_REF ?? FALLBACK_PROJECT_REF;

export default defineConfig({
  project,
  dirs: ["./src/trigger"],
  runtime: "node",
  maxDuration: 900,
  enableConsoleLogging: true,
});
