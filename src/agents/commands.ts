import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, readdir, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { snapshotEnvironment, withCodingContainer, type CodingCommand } from "./coding-sandbox.js";

// Matched against every path component by tar and passed to the Python file tools.
export const exclusions = [
  ".git", ".worktrees", ".env*", "opencode.json*", ".opencode/plugin*", "*.pem", "*.key",
  "*.db*", "*.sqlite*", "node_modules", ".local", ".aws", ".ssh", "auth.json", ".npmrc",
  ".netrc", ".git-credentials",
];

export function bashTool(multiple: boolean, outputs: "worktree" | "scratch" | "none") {
  const properties: Record<string, object> = { command: { type: "string" } };
  if (multiple) properties.repo = { type: "string", description: "Exact enabled repository name. Defaults to the primary checkout." };
  let description = "Run a command in a disposable snapshot of one repository. Use relative paths. " +
    "No git metadata, network or installed project dependencies. ";
  if (outputs === "worktree") {
    properties.persist = { type: "array", items: { type: "string" }, minItems: 1, maxItems: 64 };
    description += "Only the approved primary worktree accepts persist. List exact relative paths for formatters and " +
      "generators. Only those regular files are saved on success (64 files, 8 MiB total). Use delete_file for removals.";
  } else {
    description += "Repository changes are discarded.";
    if (outputs === "scratch") description += " Only top-level, nonhidden files in $SCRATCH_DIR persist across " +
      "successful commands in this job, including write_artifact outputs (64 files, 16 MiB total). Use the returned absolute paths for uploads.";
  }
  return { name: "bash", description, schema: { type: "object", properties, required: ["command"], additionalProperties: false } };
}

const maxOutput = 32_768;
const unpack = "set -eu; mkdir /tmp/repo; cd /tmp/repo; tar -xf -";
const bootstrap = unpack + '; exec /bin/bash -c "$1"';

// The host chooses every destination before launching Docker. Receive only
// positional contents from the sandbox, never host filenames or tar entries.
const codingBootstrap = `${unpack}
/bin/bash -c "$1" >&2
shift
total=0
for file in "$@"; do
  if [[ ! -f "$file" || -L "$file" || "$(realpath -e -- "$file")" != "$PWD/$file" ||
        "$(stat -c %h -- "$file")" != 1 ]]; then
    echo "Cannot save output. Each requested path must be a regular file without links." >&2
    exit 1
  fi
  total=$((total + $(stat -c %s -- "$file")))
  if (( total > 8388608 )); then
    echo "Cannot save more than 8 MiB of command outputs." >&2
    exit 1
  fi
  base64 -w 0 -- "$file"
  printf '\\0'
done
`;

function outputPaths(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 64 || value.some(path =>
    typeof path !== "string" || Buffer.byteLength(path) > 1024 || /[\x00-\x1f\x7f\\]/.test(path) ||
    path.split("/").some((part: string) => !part || part === "." || part === ".."))) {
    throw new Error("Invalid command output paths");
  }
  return value;
}

// The job's destination is fixed by the runner. Command output stays on stderr.
// stdout carries flat name/base64 pairs, never an archive to extract on the host.
// A NUL-terminated name and byte count precede each input file. An empty name
// ends the list. head reads exactly the file bytes, leaving the repo tar intact.
const jobBootstrap = `set -eu
export SCRATCH_DIR="$2"
mkdir -p -- "$SCRATCH_DIR"
while IFS= read -r -d '' file && [ -n "$file" ]; do
  IFS= read -r -d '' size
  head -c "$size" > "$SCRATCH_DIR/$file"
done
${unpack}
/bin/bash -c "$1" >&2
for file in "$SCRATCH_DIR"/*; do
  if [ -f "$file" ] && [ ! -L "$file" ]; then
    printf '%s\\0' "\${file##*/}"
    base64 -w 0 -- "$file"
    printf '\\0'
  fi
done
`;
const maxArtifactBytes = 16 * 1024 * 1024;
const maxWireBytes = Math.ceil(maxArtifactBytes * 4 / 3) + 64 * 1024;

function artifactPath(dir: string, name: string) {
  if (!name || name.startsWith(".") || name !== basename(name) || /[\x00-\x1f\x7f]/.test(name)) {
    throw new Error("Invalid job filename");
  }
  return join(dir, name);
}

// Only the runner's flat scratch directory crosses command boundaries. Never
// follow a link, mount the directory, or include scratch data in the arguments.
async function loadArtifacts(dir: string, signal: AbortSignal) {
  const files = new Map<string, Buffer>();
  let size = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith(".")) continue;
    const path = artifactPath(dir, entry.name);
    signal.throwIfAborted();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      size += stat.size;
      if (!stat.isFile() || stat.nlink !== 1 || size > maxArtifactBytes || files.size >= 64) {
        throw new Error("Invalid or oversized job inputs");
      }
      files.set(path, await file.readFile({ signal }));
    } finally {
      await file.close();
    }
  }
  return files;
}

async function saveArtifacts(dir: string, data: Buffer, prior: Map<string, Buffer>, signal: AbortSignal) {
  const fields = data.toString("utf8").split("\0");
  if (fields.pop() !== "" || fields.length % 2 || fields.length > 128) throw new Error("Invalid job output");
  const files = new Map<string, Buffer>();
  let size = 0;
  for (let i = 0; i < fields.length; i += 2) {
    const path = artifactPath(dir, fields[i]);
    const payload = Buffer.from(fields[i + 1], "base64");
    size += payload.length;
    if (files.has(path) || size > maxArtifactBytes || payload.toString("base64") !== fields[i + 1]) {
      throw new Error("Invalid job artifact");
    }
    files.set(path, payload);
  }
  for (const [path, payload] of files) {
    signal.throwIfAborted();
    if (prior.get(path)?.equals(payload)) continue;
    await writeFile(path, payload, { mode: 0o600, signal,
      flag: constants.O_NOFOLLOW | constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY });
  }
  for (const path of prior.keys()) {
    signal.throwIfAborted();
    if (!files.has(path)) await unlink(path);
  }
  return [...files.keys()];
}

