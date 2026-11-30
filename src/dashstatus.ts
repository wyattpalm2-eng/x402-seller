/**
 * One feed for the owner dashboard: everything that used to need five tabs.
 *
 *   listings  live checks of where we are listed: PayAI (per route, from its listing-status API),
 *             402index (our services and their health), the official MCP registry (version)
 *   weekly    price checks, agent price checks and MCP calls per week, from the demand ledger
 *   market    our rank on the x402 scoreboard and the current top sellers
 *
 * External directory checks are slow and rate-limited, so they run in the background every 6
 * hours and the dashboard reads the cached result. Nothing here is private: it is all public data.
 */
import { getJson } from "./data.js";
import { demandHistory } from "./demand-history.js";
import { leaderboard, ourStanding } from "./scoreboard.js";

const ORIGIN = (process.env.PUBLIC_BASE_URL || "https://x402-seller-m8nx.onrender.com").replace(/\/+$/, "");
const HOST = new URL(ORIGIN).hostname;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let PATHS: string[] = [];
/** index.ts hands over the final paid-route list (after retirements) once it is assembled. */
export function setCatalogPaths(paths: string[]): void { PATHS = paths; }

type Listings = {
  checked_at: string;
  payai: { listed: number; of: number; missing: string[] };
  index402: { listed: number; healthy: number } | null;
  mcp_registry: { version: string | null; status: string | null } | null;
};
let LISTINGS: Listings | null = null;

async function checkListings(): Promise<void> {
  const paths = PATHS;
  let listed = 0;
  const missing: string[] = [];
  for (const p of paths) {
    const probe = p.replace(/:address/g, "0x940181a94A35A4569E4529A3CDfB74e38FD98631").replace(/:lat\/:lon/, "40.7/-74.0");
    const j: any = await getJson(`https://facilitator.payai.network/discovery/listing-status?resource=${encodeURIComponent(ORIGIN + probe)}`).catch(() => null);
    if (j?.listed) listed++; else missing.push(p);
    await sleep(400);
  }
  const idx: any = await getJson(`https://402index.io/api/v1/services?q=${encodeURIComponent("x402-seller")}&limit=60`).catch(() => null);
  const ours = (idx?.services ?? []).filter((s: any) => String(s?.url ?? "").includes(HOST));
  const reg: any = await getJson(`https://registry.modelcontextprotocol.io/v0/servers?search=${encodeURIComponent("io.github.wyattpalm2-eng/x402-seller")}`).catch(() => null);
  const latest = (reg?.servers ?? [])
    .map((x: any) => ({ s: x.server ?? x, meta: x._meta?.["io.modelcontextprotocol.registry/official"] }))
    .filter((x: any) => x.s?.name === "io.github.wyattpalm2-eng/x402-seller")
    .sort((a: any, b: any) => String(b.s.version).localeCompare(String(a.s.version), undefined, { numeric: true }))[0];
  LISTINGS = {
    checked_at: new Date().toISOString(),
    payai: { listed, of: paths.length, missing },
    index402: idx ? { listed: ours.length, healthy: ours.filter((s: any) => s.health_status === "healthy").length } : null,
    mcp_registry: reg ? { version: latest?.s?.version ?? null, status: latest?.meta?.status ?? null } : null,
  };
}

export function startDashStatus(): void {
  setTimeout(() => void checkListings().catch(() => {}), 2 * 60 * 1000).unref?.();
  setInterval(() => void checkListings().catch(() => {}), 6 * 3600 * 1000).unref?.();
}

function weekly() {
  // One row per process (its last snapshot), bucketed by the ISO week the process started in.
  const last = new Map<string, any>();
  for (const r of demandHistory() as any[]) {
    const prev = last.get(r.bootedAt);
    if (!prev || r.at > prev.at) last.set(r.bootedAt, r);
  }
  const weeks = new Map<string, { checks: number; agent: number; mcp: number }>();
  for (const r of last.values()) {
    const d = new Date(r.bootedAt);
    const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7)));
    const k = monday.toISOString().slice(0, 10);
    const w = weeks.get(k) ?? { checks: 0, agent: 0, mcp: 0 };
    w.checks += r.total_probes ?? 0; w.agent += r.total_agent_signal ?? 0; w.mcp += r.mcp_tool_calls ?? 0;
    weeks.set(k, w);
  }
  return [...weeks.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-12).map(([week, v]) => ({ week, ...v }));
}

export function dashStatus() {
  const lb: any = leaderboard();
  return {
    listings: LISTINGS ?? { status: "checking", detail: "directory checks run a couple of minutes after a restart, then every 6 hours" },
    weekly: weekly(),
    market: {
      standing: ourStanding(),
      top: Array.isArray(lb?.top) ? lb.top.slice(0, 6).map((x: any) => ({ rank: x.rank, host: x.host, niche: x.niche, evidence: x.evidence, ours: x.ours })) : [],
      totals: lb?.totals ?? null,
    },
    as_of: new Date().toISOString(),
  };
}
