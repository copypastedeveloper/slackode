import { spawn, type ChildProcess } from "node:child_process";
import { createOpencodeClient } from "@opencode-ai/sdk";
import { createServerSupervisor } from "./opencode-supervisor.js";
import { writeOpencodeConfig } from "./opencode-config.js";
import { HOSTNAME, QA_SERVER_PORT, waitForHealth } from "./constants.js";

const PORT = QA_SERVER_PORT;
const HEALTH_URL = `http://${HOSTNAME}:${PORT}/global/health`;

let repoDir: string;

const supervisor = createServerSupervisor({
  configure: () => writeOpencodeConfig(repoDir),
  spawn: spawnServer,
  ready: () => waitForHealth({ url: HEALTH_URL, label: "OpenCode server" }),
  stop: stopChild,
});
export const { startServer, stopServer, waitForRestart, isRestarting } = supervisor;

export async function restartServer(): Promise<number> {
  // In a pure Harness installation the worker reads the registry on every run.
  return repoDir ? supervisor.restartServer() : 0;
}

/**
 * Set the repo directory used for config generation and server cwd.
 */
export function setRepoDir(dir: string): void {
  repoDir = dir;
}

function spawnServer(): ChildProcess {
  if (!repoDir) throw new Error("setRepoDir() must be called before startServer()");

  console.log("[server] Starting OpenCode server...");
  const proc = spawn("opencode", ["serve", "--port", String(PORT), "--hostname", HOSTNAME], {
    cwd: repoDir,
    stdio: "inherit",
    env: process.env,
    detached: true,
  });

  proc.on("error", (err) => {
    console.error("[server] Failed to start OpenCode:", err);
  });

  return proc;
}

async function stopChild(proc: ChildProcess): Promise<void> {
  console.log("[server] Stopping OpenCode server...");

  // Try graceful shutdown via API first
  try {
    const client = createOpencodeClient({ baseUrl: `http://${HOSTNAME}:${PORT}` });
    await client.instance.dispose();
    console.log("[server] Dispose request sent.");
  } catch {
    // Server may already be dead — fall through to process kill
  }

  if (proc.exitCode !== null || proc.signalCode !== null) return;

  return new Promise<void>((resolve) => {
    // If dispose worked, the process should exit on its own.
    // Give it a few seconds, then escalate.
    const timeout = setTimeout(() => {
      console.warn("[server] Force killing OpenCode server (SIGKILL).");
      try { if (proc.pid) process.kill(-proc.pid, "SIGKILL"); } catch { /* already dead */ }
      try { proc.kill("SIGKILL"); } catch { /* already dead */ }
      resolve();
    }, 10_000);

    proc.once("exit", () => {
      clearTimeout(timeout);
      console.log("[server] OpenCode server stopped.");
      resolve();
    });

    // Also send SIGTERM to the process group as a belt-and-suspenders approach
    try {
      if (proc.pid) process.kill(-proc.pid, "SIGTERM");
    } catch {
      try { proc.kill("SIGTERM"); } catch { /* already dead */ }
    }
  });
}
