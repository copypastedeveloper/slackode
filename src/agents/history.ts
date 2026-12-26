import { existsSync, mkdirSync, statSync } from "node:fs";
import { chmod, copyFile, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { getDb } from "../db/index.js";

export function historyPath(): string {
  return resolve(process.env.HARNESS_DB_PATH || join(dirname(getDb().name), "harness.db"));
}

/** SQLite runs on local disk. Only complete backup files travel to the snapshot volume.
 * Use one application writer per directory. The app DB stores the last acknowledged
 * revision and the worker refuses a restored thread that has fallen behind it. */
export async function startHistorySnapshots() {
  const directory = process.env.HARNESS_SNAPSHOT_DIR;
  if (!directory) return;
  if (!process.env.HARNESS_DB_PATH) throw new Error("HARNESS_SNAPSHOT_DIR requires a local HARNESS_DB_PATH");
  const local = historyPath();
  const snapshot = resolve(directory, "harness-snapshot.db");
  if (local === snapshot || local === resolve(getDb().name) || snapshot === resolve(getDb().name)) {
    throw new Error("Harness history, snapshots and application state need distinct files");
  }
  mkdirSync(dirname(local), {recursive: true});
  mkdirSync(directory, {recursive: true});
  const temporary = async (root: string, fn: (path: string) => Promise<void>) => {
    const dir = await mkdtemp(join(root, ".history-"));
    try {
      await fn(join(dir, "copy.db"));
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  };
  if (!existsSync(local) && existsSync(snapshot)) {
    if (["-wal", "-shm", "-journal"].some(s => existsSync(local + s))) {
      throw new Error("Resolve orphaned Harness SQLite files before restoring");
    }
    await temporary(dirname(local), async path => {
      await copyFile(snapshot, path);
      await chmod(path, 0o600);
      const db = new Database(path, {fileMustExist: true});
      try {
        db.prepare("SELECT revision FROM conversation_records LIMIT 1").get();
        if (db.pragma("quick_check", {simple: true}) !== "ok") throw new Error("Invalid Harness snapshot");
      } finally {
        db.close();
      }
      await rename(path, local);
    });
  }

  let previous: string | undefined;
  let pending: Promise<void> | undefined;
  async function publish() {
    if (!existsSync(local)) return;
    const stamp = [local, local + "-wal"].map(file => {
      const stat = statSync(file, {throwIfNoEntry: false, bigint: true});
      return stat ? `${stat.size}/${stat.mtimeNs}` : "";
    }).join("|");
    if (previous === stamp) return;
    await temporary(dirname(local), async path => {
      const db = new Database(local, {readonly: true, fileMustExist: true});
      try {
        db.prepare("SELECT revision FROM conversation_records LIMIT 1").get();
        await db.backup(path);
      } finally {
        db.close();
      }
      await chmod(path, 0o600);
      await temporary(dirname(snapshot), async upload => {
        await copyFile(path, upload);
        await rename(upload, snapshot);
      });
    });
    previous = stamp;
  }
  function save() {
    return pending ??= publish().finally(() => { pending = undefined; });
  }
  const interval = setInterval(() => {
    void save().catch(err => console.error("[harness] History snapshot failed", err));
  }, 15 * 60_000);
  interval.unref();
  return {
    save,
    async stop() {
      clearInterval(interval);
      await pending?.catch(() => {});
      await save();
    },
  };
}
