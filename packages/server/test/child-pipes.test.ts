/**
 * Bun 1.3.13 closes a child's fourth pipe twice: once when it is destroyed, and again when the dead child is
 * garbage collected. By then the number can belong to a live socket or exit watcher. Miniflare starts workerd with
 * four pipes, so a test file that disposes one database and keeps working could hang. See keep-child-pipes.ts.
 */
import { expect, test } from "bun:test";
import childProcess from "node:child_process";
import { closeSync, fstatSync, openSync } from "node:fs";

async function startAndKill() {
  const child = childProcess.spawn("sleep", ["100"], { stdio: ["pipe", "pipe", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  await Bun.sleep(20);
  for (const pipe of child.stdio) pipe?.destroy();
  child.kill("SIGKILL");
  await exited;
}

test("collecting a dead child with four pipes never closes a file opened since", async () => {
  let closedByOthers = 0;
  for (let round = 0; round < 5; round++) {
    await startAndKill();
    await Bun.sleep(20);
    const files = Array.from({ length: 40 }, () => openSync("/dev/null", "r"));
    for (let i = 0; i < 5; i++) {
      Bun.gc(true);
      await Bun.sleep(10);
    }
    for (const fd of files) {
      try {
        fstatSync(fd);
        closeSync(fd);
      } catch {
        closedByOthers++;
      }
    }
  }
  expect(closedByOthers).toBe(0);
});
