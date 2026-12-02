/**
 * activity.ts: who actually shows up, day by day, paid or not.
 *
 * The funnel only counts 402s and keeps the last 300 of them in memory, so it cannot answer
 * "are more real agents finding us this week than last?". This counts EVERY request once it
 * finishes, sorted by who sent it:
 *
 *   agent      a programmatic client that is not a declared directory or monitor (axios, python,
 *              an x402 client, an unlabelled non-browser UA, no UA at all). The only class
 *              that can turn into a buyer.
 *   directory  indexers, probers, crawlers and listing checkers (x402scan, x402station, …).
 *   monitor    uptime and trust monitors.
 *   browser    a person: a web browser or curl/wget at a terminal (or a scraper posing as one).
 *   self       our own keep-warm pings, and anything from a private IP (Render's health checks).
 *
 * and by what they did: priced (got a 402 quote), paid (got a paid answer), discovery (read the
 * catalog / OpenAPI / .well-known / MCP), free (any other answer), missing (404).
 *
 * Durability: the per-day counts ride along in each demand-history snapshot (demand-history.ts),
 * which a GitHub Action commits every 6 hours, so the series survives Render restarts. Only counts
 * leave the process. Distinct visitors are counted with a salted hash of the IP that never leaves
 * memory; a visitor seen across a restart is counted once per process, so multi-restart days
 * over-count visitors slightly (views are exact).
 */
import crypto from "node:crypto";
import type { Request, Response } from "express";
import { labelFor } from "./funnel.js";
import web from "./ported/lib/web.cjs";
const isPrivateIp: (ip: string) => boolean = (web as any).isPrivateIp;

export const CLASSES = ["agent", "directory", "monitor", "browser", "self"] as const;
export const KINDS = ["priced", "paid", "discovery", "free", "missing"] as const;
type Cls = (typeof CLASSES)[number];
type Kind = (typeof KINDS)[number];
export type DayCounts = Record<string, { requests: number; visitors: number } & Partial<Record<Kind, number>>>;

const SALT = crypto.randomBytes(16);
const days = new Map<string, Map<Cls, { requests: number; visitors: Set<string>; kinds: Map<Kind, number> }>>();
/** Agent-class callers per UTC day, by (sanitized) user-agent. Snapshotted with the counts, so the
 * list survives restarts and each day can say which clients came back. */
type AgentRow = { requests: number; priced: number; paid: number; paths: Set<string> };
const agentDays = new Map<string, Map<string, AgentRow>>();
const MAX_UAS = 300;
export type AgentSnap = { user_agent: string; requests: number; priced: number; paid: number; paths: string[] };

/** A user-agent names software, but a few carry contact details or tokens: drop those before it is stored. */
export function sanitizeUA(ua: string): string {
  return ua.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "(email)").replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, "(ip)")
    .replace(/[A-Za-z0-9_\-]{32,}/g, "(token)").slice(0, 160);
}
/** Paths without the addresses or ids that were looked up (what a client did, not what it asked about). */
const shapeOf = (p: string) => p.replace(/0x[a-fA-F0-9]{6,}/g, ":address").replace(/\/[A-Za-z0-9_\-]{24,}/g, "/:id").slice(0, 60);

const DISCOVERY = /^\/(catalog|openapi\.json|llms(-full)?\.txt|robots\.txt|sitemap\.xml|\.well-known\/|mcp|discovery\/|x402(\.json|\/)|agents?\.json|toolkit\/status|health)/;
const SKIP = /^\/(favicon\.ico|dashboard)/;

