/**
 * Works around a Bun 1.3.13 bug (CI's version; 1.4.3 does not have it). A child started with more than three pipes
 * has the extra pipe's number closed again when the dead child is garbage collected, and by then the number can
 * belong to something live. Miniflare starts workerd with four pipes, so after one database was disposed a later one
 * could lose its connection or its exit event, and `dispose()` waited for ever.
 *
 * Holding the child for the life of the test process means it is never collected, so the second close never runs.
 * Delete this file, with its import in env-mock.ts, once CI runs a Bun where child-pipes.test.ts passes without it.
 */
import childProcess from "node:child_process";

const held: unknown[] = [];
const spawn = childProcess.spawn;

childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
  const child = spawn(...args);
  if (child.stdio.length > 3) held.push(child);
  return child;
}) as typeof spawn;
