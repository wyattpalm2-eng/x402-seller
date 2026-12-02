/**
 * Revenue + usage tracking. Turns the black box into something you can reason
 * about: every paid delivery is counted, logged to the console, and appended to
 * a durable sales.jsonl ledger. `GET /stats` exposes the running totals.
 *
 * "Sale" = a paid request we successfully DELIVERED (payment cleared the paywall
 * and we returned data). Revenue is ESTIMATED from list prices, not on-chain
 * truth — for the real number, watch USDC land at your wallet address.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { markDirty } from "./dirty.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LEDGER = path.join(__dirname, "..", "sales.jsonl");

type Endpoint = { calls: number; revenueUsd: number };
const byEndpoint = new Map<string, Endpoint>();
let totalCalls = 0;
let totalRevenueUsd = 0;
const bootedAt = new Date().toISOString();
let ledgerSince: string | null = null;
// Every delivery, keyed by id, so persist.ts can save and restore them (sales.jsonl dies with Render).
type Delivery = { id: string; route: string; priceUsd: number; symbol?: string; at: string };
const deliveries = new Map<string, Delivery>();
function countDelivery(d: Delivery): void {
  if (!d?.route || deliveries.has(d.id)) return;
  deliveries.set(d.id, d);
  const usd = Number(d.priceUsd) || 0;
  const e = byEndpoint.get(d.route) ?? { calls: 0, revenueUsd: 0 };
  e.calls += 1; e.revenueUsd += usd; byEndpoint.set(d.route, e);
  totalCalls += 1; totalRevenueUsd += usd;
  if (!ledgerSince || d.at < ledgerSince) ledgerSince = d.at;
}
export const deliveriesRaw = (): Delivery[] => [...deliveries.values()];
export function ingestDeliveries(rows: any[]): void { for (const r of rows) if (r?.route && r?.at) countDelivery({ id: r.id ?? `${r.at}|${r.route}`, route: String(r.route), priceUsd: Number(r.priceUsd) || 0, symbol: r.symbol, at: String(r.at) }); }

/**
 * REHYDRATE ON BOOT — why this exists.
 *
 * These counters were memory-only: `let totalCalls = 0` on every process start. The ledger was
 * written and never read back. Render's free tier spins the service down after ~15 minutes idle,
 * so the dashboard reset itself to 0/0 several times an hour on its own, and every deploy wiped it
 * too. Anyone watching concluded nothing was selling when the truth was that the scoreboard had
 * amnesia.
 *
 * Reading the ledger back at startup makes the numbers survive sleep/wake and restarts. Disk on
 * the free tier is still ephemeral ACROSS deploys, so a redeploy legitimately starts a new ledger
 * — that is why `ledgerSince` is reported, and why the only number that never resets is settled
 * USDC on-chain, which is nobody's counter but the blockchain's.
 */
function rehydrate(): void {
  try {
    if (!fs.existsSync(LEDGER)) return;
    const rows: any[] = [];
    for (const line of fs.readFileSync(LEDGER, "utf8").split("\n").filter(Boolean)) { try { rows.push(JSON.parse(line)); } catch { /* one corrupt line must not lose the ledger */ } }
    ingestDeliveries(rows);
    if (totalCalls > 0) console.log(`  ledger rehydrated: ${totalCalls} prior deliveries ($${totalRevenueUsd.toFixed(3)}) since ${ledgerSince}`);
  } catch { /* never let bookkeeping block startup */ }
}