export function classify(ua: string): Cls {
  const label = labelFor(ua);
  if (label === "self/keep-warm") return "self";
  if (label === "curl/manual") return "browser"; // a person or test script at a terminal, not an agent
  if (label === "monitor/uptime") return "monitor";
  if (label === "prober/indexer" || label === "x402scan-indexer" || label === "crawler") return "directory";
  if (label === "unknown" && /mozilla|chrome|safari|edg\//i.test(ua) && !/node|python|axios|agent|x402/i.test(ua)) return "browser";
  return "agent"; // agent-client, no-user-agent, unlabelled non-browser
}

function kindOf(status: number, path: string, paidPaths: { has(path: string): boolean }, method = "GET"): Kind {
  if (status === 402) return "priced";
  if (status === 404) return "missing";
  // Only a GET is a sale: Express answers OPTIONS on a paid path with a bare 200 "GET,HEAD"
  // (x402scan's scanner sent 143 of them on 2026-12-02 and they showed up as paid).
  if (status === 200 && method === "GET" && paidPaths.has(path)) return "paid";
  if (DISCOVERY.test(path)) return "discovery";
  return "free";
}

const dayOf = (d = new Date()) => d.toISOString().slice(0, 10);

export function recordActivity(req: Request, res: Response, paidPaths: { has(path: string): boolean }): void {
  const path = String(req.path || "/");
  if (SKIP.test(path)) return;
  // The dashboard's own data fetches would otherwise show up as browser traffic every refresh.
  if (/\/dashboard/.test(String(req.get?.("referer") || ""))) return;
  const ua = String(req.get?.("user-agent") || "").slice(0, 200);
  const ip = String(req.ip || req.socket?.remoteAddress || "");
  // Behind Render's proxy every outside caller has a public IP; a private one is the platform's own
  // health check (Go-http-client hitting "/") or us, never a customer.
  const cls = ip && isPrivateIp(ip.replace(/^::ffff:/, "")) ? "self" : classify(ua), kind = kindOf(res.statusCode, path, paidPaths, req.method), day = dayOf();
  let d = days.get(day);
  if (!d) {
    d = new Map(); days.set(day, d);
    for (const k of [...days.keys()].sort().slice(0, -3)) days.delete(k); // keep today and two days back
  }
  let c = d.get(cls);
  if (!c) { c = { requests: 0, visitors: new Set(), kinds: new Map() }; d.set(cls, c); }
  c.requests++;
  c.kinds.set(kind, (c.kinds.get(kind) ?? 0) + 1);
  c.visitors.add(crypto.createHmac("sha256", SALT).update(ip).digest("base64").slice(0, 12));
  if (cls === "agent") {
    const key = ua ? sanitizeUA(ua) : "(no user-agent)";
    let m = agentDays.get(day);
    if (!m) { m = new Map(); agentDays.set(day, m); for (const k of [...agentDays.keys()].sort().slice(0, -3)) agentDays.delete(k); }
    let a = m.get(key);
    if (!a) { a = { requests: 0, priced: 0, paid: 0, paths: new Set() }; m.set(key, a); }
    a.requests++; if (kind === "priced") a.priced++; if (kind === "paid") a.paid++;
    if (a.paths.size < 12) a.paths.add(shapeOf(path));
    if (m.size > MAX_UAS) { const old = [...m.entries()].sort((x, y) => x[1].requests - y[1].requests)[0]; if (old) m.delete(old[0]); }
  }
}

/** This process's counts per day and class (aggregates only; safe to commit and publish). */
export function activitySnapshot(): Record<string, DayCounts> {
  const out: Record<string, DayCounts> = {};
  for (const [day, d] of days) {
    out[day] = {};
    for (const [cls, c] of d) out[day][cls] = { requests: c.requests, visitors: c.visitors.size, ...Object.fromEntries(c.kinds) };
  }
  return out;
}

/** This process's agent clients per day, busiest first (stored in each demand-history snapshot). */
export function agentsSnapshot(perDay = 100): Record<string, AgentSnap[]> {
  const out: Record<string, AgentSnap[]> = {};
  for (const [day, m] of agentDays)
    out[day] = [...m.entries()].sort((x, y) => y[1].requests - x[1].requests).slice(0, perDay)
      .map(([ua, a]) => ({ user_agent: ua, requests: a.requests, priced: a.priced, paid: a.paid, paths: [...a.paths] }));
  return out;
}

/**
 * Agent clients for every recorded day, from committed snapshots plus the live process, each marked
 * new or returning. Per process a client's figure for a day is its largest snapshot; processes are
 * then summed, the same rule as dailyActivity().
 */
export function agentsByDay(history: { bootedAt: string; agents?: Record<string, AgentSnap[]> }[], bootedAt: string, maxDays = 30) {
  const perBoot = new Map<string, Map<string, Map<string, AgentSnap>>>();
  const take = (boot: string, ag: Record<string, AgentSnap[]> | undefined) => {
    if (!ag) return;
    const b = perBoot.get(boot) ?? new Map(); perBoot.set(boot, b);
    for (const [day, rows] of Object.entries(ag)) {
      const d = b.get(day) ?? new Map<string, AgentSnap>(); b.set(day, d);
      for (const r of rows) { const prev = d.get(r.user_agent); if (!prev || r.requests >= prev.requests) d.set(r.user_agent, r); }
    }
  };
  for (const r of history) take(r.bootedAt, r.agents);
  take(bootedAt, agentsSnapshot());
  const total = new Map<string, Map<string, AgentSnap>>();
  for (const b of perBoot.values()) for (const [day, d] of b) {
    const t = total.get(day) ?? new Map<string, AgentSnap>(); total.set(day, t);
    for (const r of d.values()) {
      const s = t.get(r.user_agent) ?? { user_agent: r.user_agent, requests: 0, priced: 0, paid: 0, paths: [] };
      s.requests += r.requests; s.priced += r.priced; s.paid += r.paid;
      s.paths = [...new Set([...s.paths, ...r.paths])].slice(0, 12);
      t.set(r.user_agent, s);
    }
  }
  const allDays = [...total.keys()].sort();
  const seen = new Map<string, string[]>(); // user-agent -> days it showed up, oldest first
  for (const day of allDays) for (const ua of total.get(day)!.keys()) seen.set(ua, [...(seen.get(ua) ?? []), day]);
  return allDays.slice(-maxDays).reverse().map((day) => {
    const agents = [...total.get(day)!.values()].sort((x, y) => y.requests - x.requests).map((a) => {
      const before = seen.get(a.user_agent)!.filter((d) => d < day);
      return { ...a, returning: before.length > 0, first_seen: seen.get(a.user_agent)![0], days_seen: before.length + 1, last_seen_before: before.at(-1) ?? null };
    });
    return { day, clients: agents.length, new: agents.filter((a) => !a.returning).length, returning: agents.filter((a) => a.returning).length, agents };
  });
}

/**
 * Day-by-day series from committed snapshots plus the live process. Counts only rise within a
 * process, so each process's figure for a day is its largest snapshot; processes are then summed.
 */
export function dailyActivity(history: { bootedAt: string; activity?: Record<string, DayCounts> }[], bootedAt: string, maxDays = 30) {
  const perBoot = new Map<string, Map<string, DayCounts>>();
  const take = (boot: string, act: Record<string, DayCounts> | undefined) => {
    if (!act) return;
    const b = perBoot.get(boot) ?? new Map<string, DayCounts>(); perBoot.set(boot, b);
    for (const [day, dc] of Object.entries(act)) {
      const cur = b.get(day) ?? {};
      for (const [cls, v] of Object.entries(dc)) {
        const prev = cur[cls];
        if (!prev || v.requests >= prev.requests) cur[cls] = v;
      }
      b.set(day, cur);
    }
  };
  for (const r of history) take(r.bootedAt, r.activity);
  take(bootedAt, activitySnapshot());
  const total = new Map<string, DayCounts>();
  for (const b of perBoot.values()) for (const [day, dc] of b) {
    const t = total.get(day) ?? {};
    for (const [cls, v] of Object.entries(dc)) {
      const s = (t[cls] ??= { requests: 0, visitors: 0 });
      s.requests += v.requests; s.visitors += v.visitors;
      for (const k of KINDS) if (v[k]) s[k] = (s[k] ?? 0) + v[k]!;
    }
    total.set(day, t);
  }
  const daysOut = [...total.keys()].sort().slice(-maxDays);
  return {
    what_this_is: "Every request the server answered, per UTC day, sorted by who sent it. 'agent' is the only class that can become a buyer; directories and monitors check listings and never pay.",
    caveats: [
      "Who sent a request is read from its user-agent. A bot that claims to be a browser is counted as a browser.",
      "Visitors are distinct per server process; a day with restarts counts some visitors twice. Requests are exact.",
      "Counting started on 2026-12-02; earlier days are not available.",
    ],
    classes: CLASSES, kinds: KINDS,
    days: daysOut.map((day) => ({ day, ...total.get(day)! })),
  };
}
