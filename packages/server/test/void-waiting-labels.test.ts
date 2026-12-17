import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";

import { and, eq, sql } from "drizzle-orm";
import { bundle, labelTemplate, printLog, printerProfile } from "@orrn/db/schema";
import { edgeCommand, spoolDeployment } from "@orrn/db/schema/spool";

import { acknowledgeEdgeCommand, createEdgeEnrollmentNode, ingestEdgeEventBatch, pollEdgeCommands } from "../src/lib/edge-v1";
import { DEV_MASTER_KEY } from "./env-mock";
import { createTestEnv, type TestEnv } from "./harness";

/** Labels already waiting when their bundle is made void, with a pretend print computer asking for work. */
let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(async () => {
  await env.dispose();
});

async function plant(count: number) {
  const { companyId } = await env.seedCompany();
  const { deploymentId } = await createEdgeEnrollmentNode(env.db, { companyId, nodeName: "Plant Edge", siteLabel: "Main", masterKey: DEV_MASTER_KEY });
  await env.db.update(spoolDeployment).set({ installId: crypto.randomUUID(), status: "active" }).where(eq(spoolDeployment.id, deploymentId));
  const [templateId, profileId] = [crypto.randomUUID(), crypto.randomUUID()];
  await env.db.insert(labelTemplate).values({ id: templateId, companyId, name: "Label", kind: "bundle", schema: {}, version: 1 });
  await env.db.insert(printerProfile).values({ id: profileId, companyId, name: "Printer", spoolPrinterId: "tsc", deploymentId, templateId });
  const bundles = await env.seedBundles(companyId, await env.seedDie(companyId), count);
  const owner = env.caller({ role: "owner", companyId });
  const node = { companyId, deploymentId };
  type Leased = Awaited<ReturnType<typeof pollEdgeCommands>>["commands"][number];
  return {
    companyId,
    deploymentId,
    owner,
    ids: bundles.map((b) => b.id),
    print: (bundleId: string, reprint = false) => owner.spool.printBundleLabel({ bundleId, reprint }),
    setVoid: (id: string) => owner.bundle.transitionStatus({ id, toStatus: "void", reason: "Counted twice" }),
    restore: (id: string) => owner.bundle.transitionStatus({ id, toStatus: "available" }),
    poll: async (o: { limit?: number; nowMs?: number } = {}) => (await pollEdgeCommands(env.db, { ...node, ...o })).commands,
    ack: (c: Leased, resolution: "accepted" | "cancelled" | "transmission_started", agentJobId: string | null = null) =>
      acknowledgeEdgeCommand(env.db, { ...node, commandId: c.commandId, leaseId: c.leaseId, outcome: resolution === "transmission_started" ? "rejected" : "accepted", resolution, agentJobId, detail: null }),
    log: (id: string) => env.db.select().from(printLog).where(eq(printLog.id, id)).get(),
    cancels: () => env.db.select().from(edgeCommand).where(and(eq(edgeCommand.companyId, companyId), eq(edgeCommand.kind, "cancel_job"))),
  };
}

test("a label still waiting in orrn is cancelled, not handed over; the others print in order", async () => {
  const p = await plant(3);
  const jobs = [];
  for (const id of p.ids) jobs.push(await p.print(id));
  await p.setVoid(p.ids[0]!);
  // Nothing was handed over, so there is nothing to call back.
  expect(await p.cancels()).toEqual([]);
  // Even when the node takes one at a time, the void label does not hold up the next.
  const first = await p.poll({ limit: 1 });
  const rest = await p.poll();
  expect([...first, ...rest].map((c) => c.commandId)).toEqual([jobs[1]!.commandId!, jobs[2]!.commandId!]);
  expect(await p.log(jobs[0]!.id)).toMatchObject({ status: "cancelled", responseText: "Bundle is void" });
  expect(await p.log(jobs[1]!.id)).toMatchObject({ status: "queued" });
  expect(await p.poll()).toEqual([]);
});

test("another plant's and another node's queue is left alone", async () => {
  const [a, b] = [await plant(1), await plant(1)];
  const [ja, jb] = [await a.print(a.ids[0]!), await b.print(b.ids[0]!)];
  await a.setVoid(a.ids[0]!);
  await b.setVoid(b.ids[0]!);
  await a.poll();
  expect((await a.log(ja.id))!.status).toBe("cancelled");
  expect((await b.log(jb.id))!.status).toBe("queued");
});

