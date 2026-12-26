import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const present = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/** Older shared checkouts lost all of .agents during sync. Restore just tracked
 * skills from the index if that directory is absent. Never overwrite an existing file. */
export function restoreMissingSkills(dir: string) {
  if (present(join(dir, ".agents")) || !present(join(dir, ".git"))) return;
  const options = { cwd: dir, timeout: 10_000 };
  const paths = execFileSync("git", ["ls-files", "-z", "--", ".agents/skills/"], options);
  if (paths.length) execFileSync("git", ["checkout-index", "-z", "--stdin"], { ...options, input: paths });
}

/** Coding worktrees retain their agent profiles. Shared Q&A checkouts only
 * retain skill libraries, never repo-supplied agents, plugins or hooks. */
export function cleanRepoConfig(dir: string, mode: "shared" | "coding") {
  if (mode === "shared" && present(join(dir, ".agents"))?.isSymbolicLink()) rmSync(join(dir, ".agents"));
  for (const path of [".opencode", ".agents", ".agents/rules"]) {
    if (present(join(dir, path))?.isSymbolicLink()) throw new Error("Linked worktree configuration directory");
  }
  const remove = (relative: string) => rmSync(join(dir, relative), { recursive: true, force: true });
  for (const name of ["plugin", "plugins", "opencode.json", ".opencode"]) remove(".opencode/" + name);
  if (mode === "coding") return;

  remove(".opencode/agents");
  remove(".opencode/agent");
  if (present(join(dir, ".claude"))?.isSymbolicLink()) remove(".claude");
  for (const name of ["agents", "commands", "hooks", "settings.json", "settings.local.json"]) {
    remove(".claude/" + name);
  }
  const agents = join(dir, ".agents");
  if (present(agents)?.isDirectory()) {
    for (const entry of readdirSync(agents, { withFileTypes: true })) {
      if (!["skills", "rules"].includes(entry.name) || !entry.isDirectory()) remove(join(".agents", entry.name));
    }
  } else if (present(agents)) {
    remove(".agents");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir || !isAbsolute(dir) || !present(join(dir, ".git"))?.isDirectory()) {
    throw new Error("Expected the absolute path of a managed Git checkout");
  }
  cleanRepoConfig(dir, "shared");
}
