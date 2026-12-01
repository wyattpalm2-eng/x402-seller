/**
 * utilities.ts: cheap, high-frequency chain and web utilities for agents.
 *
 *   GET /gas-price?chain=base                       $0.001  gas now + what a transfer / swap costs in USD
 *   GET /tx-status?chain=base&hash=0x…              $0.001  did my transaction land? status, confirmations, fee
 *   GET /token-info?chain=base&address=0x…          $0.001  name, symbol, decimals, total supply
 *   GET /url-to-markdown?url=https://…              $0.002  any web page as clean markdown (Reader View)
 *
 * Why these (2026-12-01, data/demand_gaps.json): the sellers with real REPEAT buyers outside the
 * self-dealing giants sell small utilities a bot calls over and over: a $0.001 gas / block feed had
 * 8 buyers and 5 repeaters in 48h, web-read tools at ~$0.002 had dozens. Every answer here comes
 * from public JSON-RPC and the page itself: no upstream API key, no licensing question, no cost per
 * call beyond our own server.
 *
 * SECURITY: chains are an allowlist with fixed RPC URLs; hashes and addresses are regex-checked;
 * url-to-markdown goes through the SSRF guard in ported/lib/web.cjs (scheme allowlist, no
 * credentials, no private/reserved addresses, every redirect hop re-checked, 2MB cap).
 */
import { Router, type Request, type Response } from "express";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { getReceiveAddress } from "./wallet.js";
import { serve } from "./crypto.js";
import { priceToUsd } from "./stats.js";
import { price } from "./prices.js";
import { cryptoPrice } from "./data.js";
import web from "./ported/lib/web.cjs";

const NETWORK = (process.env.NETWORK?.trim() || "eip155:84532") as `${string}:${string}`;
export const PRICE_GAS = price("PRICE_GAS");
export const PRICE_TX_STATUS = price("PRICE_TX_STATUS");
export const PRICE_TOKEN_INFO = price("PRICE_TOKEN_INFO");
export const PRICE_URL_MD = price("PRICE_URL_MD");

const CHAINS: Record<string, { rpcs: string[]; native: string; explorer: string }> = {
  base: { rpcs: ["https://base-rpc.publicnode.com", "https://mainnet.base.org"], native: "ETH", explorer: "https://basescan.org/tx/" },
  eth: { rpcs: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"], native: "ETH", explorer: "https://etherscan.io/tx/" },
  arbitrum: { rpcs: ["https://arbitrum-one-rpc.publicnode.com", "https://arb1.arbitrum.io/rpc"], native: "ETH", explorer: "https://arbiscan.io/tx/" },
  optimism: { rpcs: ["https://optimism-rpc.publicnode.com", "https://mainnet.optimism.io"], native: "ETH", explorer: "https://optimistic.etherscan.io/tx/" },
  polygon: { rpcs: ["https://polygon-bor-rpc.publicnode.com", "https://polygon-rpc.com"], native: "POL", explorer: "https://polygonscan.com/tx/" },
};
const CHAIN_LIST = Object.keys(CHAINS);
const HASH = /^0x[a-fA-F0-9]{64}$/;
const ADDR = /^0x[a-fA-F0-9]{40}$/;

async function rpc(chain: string, method: string, params: unknown[]): Promise<any> {
  let last: unknown;
  for (const url of CHAINS[chain].rpcs) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const j: any = await r.json();
      if (j.error) throw new Error(String(j.error.message ?? "rpc error"));
      return j.result;
    } catch (e) { last = e; }
  }
  throw last instanceof Error ? last : new Error("rpc failed");
}
const hexNum = (h: string | null | undefined) => (h ? Number(BigInt(h)) : 0);
const nativeUsd = (chain: string) => cryptoPrice(CHAINS[chain].native).then((p: any) => Number(p?.price_usd)).catch(() => null);
const round = (x: number, d = 6) => Number(x.toFixed(d));

