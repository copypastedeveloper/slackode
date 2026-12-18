import type { ChildProcess } from "node:child_process";

interface ServerDeps {
  configure: () => Promise<void>;
  spawn: () => ChildProcess;
  ready: () => Promise<void>;
  stop: (proc: ChildProcess) => Promise<void>;
}

/** Owns the shared OpenCode child across config reloads and shutdown. */
export function createServerSupervisor(deps: ServerDeps) {
  let current: ChildProcess | undefined;
  let stopping: Promise<void> | undefined;
  let shuttingDown = false;
  let restarting: Promise<void> | undefined;

  async function startServer(): Promise<void> {
    if (shuttingDown) return;
    const proc = deps.spawn();
    current = proc;
    proc.once("exit", (code, signal) => {
      console.log(`[server] OpenCode exited (code=${code}, signal=${signal})`);
      // A forced stop can return before the old child's exit event arrives.
      if (current !== proc) return;
      current = undefined;
      console.warn("[server] Unexpected exit — restarting automatically...");
      startServer().catch((err) => {
        console.error("[server] Auto-restart failed:", err);
      });
    });
    await deps.ready();
  }

  async function stopCurrent(): Promise<void> {
    const proc = current;
    if (!proc) return stopping;
    current = undefined;
    stopping = deps.stop(proc);
    try {
      await stopping;
    } finally {
      stopping = undefined;
    }
  }

  /** Permanently stop the supervisor, including any queued replacements. */
  async function stopServer(): Promise<void> {
    shuttingDown = true;
    await stopCurrent();
  }

  async function waitForRestart(): Promise<void> {
    // A failed reload still releases waiting turns. Its caller receives the error.
    await restarting?.catch(() => {});
  }

  /** Reload the config in order and return the elapsed time in seconds. */
  async function restartServer(): Promise<number> {
    const start = Date.now();
    const reload = waitForRestart().then(async () => {
      if (shuttingDown) return;
      await deps.configure();
      await stopCurrent();
      await startServer();
    });

    restarting = reload;
    try {
      await reload;
      return (Date.now() - start) / 1000;
    } finally {
      if (restarting === reload) restarting = undefined;
    }
  }

  return { startServer, stopServer, restartServer, waitForRestart, isRestarting: () => !!restarting };
}
