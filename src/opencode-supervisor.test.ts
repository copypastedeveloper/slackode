import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { test } from "node:test";
import { createServerSupervisor } from "./opencode-supervisor.js";

function setup(overrides: Partial<Parameters<typeof createServerSupervisor>[0]> = {}) {
  const children: ChildProcess[] = [];
  const server = createServerSupervisor({
    configure: async () => {},
    spawn: () => {
      const proc = new ChildProcess();
      children.push(proc);
      return proc;
    },
    ready: async () => {},
    stop: async (proc) => { proc.emit("exit", null, "SIGTERM"); },
    ...overrides,
  });
  return { ...server, children };
}

test("recovers unexpected exits before and after a managed restart", async () => {
  const server = setup();
  await server.startServer();
  server.children[0].emit("exit", null, "SIGKILL");
  assert.equal(server.children.length, 2);

  await server.restartServer();
  assert.equal(server.children.length, 3);
  server.children[2].emit("exit", null, "SIGKILL");
  assert.equal(server.children.length, 4);

  await server.stopServer();
  assert.equal(server.children.length, 4);
});

test("a late exit cannot displace the replacement or trigger another spawn", async () => {
  const server = setup({ stop: async () => {} });
  await server.startServer();
  await server.restartServer();
  server.children[0].emit("exit", null, "SIGKILL");
  assert.equal(server.children.length, 2);
  server.children[1].emit("exit", 1, null);
  assert.equal(server.children.length, 3);
});

test("shutdown during a managed stop prevents the pending replacement", async () => {
  let release!: () => void;
  let stopping!: () => void;
  const started = new Promise<void>((resolve) => { stopping = resolve; });
  const server = setup({
    stop: async () => {
      stopping();
      await new Promise<void>((resolve) => { release = resolve; });
    },
  });
  await server.startServer();
  const reload = server.restartServer();
  await started;
  const shutdown = server.stopServer();
  release();
  await Promise.all([reload, shutdown]);
  assert.equal(server.children.length, 1);
  assert.equal(server.isRestarting(), false);
});

test("overlapping reloads stop each child once, in order", async () => {
  const stopped: ChildProcess[] = [];
  const server = setup({ stop: async (proc) => { stopped.push(proc); } });
  await server.startServer();
  const first = server.restartServer();
  const second = server.restartServer();
  assert.equal(server.isRestarting(), true);
  await server.waitForRestart();
  assert.equal(server.isRestarting(), false);
  assert.equal(server.children.length, 3);
  assert.equal(stopped.length, 2);
  assert.equal(stopped[0], server.children[0]);
  assert.equal(stopped[1], server.children[1]);
  await Promise.all([first, second]);
});

test("config errors reach the caller and release waiters without losing supervision", async () => {
  const server = setup({ configure: async () => { throw new Error("bad config"); } });
  await server.startServer();
  const reload = server.restartServer();
  await Promise.all([assert.rejects(reload, /bad config/), server.waitForRestart()]);
  assert.equal(server.isRestarting(), false);
  assert.equal(server.children.length, 1);
  server.children[0].emit("exit", 1, null);
  assert.equal(server.children.length, 2);
});
