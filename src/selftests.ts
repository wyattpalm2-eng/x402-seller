/**
 * Our own settlement-test wallets and transactions (data/self_tests.json).
 *
 * Coinbase's Bazaar lists a route only after that route's first CDP-settled payment, so the owner
 * buys each route once on purpose. Those payments are real on-chain transfers to our wallet, and
 * without this list they would be counted as sales, as buyers, in our scoreboard rank and in our
 * own /x402/check evidence. Every place that counts customers filters through here.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "self_tests.json");

function load(): { wallets: Set<string>; txs: Set<string> } {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, "utf8"));
    return {
      wallets: new Set((j.wallets ?? []).map((w: string) => w.toLowerCase())),
      txs: new Set((j.txs ?? []).map((t: string) => t.toLowerCase())),
    };
  } catch {
    return { wallets: new Set(), txs: new Set() };
  }
}

const SELF = load();
export const isSelfTestWallet = (w: string | null | undefined) => !!w && SELF.wallets.has(w.toLowerCase());
export const isSelfTestTx = (t: string | null | undefined) => !!t && SELF.txs.has(t.toLowerCase());
