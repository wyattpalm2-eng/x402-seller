/**
 * tokenindex.ts: a name/symbol search index for tokens on the chains dexchain.ts reads.
 *
 * Sources, both resale-safe:
 *   - the Superchain token list (ethereum-optimism.github.io, MIT per its package.json): majors on
 *     Ethereum, Base and Optimism;
 *   - every token our own on-chain reader has analysed (symbol and name read from the token
 *     contract itself), appended to data/token_index.jsonl so the index grows with use and survives
 *     restarts once the snapshot workflow commits it.
 * Replaces DexScreener search (its API terms forbid making its data available to third parties),
 * which remains only as a fallback when neither source knows the name.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

type Entry = { chain: string; address: string; symbol: string; name: string; src: "list" | "seen" };
const CHAIN_IDS: Record<number, string> = { 1: "ethereum", 8453: "base", 10: "optimism", 42161: "arbitrum", 137: "polygon" };
const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "token_index.jsonl");

const seen = new Map<string, Entry>();
let list: Entry[] = [];
let listAt = 0;

(function load() {
  try {
    for (const line of fs.readFileSync(FILE, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try { const e = JSON.parse(line); if (e.chain && e.address && e.symbol) seen.set(`${e.chain}:${e.address.toLowerCase()}`, { ...e, src: "seen" }); } catch { /* skip */ }
    }
  } catch { /* no file yet */ }
})();

/** Remember a token our on-chain reader analysed. Cheap; called on every successful read. */
export function recordToken(chain: string, address: string, symbol: unknown, name: unknown): void {
  if (typeof symbol !== "string" || !symbol.trim() || symbol.length > 40) return;
  const key = `${chain}:${address.toLowerCase()}`;
  if (seen.has(key)) return;
  const e: Entry = { chain, address: address.toLowerCase(), symbol: symbol.trim(), name: typeof name === "string" ? name.trim().slice(0, 80) : symbol.trim(), src: "seen" };
  seen.set(key, e);
  try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.appendFileSync(FILE, JSON.stringify({ id: key, chain: e.chain, address: e.address, symbol: e.symbol, name: e.name }) + "\n"); } catch { /* best effort */ }
}

async function superchain(): Promise<Entry[]> {
  if (list.length && Date.now() - listAt < 24 * 3600_000) return list;
  try {
    const r = await fetch("https://static.optimism.io/optimism.tokenlist.json", { signal: AbortSignal.timeout(15_000) });
    const j: any = await r.json();
    const out: Entry[] = [];
    for (const t of j?.tokens ?? []) {
      const chain = CHAIN_IDS[t.chainId];
      if (chain && t.address && t.symbol) out.push({ chain, address: String(t.address).toLowerCase(), symbol: String(t.symbol), name: String(t.name ?? t.symbol), src: "list" });
    }
    if (out.length) { list = out; listAt = Date.now(); }
  } catch { /* keep the last copy */ }
  return list;
}

/** Tokens whose symbol or name matches `q`, best matches first: exact symbol, symbol prefix, name. */
export async function searchTokens(q: string, chain?: string, max = 8): Promise<Entry[]> {
  const needle = q.trim().toLowerCase();
  if (needle.length < 2) return [];
  const all = new Map<string, Entry>();
  for (const e of await superchain()) all.set(`${e.chain}:${e.address}`, e);
  for (const [k, e] of seen) if (!all.has(k)) all.set(k, e);
  const score = (e: Entry) => {
    const s = e.symbol.toLowerCase(), n = e.name.toLowerCase();
    if (s === needle) return 0;
    if (s.startsWith(needle)) return 1;
    if (n === needle) return 2;
    if (n.split(/\s+/).some((w) => w.startsWith(needle))) return 3;
    if (n.includes(needle)) return 4;
    return 99;
  };
  return [...all.values()]
    .filter((e) => (!chain || e.chain === chain) && score(e) < 99)
    .sort((a, b) => score(a) - score(b) || (a.src === "list" ? -1 : 1))
    .slice(0, max);
}

/** Every token we have analysed, for the snapshot workflow (rows keyed by id = chain:address). */
export function tokenIndexRows() {
  return [...seen.entries()].map(([id, e]) => ({ id, chain: e.chain, address: e.address, symbol: e.symbol, name: e.name }));
}

/** Merge index rows restored by persist.ts (no file write). */
export function ingestTokenRows(rows: any[]): void {
  for (const r of rows) if (r?.chain && r?.address && r?.symbol) { const k = `${r.chain}:${String(r.address).toLowerCase()}`; if (!seen.has(k)) seen.set(k, { chain: r.chain, address: String(r.address).toLowerCase(), symbol: r.symbol, name: r.name ?? r.symbol, src: "seen" }); }
}