// ─── /gas-price ──────────────────────────────────────────────────────────────
export async function gasPrice(chain: string) {
  const [gp, fh, usd] = await Promise.all([
    rpc(chain, "eth_gasPrice", []),
    rpc(chain, "eth_feeHistory", ["0x14", "latest", [25, 50, 90]]).catch(() => null),
    nativeUsd(chain),
  ]);
  const gasWei = hexNum(gp);
  const baseFee = fh?.baseFeePerGas?.length ? hexNum(fh.baseFeePerGas[fh.baseFeePerGas.length - 1]) : null;
  const pct = (i: number) => {
    const xs = (fh?.reward ?? []).map((r: string[]) => hexNum(r[i])).filter((x: number) => Number.isFinite(x)).sort((a: number, b: number) => a - b);
    return xs.length ? xs[Math.floor(xs.length / 2)] : null;
  };
  const tiers = { slow: pct(0), normal: pct(1), fast: pct(2) };
  const gwei = (w: number | null) => (w == null ? null : round(w / 1e9, 6));
  const costUsd = (gas: number, wei: number) => (usd == null ? null : round(((gas * wei) / 1e18) * usd, 6));
  const eff = (tip: number | null) => (baseFee != null && tip != null ? baseFee + tip : gasWei);
  return {
    chain,
    native: CHAINS[chain].native,
    gas_price_gwei: gwei(gasWei),
    base_fee_gwei: gwei(baseFee),
    priority_fee_gwei: { slow: gwei(tiers.slow), normal: gwei(tiers.normal), fast: gwei(tiers.fast) },
    native_usd: usd,
    est_cost_usd: {
      transfer_native: costUsd(21_000, eff(tiers.normal)),
      erc20_transfer: costUsd(65_000, eff(tiers.normal)),
      dex_swap: costUsd(180_000, eff(tiers.normal)),
      dex_swap_fast: costUsd(180_000, eff(tiers.fast)),
    },
    note: "Priority fees are the 25th/50th/90th percentile tips over the last 20 blocks. Costs use typical gas limits (21k transfer, 65k ERC-20 transfer, 180k swap); L2 costs exclude the L1 data fee.",
    as_of: new Date().toISOString(),
  };
}

// ─── /tx-status ──────────────────────────────────────────────────────────────
export async function txStatus(chain: string, hash: string) {
  const [tx, rc, head, usd] = await Promise.all([
    rpc(chain, "eth_getTransactionByHash", [hash]),
    rpc(chain, "eth_getTransactionReceipt", [hash]),
    rpc(chain, "eth_blockNumber", []),
    nativeUsd(chain),
  ]);
  if (!tx && !rc) return { chain, hash, status: "not_found", detail: "No such transaction on this chain (yet). If it was just sent it may not have propagated; retry in a few seconds.", as_of: new Date().toISOString() };
  if (!rc) return { chain, hash, status: "pending", from: tx?.from ?? null, to: tx?.to ?? null, nonce: hexNum(tx?.nonce), explorer: CHAINS[chain].explorer + hash, as_of: new Date().toISOString() };
  const block = hexNum(rc.blockNumber);
  const feeNative = (hexNum(rc.gasUsed) * hexNum(rc.effectiveGasPrice)) / 1e18;
  return {
    chain,
    hash,
    status: rc.status === "0x1" ? "success" : "failed",
    block,
    confirmations: Math.max(0, hexNum(head) - block + 1),
    from: rc.from,
    to: rc.to ?? null,
    contract_created: rc.contractAddress ?? null,
    value_native: tx ? round(hexNum(tx.value) / 1e18, 9) : null,
    gas_used: hexNum(rc.gasUsed),
    fee_native: round(feeNative, 9),
    fee_usd: usd == null ? null : round(feeNative * usd, 6),
    logs: Array.isArray(rc.logs) ? rc.logs.length : 0,
    explorer: CHAINS[chain].explorer + hash,
    as_of: new Date().toISOString(),
  };
}

// ─── /token-info ─────────────────────────────────────────────────────────────
const SEL = { name: "0x06fdde03", symbol: "0x95d89b41", decimals: "0x313ce567", totalSupply: "0x18160ddd" };
function decodeString(hex: string | null): string | null {
  if (!hex || hex === "0x") return null;
  const b = Buffer.from(hex.slice(2), "hex");
  if (b.length === 32) return b.toString("utf8").replace(/\0+$/g, "") || null; // bytes32 tokens (MKR-style)
  if (b.length < 64) return null;
  const len = Number(BigInt("0x" + b.subarray(32, 64).toString("hex")));
  return b.subarray(64, 64 + Math.min(len, 256)).toString("utf8") || null;
}
export async function tokenInfo(chain: string, address: string) {
  const call = (data: string) => rpc(chain, "eth_call", [{ to: address, data }, "latest"]).catch(() => null);
  const [code, name, symbol, decimals, supply] = await Promise.all([
    rpc(chain, "eth_getCode", [address, "latest"]),
    call(SEL.name), call(SEL.symbol), call(SEL.decimals), call(SEL.totalSupply),
  ]);
  if (!code || code === "0x") return { chain, address, is_contract: false, detail: "No contract code at this address on this chain: it is a wallet, or the token lives on another chain.", as_of: new Date().toISOString() };
  // EIP-7702: a wallet delegated to smart-account code carries a 23-byte 0xef0100<address> stub.
  if (String(code).toLowerCase().startsWith("0xef0100") && String(code).length === 48)
    return { chain, address, is_contract: false, wallet_type: "eip7702_delegated_wallet", delegate: "0x" + String(code).slice(8), detail: "This is a wallet (an EOA delegated to smart-account code under EIP-7702), not a token contract.", as_of: new Date().toISOString() };
  const dec = decimals && decimals !== "0x" ? Number(BigInt(decimals)) : null;
  const raw = supply && supply !== "0x" ? BigInt(supply) : null;
  const supplyStr = raw != null && dec != null ? (Number(raw) / 10 ** dec).toLocaleString("en-US", { maximumFractionDigits: 4 }) : null;
  return {
    chain,
    address,
    is_contract: true,
    name: decodeString(name),
    symbol: decodeString(symbol),
    decimals: dec,
    total_supply: supplyStr,
    total_supply_raw: raw?.toString() ?? null,
    looks_like_erc20: dec != null && raw != null,
    next: "Is it safe to buy? /verdict?tokenAddress=" + address + "&chain=" + chain,
    as_of: new Date().toISOString(),
  };
}

