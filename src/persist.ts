/**
 * persist.ts: keep the server's state across restarts by committing it to the repo itself.
 *
 * Why: Render's free tier has no durable disk and restarts the service on its own (it did at
 * 17:18 UTC on 2026-12-02, a minute before a scheduled save). Everything held in memory went with
 * it, including which route a real buyer had paid for at 10:10 that day. The GitHub Actions that
 * snapshot state run "every 15 minutes" on paper but every 8-9 hours in practice.
 *
 * So the server saves its own state, into data/live_state.json in this repo, through the GitHub
 * contents API:
 *   - a minute after any sale or settlement (debounced),
 *   - every 30 minutes,
 *   - when Render sends SIGTERM before a restart or deploy.
 * What is saved: every settlement receipt (route + tx), every delivery, one snapshot per server
 * session (demand counters, daily activity, agent clients), and the token search index.
 * On boot the freshest copy is read back (from GitHub when a token is set, else the deployed file)
 * and merged in. Data-only commits do not redeploy (render.yaml buildFilter ignores data/**).
 *
 * Needs GITHUB_TOKEN on Render: a fine-grained token for this one repo with "Contents: read and
 * write". Without it this module only reads the deployed copy and never writes.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setDirtyHook } from "./dirty.js";
import { deliveriesRaw, ingestDeliveries, ingestReceipts, receiptsRaw } from "./stats.js";
import { currentSnapshot, ingestSessions } from "./demand-history.js";
import { ingestTokenRows, tokenIndexRows } from "./tokenindex.js";

const FILE_REL = "data/live_state.json";
const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", FILE_REL);
const TOKEN = process.env.GITHUB_TOKEN?.trim() || "";
const REPO = process.env.GITHUB_REPO?.trim() || "wyattpalm2-eng/x402-seller";
const BRANCH = process.env.GITHUB_BRANCH?.trim() || "main";
const MAX_SESSIONS = 300;

type State = { version: 1; saved_at: string; receipts: any[]; deliveries: any[]; sessions: Record<string, any>; tokens: any[] };
const empty = (): State => ({ version: 1, saved_at: new Date(0).toISOString(), receipts: [], deliveries: [], sessions: {}, tokens: [] });

let lastSave: { at: string | null; ok: boolean | null; error: string | null; commits: number } = { at: null, ok: null, error: null, commits: 0 };
export const persistStatus = () => ({ enabled: !!TOKEN, repo: REPO, file: FILE_REL, ...lastSave });

function unionById(a: any[], b: any[]): any[] {
  const m = new Map<string, any>();
  for (const x of [...a, ...b]) if (x?.id) m.set(x.id, { ...m.get(x.id), ...x });
  return [...m.values()];
}
function merge(a: State, b: State): State {
  const sessions: Record<string, any> = { ...a.sessions };
  for (const [k, v] of Object.entries(b.sessions ?? {})) if (!sessions[k] || String(v?.at) > String(sessions[k]?.at)) sessions[k] = v;
  const keep = Object.keys(sessions).sort().slice(-MAX_SESSIONS);
  return {
    version: 1, saved_at: new Date().toISOString(),
    receipts: unionById(a.receipts ?? [], b.receipts ?? []),
    deliveries: unionById(a.deliveries ?? [], b.deliveries ?? []),
    sessions: Object.fromEntries(keep.map((k) => [k, sessions[k]])),
    tokens: unionById(a.tokens ?? [], b.tokens ?? []),
  };
}
function local(): State {
  const snap = currentSnapshot();
  return { version: 1, saved_at: new Date().toISOString(), receipts: receiptsRaw(), deliveries: deliveriesRaw(), sessions: { [snap.bootedAt]: snap }, tokens: tokenIndexRows() };
}
function apply(s: State) {
  ingestReceipts(s.receipts ?? []);
  ingestDeliveries(s.deliveries ?? []);
  ingestSessions(Object.values(s.sessions ?? {}));
  ingestTokenRows(s.tokens ?? []);
}

async function gh(method: string, url: string, body?: unknown): Promise<any> {
  const r = await fetch(`https://api.github.com/repos/${REPO}/contents/${FILE_REL}${url}`, {
    method, headers: { authorization: `Bearer ${TOKEN}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "x402-seller-persist" },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`github ${r.status}: ${(await r.text()).slice(0, 120)}`);
  return r.json();
}
async function remote(): Promise<{ state: State; sha: string | null }> {
  const j = await gh("GET", `?ref=${BRANCH}`);
  if (!j) return { state: empty(), sha: null };
  return { state: JSON.parse(Buffer.from(j.content, "base64").toString("utf8")), sha: j.sha };
}

/** Read the deployed copy, then (with a token) the freshest copy from GitHub, and merge both in. */
export async function restoreState(): Promise<void> {
  try { if (fs.existsSync(FILE)) apply(JSON.parse(fs.readFileSync(FILE, "utf8"))); } catch { /* ignore a bad file */ }
  if (!TOKEN) return;
  try { apply((await remote()).state); } catch (e) { lastSave.error = `restore: ${String((e as Error).message).slice(0, 120)}`; }
}

let saving: Promise<void> | null = null;
/** Merge our state into the repo copy and commit it (retrying once if someone else wrote first). */
export function saveState(reason: string): Promise<void> {
  if (!TOKEN) return Promise.resolve();
  if (saving) return saving;
  saving = (async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { state, sha } = await remote();
        const merged = merge(state, local());
        const content = JSON.stringify(merged);
        try { fs.writeFileSync(FILE, content); } catch { /* local copy is a bonus */ }
        await gh("PUT", "", { message: `chore(data): live state (${reason})`, content: Buffer.from(content).toString("base64"), branch: BRANCH, ...(sha ? { sha } : {}) });
        lastSave = { at: new Date().toISOString(), ok: true, error: null, commits: lastSave.commits + 1 };
        return;
      } catch (e) {
        lastSave = { ...lastSave, at: new Date().toISOString(), ok: false, error: String((e as Error).message).slice(0, 160) };
        if (!/409|422/.test(String((e as Error).message))) return;
      }
    }
  })().finally(() => { saving = null; });
  return saving;
}

let timer: NodeJS.Timeout | null = null;
export function startPersistence(): void {
  void restoreState();
  if (!TOKEN) { console.log("  persistence: read-only (set GITHUB_TOKEN to save state across restarts)"); return; }
  console.log(`  persistence: saving state to ${REPO}/${FILE_REL}`);
  let pending: NodeJS.Timeout | null = null;
  setDirtyHook((reason) => { if (!pending) pending = setTimeout(() => { pending = null; void saveState(reason); }, 60_000); });
  timer = setInterval(() => void saveState("every 30 min"), 30 * 60_000);
  timer.unref?.();
  // Render sends SIGTERM and allows ~30 s before killing the process on a restart or deploy.
  const onTerm = () => { void saveState("shutdown").finally(() => process.exit(0)); setTimeout(() => process.exit(0), 25_000).unref?.(); };
  process.once("SIGTERM", onTerm);
}
