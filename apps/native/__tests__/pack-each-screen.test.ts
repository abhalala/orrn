import { expect, test } from "bun:test";
import { join } from "node:path";

// The scenarios are in dom/pack-each-screen.ts; on their own because they need a page before react-dom loads.
test("New session on the phone saves and labels one bundle at a time (simulated page, pretend server and printer)", async () => {
  const run = Bun.spawn([process.execPath, "test", "./__tests__/dom/pack-each-screen.ts"], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const said = await new Response(run.stderr).text();
  expect({ code: await run.exited, said: said.slice(-3000) }).toMatchObject({ code: 0 });
  expect(said).toMatch(/\b21 pass\b/);
}, 90_000);