test("restored before the print computer asks: the waiting label prints as it was", async () => {
  const p = await plant(1);
  const job = await p.print(p.ids[0]!);
  await p.setVoid(p.ids[0]!);
  await p.restore(p.ids[0]!);
  expect((await p.poll()).map((c) => c.commandId)).toEqual([job.commandId!]);
});

test("restored after its label was cancelled: it prints again, under a key the print computer has not seen", async () => {
  const p = await plant(1);
  const job = await p.print(p.ids[0]!);
  await p.setVoid(p.ids[0]!);
  await p.poll();
  await p.restore(p.ids[0]!);
  const again = await p.print(p.ids[0]!);
  const [sent] = await p.poll();
  expect(sent!.commandId).toBe(again.commandId!);
  expect(sent!.jobKey).toBe((await p.log(job.id))!.jobKey!.replace("attempt:1", "attempt:2"));
  // The same print asked twice is still one label.
  expect((await p.log((await p.print(p.ids[0]!)).id))!.jobKey).toBe(sent!.jobKey);
});

test("a label on the print computer gets the cancel command, with the job to stop; only that one", async () => {
  const p = await plant(2);
  const [job, other] = [await p.print(p.ids[0]!), await p.print(p.ids[1]!)];
  const [c1, c2] = await p.poll();
  await p.ack(c1!, "accepted", "agent-1");
  await p.ack(c2!, "accepted", "agent-2");
  await p.setVoid(p.ids[0]!);
  const [cancel, ...more] = await p.poll();
  expect(more).toEqual([]);
  expect(cancel).toMatchObject({ kind: "cancel_job", jobKey: c1!.jobKey, payload: { agentJobId: "agent-1", jobKey: c1!.jobKey } });
  // Restored and printed before the cancel is answered: not the key that is being cancelled.
  await p.restore(p.ids[0]!);
  expect((await p.log((await p.print(p.ids[0]!)).id))!.attempt).toBe(2);
  await p.ack(cancel!, "cancelled", "agent-1");
  expect((await p.log(job.id))!.status).toBe("cancelled");
  expect((await p.log(other.id))!.status).toBe("accepted");
});

test("the label had gone to the printer already: the cancel is refused and the history stays true", async () => {
  const p = await plant(1);
  const job = await p.print(p.ids[0]!);
  const [c] = await p.poll();
  await p.ack(c!, "accepted", "agent-1");
  await p.setVoid(p.ids[0]!);
  const [cancel] = await p.poll();
  await p.ack(cancel!, "transmission_started");
  expect((await p.log(job.id))!.status).toBe("accepted");
});

test("handed over without an answer, then void: cancelled and never handed over again; a report that it printed still counts", async () => {
  const p = await plant(1);
  const job = await p.print(p.ids[0]!);
  const [c] = await p.poll();
  await p.setVoid(p.ids[0]!);
  const later = await p.poll({ nowMs: Date.now() + 120_000 });
  expect(later.map((x) => x.kind)).toEqual(["cancel_job"]);
  expect(later[0]).toMatchObject({ payload: { agentJobId: null, jobKey: c!.jobKey } });
  expect((await p.log(job.id))!.status).toBe("cancelled");
  await ingestEdgeEventBatch(env.db, {
    companyId: p.companyId,
    deploymentId: p.deploymentId,
    events: [{ eventId: crypto.randomUUID(), kind: "job_state_changed", aggregateId: "agent-1", sequence: 1, occurredAt: new Date().toISOString(), payload: { state: "sent", jobKey: c!.jobKey } }],
  });
  expect((await p.log(job.id))!.status).toBe("sent");
});

test("the cancel can't be written: the bundle is void all the same", async () => {
  const p = await plant(1);
  await p.print(p.ids[0]!);
  await p.poll();
  const said = spyOn(console, "error").mockImplementation(() => {});
  await env.db.run(sql.raw(`create trigger no_cancel before insert on edge_command when new.kind = 'cancel_job' begin select raise(abort, 'no'); end`));
  try {
    await expect(p.setVoid(p.ids[0]!)).resolves.toEqual({ success: true });
  } finally {
    await env.db.run(sql.raw("drop trigger no_cancel"));
    said.mockRestore();
  }
  expect((await env.db.select().from(bundle).where(eq(bundle.id, p.ids[0]!)).get())!.status).toBe("void");
  expect(await p.cancels()).toEqual([]);
});
