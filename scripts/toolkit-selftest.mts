/**
 * toolkit-selftest.mts: run every toolkit tool's own example against live data before a release.
 *
 *   npx tsx scripts/toolkit-selftest.mts           # all tools
 *   npx tsx scripts/toolkit-selftest.mts /block    # one tool
 *
 * A tool passes when its example returns a non-null answer without throwing. Oracle feeds are also
 * checked pair by pair: each feed's on-chain description() must name the pair it is filed under.
 */
import { TOOLS } from "../src/toolkit.js";

const only = process.argv[2];
let failed = 0;
for (const tool of TOOLS.filter((x) => !only || x.path === only)) {
  const q: Record<string, string> = {};
  for (const [k, p] of Object.entries(tool.params)) { const v = p.example ?? p.default; if (v !== undefined) q[k] = v; }
  const t0 = Date.now();
  try {
    const r = await tool.run(q);
    const ms = Date.now() - t0;
    const ok = r != null && !(r as any).error;
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${tool.path.padEnd(16)} ${String(ms).padStart(5)}ms  ${JSON.stringify(r).slice(0, 150)}`);
  } catch (e: any) {
    failed++;
    console.log(`FAIL  ${tool.path.padEnd(16)} ${String(Date.now() - t0).padStart(5)}ms  threw: ${String(e?.shortMessage ?? e?.message ?? e).slice(0, 150)}`);
  }
}
if (!only || only === "/oracle-price") {
  const oracle = TOOLS.find((x) => x.path === "/oracle-price")!;
  for (const pair of oracle.params.pair.enum ?? []) {
    const r: any = await oracle.run({ pair }).catch((e) => ({ error: String(e?.shortMessage ?? e) }));
    const want = pair.replace("/", " / ");
    const ok = r && !r.error && String(r.feed_description).toUpperCase() === want;
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  feed ${pair.padEnd(9)} says "${r?.feed_description}" price ${r?.price} age ${r?.age_seconds}s ${r?.error ?? ""}`);
  }
}
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