// ─── /url-to-markdown ────────────────────────────────────────────────────────
const MAX_MD = 60_000;
const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
td.remove(["script", "style", "noscript", "iframe", "svg", "form"] as any);
export async function urlToMarkdown(url: string) {
  const r: any = await (web as any).web(url, "GET");
  const raw = String(r.body ?? "");
  // Error pages and bot walls are not the page: return nothing, which serve() answers as an
  // uncharged 404 with the route's explanation.
  if (r.status >= 400 || /just a moment|cf-chl|challenge-platform|attention required/i.test(raw.slice(0, 5000))) return null;
  const ct = String(r.contentType || "").toLowerCase();
  if (!ct.includes("html")) {
    const body = String(r.body ?? "");
    return { url, status: r.status, content_type: ct || null, title: null, markdown: body.slice(0, MAX_MD), truncated: body.length > MAX_MD, words: body.split(/\s+/).filter(Boolean).length, as_of: new Date().toISOString() };
  }
  const { document } = parseHTML(String(r.body ?? ""));
  const article = new Readability(document as any, { charThreshold: 200 }).parse();
  const html = article?.content || (document as any).body?.innerHTML || "";
  let md = td.turndown(html).replace(/\n{3,}/g, "\n\n").trim();
  const truncated = md.length > MAX_MD;
  if (truncated) md = md.slice(0, MAX_MD);
  const links = (md.match(/\]\(https?:\/\//g) ?? []).length;
  return {
    url,
    status: r.status,
    title: article?.title || (document as any).title || null,
    byline: article?.byline || null,
    site_name: article?.siteName || null,
    excerpt: article?.excerpt || null,
    markdown: md,
    words: md.split(/\s+/).filter(Boolean).length,
    links,
    truncated,
    extraction: article ? "readability" : "full_page",
    as_of: new Date().toISOString(),
  };
}

// ─── Validation (before the paywall: only genuinely malformed input gets a 400) ─
export function validateUtilities(path: string, q: Record<string, any>): string | null {
  const chain = String(q.chain ?? "base").toLowerCase().trim();
  if (path === "/gas-price" || path === "/tx-status" || path === "/token-info") {
    if (!CHAINS[chain]) return `unsupported chain. supported: ${CHAIN_LIST.join(", ")}`;
  }
  if (path === "/tx-status" && q.hash !== undefined && !HASH.test(String(q.hash))) return "hash must be a 0x-prefixed 32-byte transaction hash";
  if (path === "/token-info" && q.address !== undefined && !ADDR.test(String(q.address))) return "address must be a 0x… contract address";
  if (path === "/url-to-markdown" && q.url !== undefined) {
    try { const u = new URL(String(q.url)); if (u.protocol !== "http:" && u.protocol !== "https:") return "url must be http(s)"; }
    catch { return "url must be an absolute http(s) URL"; }
  }
  return null;
}
export const UTILITY_PATHS = new Set(["/gas-price", "/tx-status", "/token-info", "/url-to-markdown"]);

// ─── Router ──────────────────────────────────────────────────────────────────
export const utilitiesRouter: Router = Router();
const ch = (req: Request) => String(req.query.chain ?? "base").toLowerCase().trim();
utilitiesRouter.get("/gas-price", (req: Request, res: Response) =>
  serve(res, "GET /gas-price", priceToUsd(PRICE_GAS), ch(req), () => gasPrice(ch(req))));
utilitiesRouter.get("/tx-status", (req: Request, res: Response) => {
  const hash = String(req.query.hash ?? "");
  return serve(res, "GET /tx-status", priceToUsd(PRICE_TX_STATUS), hash.slice(0, 12), () => (HASH.test(hash) ? txStatus(ch(req), hash) : Promise.resolve(null)),
    "usage: /tx-status?chain=base&hash=0x… (a 66-character transaction hash)");
});
utilitiesRouter.get("/token-info", (req: Request, res: Response) => {
  const a = String(req.query.address ?? "");
  return serve(res, "GET /token-info", priceToUsd(PRICE_TOKEN_INFO), a.slice(0, 12), () => (ADDR.test(a) ? tokenInfo(ch(req), a) : Promise.resolve(null)),
    "usage: /token-info?chain=base&address=0x…");
});
utilitiesRouter.get("/url-to-markdown", (req: Request, res: Response) => {
  const url = String(req.query.url ?? "");
  return serve(res, "GET /url-to-markdown", priceToUsd(PRICE_URL_MD), url.slice(0, 40), () => (url ? urlToMarkdown(url) : Promise.resolve(null)),
    "No content: the url is missing, the page answered an error, or the site blocks automated access (e.g. a Cloudflare bot check). You were not charged. usage: /url-to-markdown?url=https://example.com/article");
});

// ─── x402 + catalog + discovery ──────────────────────────────────────────────
function accept(p: string, description: string) {
  return { accepts: [{ scheme: "exact", price: p, network: NETWORK, payTo: getReceiveAddress() }], description, mimeType: "application/json" };
}
const D = {
  gas: "Gas price API: current gas on Base, Ethereum, Arbitrum, Optimism or Polygon in gwei, slow/normal/fast priority fees, and what a transfer, ERC-20 transfer or DEX swap costs in USD right now. Call before sending a transaction. $0.001, no API key.",
  tx: "Transaction status: did my transaction go through? Pending, success, failed or not found, with confirmations, block, gas used and the fee in ETH and USD. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.001, no API key.",
  token: "Token info: name, symbol, decimals and total supply of any ERC-20 token contract on Base, Ethereum, Arbitrum, Optimism or Polygon, read on-chain. Also says whether the address is a contract at all. $0.001, no API key.",
  md: "URL to markdown: fetch any web page and get its main content as clean markdown (Firefox Reader View extraction), with title, byline, word count and links. Strips nav, ads and scripts. For agents that need to read a page. $0.001, no API key.",
};
export const utilitiesRoutes = {
  "GET /gas-price": accept(PRICE_GAS, D.gas),
  "GET /tx-status": accept(PRICE_TX_STATUS, D.tx),
  "GET /token-info": accept(PRICE_TOKEN_INFO, D.token),
  "GET /url-to-markdown": accept(PRICE_URL_MD, D.md),
};
export const utilitiesCatalog = [
  { route: "GET /gas-price", price: PRICE_GAS, params: "?chain=base", desc: "Gas now + USD cost of a transfer / swap (5 chains)" },
  { route: "GET /tx-status", price: PRICE_TX_STATUS, params: "?chain=base&hash=0x…", desc: "Did my transaction land? status, confirmations, fee in USD" },
  { route: "GET /token-info", price: PRICE_TOKEN_INFO, params: "?chain=base&address=0x…", desc: "ERC-20 name, symbol, decimals, total supply" },
  { route: "GET /url-to-markdown", price: PRICE_URL_MD, params: "?url=https://…", desc: "Any web page as clean markdown (Reader View)" },
];
const chainEnum = { type: "string", required: false, default: "base", enum: CHAIN_LIST };
export const utilitiesDiscovery = [
  { method: "GET", path: "/gas-price", price: PRICE_GAS, description: D.gas, input: { chain: chainEnum },
    output_example: { chain: "base", native: "ETH", gas_price_gwei: 0.006, base_fee_gwei: 0.005, priority_fee_gwei: { slow: 0.0001, normal: 0.001, fast: 0.01 }, est_cost_usd: { transfer_native: 0.0004, dex_swap: 0.003 } } },
  { method: "GET", path: "/tx-status", price: PRICE_TX_STATUS, description: D.tx,
    input: { chain: chainEnum, hash: { type: "string", required: true, example: "0x0c07851e2196dcef7a31578f88ffc80aaa8e2b93c8341adab2593e418c82f196" } },
    output_example: { chain: "base", status: "success", confirmations: 1240, gas_used: 85000, fee_usd: 0.0012 } },
  { method: "GET", path: "/token-info", price: PRICE_TOKEN_INFO, description: D.token,
    input: { chain: chainEnum, address: { type: "string", required: true, example: "0x940181a94A35A4569E4529A3CDfB74e38FD98631" } },
    output_example: { chain: "base", is_contract: true, name: "Aerodrome", symbol: "AERO", decimals: 18, total_supply: "1,700,000,000" } },
  { method: "GET", path: "/url-to-markdown", price: PRICE_URL_MD, description: D.md,
    input: { url: { type: "string", required: true, example: "https://en.wikipedia.org/wiki/HTTP_402" } },
    output_example: { title: "HTTP 402", markdown: "# HTTP 402 …", words: 812, truncated: false } },
];
