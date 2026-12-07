import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

const children: ChildProcess[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "linux")("excludes real gateway and operator contenders and reopens after TERM and KILL", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hlv-kernel-lock-"));
  directories.push(directory);
  const file = join(directory, "tasks-v1.json");
  const [first, second] = await Promise.all([startGateway(file), startGateway(file)]);
  const winner = await Promise.race([first.ready.then(() => first), second.ready.then(() => second)]);
  const contender = winner === first ? second : first;
  await expect(contender.exited).resolves.toEqual([1, null]);
  expect(contender.output()).toContain("already owned by another gateway");

  const operator = launch(file, ["tasks", "unresolved"]);
  await expect(operator.exited).resolves.toEqual([1, null]);
  expect(operator.output()).toContain("The task state is in use");

  winner.child.kill("SIGTERM");
  await expect(winner.exited).resolves.toEqual([0, null]);
  const lock = await stat(`${file}.lock`);
  expect(lock.isFile()).toBe(true);

  const replacement = await startGateway(file);
  await replacement.ready;
  replacement.child.kill("SIGKILL");
  await expect(replacement.exited).resolves.toEqual([null, "SIGKILL"]);

  const recovered = await startGateway(file);
  await recovered.ready;
  expect((await stat(`${file}.lock`)).ino).toBe(lock.ino);
}, 25_000);

async function startGateway(file: string) {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing ephemeral gateway port.");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return launch(file, ["serve"], address.port);
}

function launch(file: string, args: string[], port?: number) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
    env: {
      PATH: process.env.PATH,
      HERMES_LIVE_CONFIG_FILE: `${file}.unused-config`,
      HERMES_LIVE_TASK_STATE_FILE: file,
      HERMES_LIVE_PROVIDER: "mock",
      HERMES_API_KEY: "fixture-only",
      ...(port ? { HERMES_LIVE_PORT: String(port) } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  const exited = once(child, "close");
  let output = "";
  const ready = new Promise<void>((resolve) => {
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("hermes-live listening")) resolve();
    });
    child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  });
  return { child, exited, output: () => output, ready };
}
