/**
 * Owner MCP spike: measure the generated tool catalogue (SPEC §9). Run from packages/server:
 *   bun test ./scripts/owner-mcp-measure.ts   (bun test, so the cloudflare:workers mock preloads)
 * Writes a JSON report and a TSV of every procedure to OWNER_MCP_OUT (default: no files, console only).
 */
import { test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

test("owner MCP catalogue measurements", async () => {
  const t0 = performance.now();
  const { loadAllRouters } = await import("../src/routers/index");
  await loadAllRouters();
  const loadMs = performance.now() - t0;
  const { buddyRegistry } = await import("../src/lib/buddy/registry");
  const { ownerCatalogue, listToolsWithHelpers, TOOL_MODES, TOOL_NAME_RE, toolName } = await import("../src/lib/ownerMcp/catalogue");
  const { decideOwnerMcpPath } = await import("../src/lib/ownerMcp/decisions");
  const t1 = performance.now();
  const reg = await buddyRegistry();
  const cat = await ownerCatalogue();
  const catalogueMs = performance.now() - t1;

  const all = [...reg.values()];
  const allowed = [...cat.values()];
  const names = new Map<string, string[]>();
  for (const e of all) names.set(toolName(e.path), [...(names.get(toolName(e.path)) ?? []), e.path]);
  const collisions = [...names.entries()].filter(([, v]) => v.length > 1);
  const badNames = allowed.filter((p) => !TOOL_NAME_RE.test(p.name)).map((p) => p.name);
  const longest = allowed.reduce((a, p) => (p.name.length > a.length ? p.name : a), "");

  const modes: Record<string, unknown> = {};
  for (const role of ["owner", "admin"] as const) {
    for (const mode of TOOL_MODES) {
      const tools = await listToolsWithHelpers(mode, role);
      const bytes = new TextEncoder().encode(JSON.stringify({ tools })).length;
      const biggest = tools
        .map((t) => ({ name: t.name, bytes: JSON.stringify(t).length }))
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 5);
      modes[`${role}/${mode}`] = { tools: tools.length, bytes, approxTokens: Math.round(bytes / 4), biggest };
    }
  }

  const report = {
    procedures: all.length,
    queries: all.filter((e) => e.kind === "query").length,
    mutations: all.filter((e) => e.kind === "mutation").length,
    allowed: allowed.length,
    allowedQueries: allowed.filter((p) => p.kind === "query").length,
    allowedMutations: allowed.filter((p) => p.kind === "mutation").length,
    denied: all.length - allowed.length,
    confirm: {
      total: allowed.filter((p) => p.confirm).length,
      irreversible: allowed.filter((p) => p.confirm === "irreversible").length,
      notReviewed: allowed.filter((p) => p.confirm === "not_reviewed").length,
      atOnce: allowed.filter((p) => p.kind === "mutation" && !p.confirm).length,
      listed: allowed.filter((p) => p.confirm === "listed").length,
    },
    schemas: {
      noInput: allowed.filter((p) => p.entry.inputs.length === 0).length,
      wrappedNonObject: allowed.filter((p) => p.wrapped).length,
      wrappedPaths: allowed.filter((p) => p.wrapped).map((p) => p.path),
      lossy: allowed.filter((p) => p.lossy).length,
      lossyPaths: allowed.filter((p) => p.lossy).map((p) => p.path),
      multiParser: allowed.filter((p) => p.entry.inputs.length > 1).length,
    },
    names: { collisions, badNames, longest, longestLength: longest.length },
    timingMs: { loadAllRouters: Math.round(loadMs), catalogue: Math.round(catalogueMs) },
    modes,
  };
  console.log(JSON.stringify(report, null, 2));
  const out = process.env.OWNER_MCP_OUT;
  if (out) {
    writeFileSync(join(out, "measure.json"), JSON.stringify(report, null, 2));
    const rows = all
      .map((e) => {
        const d = decideOwnerMcpPath(e.path);
        const p = cat.get(e.path);
        return [e.path, e.kind, d.kind, p?.confirm ?? "-", d.kind === "deny" ? d.reason : ""].join("\t");
      })
      .sort();
    writeFileSync(join(out, "procedures.tsv"), ["path\tkind\tdecision\tconfirm\treason", ...rows].join("\n") + "\n");
  }
});