/** "$0.01" -> 0.01 */
export function priceToUsd(price: string): number {
  const n = Number(String(price).replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

export function recordSale(route: string, priceUsd: number, symbol?: string): void {
  const at = new Date().toISOString();
  const d: Delivery = { id: `${at}|${route}`, route, priceUsd, symbol, at };
  countDelivery(d);
  // Local ledger + console signal; persist.ts saves the delivery to the repo. Never throw here.
  try { fs.appendFileSync(LEDGER, JSON.stringify(d) + "\n"); } catch { /* best-effort */ }
  markDirty("sale");
  console.log(
    `  SALE  ${route}  $${priceUsd.toFixed(3)}${symbol ? "  " + symbol : ""}` +
      `   (running: $${totalRevenueUsd.toFixed(3)} over ${totalCalls} calls)`,
  );
}

/* ── SETTLEMENT TRACKING ────────────────────────────────────────────────────
 * Why this exists: on 2026-07-25 six real external bots sent valid signed payment
 * authorizations, we DELIVERED all six, and the wallet received 0.000000 USDC. We had no way
 * to tell whether settlement was pending, refused, or silently failing, because the facilitator's
 * settle result was returned to us in the `payment-response` header and then thrown away.
 *
 * In x402 the buyer does not send coins -- they send a signed authorization. Verify, deliver and
 * SETTLE are three separate steps, and only settle moves USDC. A delivery is a receivable, not
 * revenue. These counters make that distinction visible instead of assumed.
 */
type Settlement = { settled: number; failed: number; pending: number; lastTx?: string; lastError?: string; lastAt?: string };
const settlement: Settlement = { settled: 0, failed: 0, pending: 0 };
const RECEIPTS = path.join(__dirname, "..", "settlements.jsonl");
// The local file above dies with every Render restart. This committed copy is refreshed every 6h
// by .github/workflows/truth-snapshot.yml from GET /sales/receipts/raw, so which routes actually
// get paid for survives restarts (until 2026-11-23 it did not, and nobody could say what sold).
const RECEIPTS_DURABLE = path.join(__dirname, "..", "data", "settlement_receipts.jsonl");

export type Receipt = { id: string; t: number; route: string; success: boolean | null; txHash?: string; error?: string; at: string };
const receipts = new Map<string, Receipt>();
const receiptId = (r: { txHash?: string; at?: string; route?: string }) => r.txHash || `${r.at}|${r.route}`;
function cleanError(e: unknown): string | undefined {
  if (e == null) return undefined;
  return String(e).replace(/https?:\/\/\S+/g, "<url>").slice(0, 120);
}
function addReceipt(r: any): boolean {
  if (!r || !r.route || !r.at) return false;
  const id = r.id || receiptId(r);
  if (receipts.has(id)) return false;
  receipts.set(id, { id, t: Date.parse(r.at) || 0, route: String(r.route), success: r.success ?? null, txHash: r.txHash, error: cleanError(r.error), at: String(r.at) });
  return true;
}
/** Merge receipts restored by persist.ts and recount the settlement totals. */
export function ingestReceipts(rows: any[]): void {
  let added = false;
  for (const r of rows) if (addReceipt(r)) added = true;
  if (!added) return;
  settlement.settled = 0; settlement.failed = 0; settlement.pending = 0;
  for (const r of receiptsRaw()) {
    if (r.success === true) { settlement.settled += 1; if (r.txHash) settlement.lastTx = r.txHash; }
    else if (r.success === false) settlement.failed += 1; else settlement.pending += 1;
    settlement.lastAt = r.at;
  }
}
export function receiptsRaw(): Receipt[] {
  return [...receipts.values()].sort((a, b) => a.t - b.t);
}

/** Same amnesia problem, same cure: replay the receipt ledgers so settlement survives a restart. */
function rehydrateSettlements(): void {
  try {
    for (const file of [RECEIPTS_DURABLE, RECEIPTS]) {
      if (!fs.existsSync(file)) continue;
      for (const line of fs.readFileSync(file, "utf8").split("\n").filter(Boolean)) {
        try { addReceipt(JSON.parse(line)); } catch { /* skip a corrupt receipt, keep the rest */ }
      }
    }
    for (const r of receiptsRaw()) {
      if (r.success === true) { settlement.settled += 1; if (r.txHash) settlement.lastTx = r.txHash; }
      else if (r.success === false) { settlement.failed += 1; if (r.error) settlement.lastError = r.error; }
      else { settlement.pending += 1; if (r.error) settlement.lastError = r.error; }
      settlement.lastAt = r.at;
    }
    const seen = settlement.settled + settlement.failed + settlement.pending;
    if (seen > 0) console.log(`  receipts rehydrated: ${settlement.settled} settled / ${settlement.failed} failed / ${settlement.pending} unsettled`);
  } catch { /* never block startup */ }
}

/**
 * Record what the facilitator said about settling one delivered call.
 * `success` undefined means the header was absent -> nothing settled that we can see.
 */
export function recordSettlement(route: string, success: boolean | undefined, txHash?: string, error?: string): void {
  // THE FIRST ONE. This company has one KPI -- a single real settled payment -- and it has been
  // $0.00 since it launched. When it finally lands it must be impossible to miss, and it must be
  // recorded with the tx hash so nobody has to take anyone's word for it later.
  if (success === true && settlement.settled === 0) {
    const banner =
      "\n" + "=".repeat(72) +
      "\n  FIRST SETTLED PAYMENT. Real USDC moved on-chain for the first time." +
      "\n  route: " + route +
      "\n  tx:    " + (txHash || "(no hash returned)") +
      "\n  Verify independently: USDC balanceOf(payTo) on Base. The chain is the only proof." +
      "\n" + "=".repeat(72) + "\n";
    console.log(banner);
    try { fs.appendFileSync(path.join(__dirname, "..", "FIRST-PAYMENT.md"), banner + "at " + new Date().toISOString() + "\n"); } catch { /* best effort */ }
  }
  if (success === true) { settlement.settled += 1; settlement.lastTx = txHash; }
  else if (success === false) { settlement.failed += 1; settlement.lastError = error || "settle reported failure"; }
  else { settlement.pending += 1; settlement.lastError = error || "no payment-response header returned"; }
  settlement.lastAt = new Date().toISOString();

  const row = { route, success: success ?? null, txHash, error: cleanError(error), at: settlement.lastAt };
  addReceipt(row);
  markDirty("settlement");
  try {
    fs.appendFileSync(RECEIPTS, JSON.stringify(row) + "\n");
  } catch { /* best-effort: never throw into the request path */ }

  const tag = success === true ? `SETTLED tx=${txHash}` : success === false ? `SETTLE-FAILED ${error}` : `NOT-SETTLED ${error ?? ""}`;
  console.log(`  ${tag}  ${route}   (settled ${settlement.settled} / failed ${settlement.failed} / unsettled ${settlement.pending})`);
}

// Replay both ledgers once, at module load, before anything reads the counters.
rehydrate();
rehydrateSettlements();

export function stats() {
  const collected = settlement.settled;
  const uncollected = totalCalls - collected;
  return {
    // bootedAt = this process. ledgerSince = how far the surviving numbers actually reach back.
    // Reporting only bootedAt is what made the dashboard look like it reset to zero.
    bootedAt,
    ledgerSince: ledgerSince ?? bootedAt,
    startedAt: ledgerSince ?? bootedAt,
    // DELIVERED -- what we handed over. A receivable, NOT revenue.
    totalPaidCalls: totalCalls,
    estRevenueUsd: Number(totalRevenueUsd.toFixed(4)),
    // SETTLED -- what the facilitator says actually moved on-chain. This is the real number.
    settlement: {
      settled: settlement.settled,
      failed: settlement.failed,
      unsettled: settlement.pending,
      uncollectedDeliveries: uncollected < 0 ? 0 : uncollected,
      lastTx: settlement.lastTx,
      lastError: settlement.lastError,
      lastAt: settlement.lastAt,
    },
    byEndpoint: Object.fromEntries(
      [...byEndpoint.entries()].map(([k, v]) => [
        k,
        { calls: v.calls, revenueUsd: Number(v.revenueUsd.toFixed(4)) },
      ]),
    ),
    note:
      "estRevenueUsd is DELIVERED value estimated from list prices -- a receivable, not revenue. " +
      "settlement.settled is what the facilitator confirmed on-chain. Ground truth is USDC at the payTo wallet.",
  };
}