type CommandOptions = {
  scratch?: string;
  persist?: unknown;
  /** Resolve an authorized read-only source immediately before streaming the archive and again before returning results. */
  readCheckout?: () => string;
  coding?: CodingCommand;
};

/** Only the administrator selects the image. No host mounts, secret environment or Docker socket in the runner. */
export async function runCommand(root: string, image: string, command: unknown, signal: AbortSignal,
  { scratch, persist, readCheckout, coding }: CommandOptions = {}) {
  signal.throwIfAborted();
  const paths = persist === undefined ? undefined : outputPaths(persist);
  if (paths && (readCheckout || coding?.phase !== "active")) throw new Error("Command outputs require the approved worktree");
  if ((coding || paths) && scratch) throw new Error("Job and worktree outputs cannot be combined");
  if (!/^[a-z0-9][a-zA-Z0-9_./:@-]+$/.test(image) ||
      typeof command !== "string" || !command.trim() || command.length > 8192 || command.includes("\0")) {
    throw new Error("Invalid command configuration");
  }
  const name = "slackode-" + randomUUID();
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(95_000)]);
  const prior = scratch ? await loadArtifacts(scratch, timeout) : new Map<string, Buffer>();
  timeout.throwIfAborted();
  const settings = [
    "--rm", "-i", "--pull=never", "--network=none", "--read-only",
    "--user=1000:1000", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=64",
    "--memory=768m", "--cpus=1", "--tmpfs=/tmp:rw,nosuid,nodev,size=512m,mode=1777",
    "--workdir=/tmp", "--log-driver=none", "--entrypoint=/usr/bin/timeout", image,
    "-k", "2", "90", "/bin/bash", "-c", scratch ? jobBootstrap : paths ? codingBootstrap : bootstrap,
    "bash", command, ...(scratch ? [scratch] : paths ?? []),
  ];
  if (coding) {
    return withCodingContainer(coding, root, settings, timeout,
      (id, env) => stream(["start", "--attach", "--interactive", id], env));
  }
  return stream(["run", "--name", name, ...settings], await snapshotEnvironment(timeout));

  async function stream(args: string[], env: NodeJS.ProcessEnv) {
    timeout.throwIfAborted();
    // Docker ownership stays bound to root (the approved worktree) even
    // when the command inspects a disposable copy of another repository.
    const source = readCheckout ? readCheckout() : root;
    const runner = spawn("docker", args, { env, signal: timeout });
    // Never dereference symlinks when copying. The snapshot is extracted only inside the container.
    // macOS attaches provenance metadata even with COPYFILE_DISABLE. GNU tar reports
    // it once per file, which can exhaust the tool output budget before the command runs.
    const archive = spawn("tar", ["-cf", "-", "--no-xattrs", ...exclusions.map(e => "--exclude=" + e), "."], {
      cwd: source, signal: timeout, env: { PATH: process.env.PATH, COPYFILE_DISABLE: "1" },
    });
    archive.stderr.resume();
    async function* input() {
      if (scratch) {
        for (const [path, content] of prior) {
          yield Buffer.from(basename(path) + "\0" + content.length + "\0");
          yield content;
        }
        yield Buffer.from([0]);
      }
      yield* archive.stdout;
    }
    let output = "";
    const append = (chunk: Buffer) => {
      if (output.length < maxOutput) output += chunk.toString("utf8").slice(0, maxOutput - output.length);
    };
    const wire: Buffer[] = [];
    let wireSize = 0;
    runner.stdout.on("data", (chunk: Buffer) => {
      if (!scratch && !paths) return append(chunk);
      wireSize += chunk.length;
      if (wireSize <= maxWireBytes) wire.push(chunk);
    });
    runner.stderr.on("data", append);
    const exited = (child: typeof runner) => new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    // Tracked containers are removed by ID and verified before the caller returns.
    const kill = () => { if (!coding) execFile("docker", ["kill", name], { env, timeout: 5000 }, () => {}); };
    timeout.addEventListener("abort", kill, { once: true });
    try {
      const [code, archived] = await Promise.all([
        exited(runner), exited(archive), pipeline(input(), runner.stdin, { signal: timeout }),
      ]);
      if (archived !== 0 || code === null || code === 125) throw new Error("Snapshot command failed");
      if (wireSize > maxWireBytes) throw new Error("Command outputs exceed the size limit");
      // A disabled checkout must not populate a job's persistent scratch
      // directory, even when the command was authorized at launch.
      if (readCheckout && readCheckout() !== source) throw new Error("Checkout changed during command");
      if (paths && code === 0) {
        const outputs = Buffer.concat(wire).toString("utf8").split("\0");
        if (outputs.pop() !== "" || outputs.length !== paths.length) throw new Error("Incomplete command output");
        return { code, output, truncated: output.length === maxOutput, outputs };
      }
      const artifacts = scratch && code === 0 ? await saveArtifacts(scratch, Buffer.concat(wire), prior, timeout) : undefined;
      return { code, output, truncated: output.length === maxOutput, artifacts };
    } catch (err) {
      archive.kill();
      runner.kill();
      if (!timeout.aborted && runner.pid && runner.exitCode === null) kill();
      throw err;
    } finally {
      timeout.removeEventListener("abort", kill);
    }
  }
}
