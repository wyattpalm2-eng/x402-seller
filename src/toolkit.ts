/**
 * toolkit.ts: a registry of small paid tools for agents, each defined once.
 *
 * Every tool declares its path, price, plain-words description, inputs (with an example and a
 * validation pattern) and a handler. From that one definition the server builds its x402 route,
 * pre-paywall input check, /catalog row and Bazaar discovery entry, so adding a tool cannot leave
 * one of those out or let them drift apart. scripts/toolkit-selftest.mts runs every tool's example
 * against live data before a release.
 *
 * All sources are free to use with no key: public JSON-RPC, Chainlink feeds read on-chain,
 * Sourcify, DNS/TLS directly, the European Central Bank's rates via Frankfurter (open source),
 * Wikipedia's REST API (CC BY-SA: every answer carries attribution), Nager.Date (MIT), and the
 * pages a caller names. Fetches of caller-supplied hosts go through the SSRF guard in
 * ported/lib/web.cjs (public addresses only, every redirect hop re-checked, 2MB cap).
 *
 * A handler returns null when it has nothing real to give; serve() answers that as an uncharged 404.
 */
import { Router, type Request, type Response } from "express";
import dns from "node:dns/promises";
import tls from "node:tls";
import { createPublicClient, fallback, http, parseAbi, parseAbiItem, encodeFunctionData, decodeFunctionResult, decodeErrorResult, type Address, type Hex } from "viem";
import { mainnet, base as baseChain, arbitrum, optimism, polygon } from "viem/chains";
import { normalize } from "viem/ens";
import { parseHTML, DOMParser } from "linkedom";
import QRCode from "qrcode";
import { getReceiveAddress } from "./wallet.js";
import { serve } from "./crypto.js";
import { priceToUsd } from "./stats.js";
import { getJson, cached } from "./data.js";
import web from "./ported/lib/web.cjs";

const NETWORK = (process.env.NETWORK?.trim() || "eip155:84532") as `${string}:${string}`;
const W = web as any;
// A slow record type (one domain's CAA took 29s in testing) must not hold the whole answer.
const resolver = new dns.Resolver({ timeout: 3000, tries: 1 });

// ─── Shared pieces ───────────────────────────────────────────────────────────
const t = (ms: number) => ({ timeout: ms });
const mk = (chain: any, urls: string[]) => createPublicClient({ chain, transport: fallback(urls.map((u) => http(u, t(10_000)))) });
const CHAINS: Record<string, { id: number; client: any }> = {
  base: { id: 8453, client: mk(baseChain, ["https://base-rpc.publicnode.com", "https://mainnet.base.org"]) },
  eth: { id: 1, client: mk(mainnet, ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"]) },
  arbitrum: { id: 42161, client: mk(arbitrum, ["https://arbitrum-one-rpc.publicnode.com", "https://arb1.arbitrum.io/rpc"]) },
  optimism: { id: 10, client: mk(optimism, ["https://optimism-rpc.publicnode.com", "https://mainnet.optimism.io"]) },
  polygon: { id: 137, client: mk(polygon, ["https://polygon-bor-rpc.publicnode.com", "https://polygon-rpc.com"]) },
};
const CHAIN_NAMES = Object.keys(CHAINS);
const ADDR = /^0x[a-fA-F0-9]{40}$/;
const HEX = /^0x[a-fA-F0-9]*$/;
const DOMAIN = /^(?=.{3,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/i;
const now = () => new Date().toISOString();
const big = (v: any): any => (typeof v === "bigint" ? v.toString() : Array.isArray(v) ? v.map(big) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, big(x)])) : v);
const cleanDomain = (d: string) => d.trim().toLowerCase().replace(/^https?:\/\//, "").split(/[/?#:]/)[0].replace(/\.$/, "");
async function fetchPage(url: string): Promise<{ status: number; contentType: string; body: string } | null> {
  const r: any = await W.web(url, "GET");
  if (r.status >= 400 || /just a moment|cf-chl|challenge-platform/i.test(String(r.body ?? "").slice(0, 5000))) return null;
  return { status: r.status, contentType: String(r.contentType || "").toLowerCase(), body: String(r.body ?? "") };
}

type Param = { required?: boolean; example?: string; default?: string; enum?: string[]; pattern?: RegExp; message?: string; description?: string };
export type Tool = {
  path: string;
  price: string;
  label: string;
  description: string;
  params: Record<string, Param>;
  run: (q: Record<string, string>) => Promise<any | null>;
  output_example: Record<string, unknown>;
};
const chainParam: Param = { default: "base", enum: CHAIN_NAMES, message: `chain must be one of: ${CHAIN_NAMES.join(", ")}` };
const ch = (q: Record<string, string>) => CHAINS[(q.chain || "base").toLowerCase()] ?? CHAINS.base;

// ─── Chain tools ─────────────────────────────────────────────────────────────
const ERC20 = parseAbi(["function allowance(address,address) view returns (uint256)", "function decimals() view returns (uint8)", "function symbol() view returns (string)"]);
const NFT = parseAbi(["function ownerOf(uint256) view returns (address)", "function tokenURI(uint256) view returns (string)", "function uri(uint256) view returns (string)", "function name() view returns (string)"]);
const FEED = parseAbi(["function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)", "function decimals() view returns (uint8)", "function description() view returns (string)"]);
// Chainlink price feeds on Ethereum mainnet (data.chain.link). Each is checked by description() in
// the self-test, so a wrong address cannot ship silently.
const FEEDS: Record<string, Address> = {
  "ETH/USD": "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419",
  "BTC/USD": "0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c",
  "LINK/USD": "0x2c1d072e956AFFC0D435Cb7AC38EF18d24d9127c",
  "USDC/USD": "0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6",
  "USDT/USD": "0x3E7d1eAB13ad0104d2750B8863b489D65364e32D",
  "DAI/USD": "0xAed0c38402a5d19df6E4c03F4E2DceD6e29c1ee9",
  "EUR/USD": "0xb49f677943BC038e9857d61E7d053CaA2C1734C1",
  "XAU/USD": "0x214eD9Da11D2fbe465a6fc601a91E62EbEc1a0D6",
};
function ipfsToHttp(u: string): string {
  if (u.startsWith("ipfs://")) return "https://ipfs.io/ipfs/" + u.slice(7).replace(/^ipfs\//, "");
  if (u.startsWith("ar://")) return "https://arweave.net/" + u.slice(5);
  return u;
}
function revertReason(err: any): string | null {
  const data = err?.data ?? err?.cause?.data ?? err?.walk?.((e: any) => e?.data)?.data;
  if (typeof data === "string" && data.startsWith("0x") && data.length > 10) {
    try {
      const d = decodeErrorResult({ abi: parseAbi(["error Error(string)", "error Panic(uint256)"]), data: data as Hex });
      return d.errorName === "Error" ? String(d.args[0]) : `Panic(${String(d.args[0])})`;
    } catch { return `custom error ${data.slice(0, 10)}`; }
  }
  const m = String(err?.shortMessage ?? err?.message ?? "").match(/reverted(?: with (?:the following )?reason:)?\s*(.*)/i);
  if (!m) return null;
  const r = (m[1] || "").trim();
  return !r || /unknown reason/i.test(r) ? "reverted without a reason string" : r.slice(0, 200);
}

export const TOOLS: Tool[] = [
  {
    path: "/block", price: "$0.001", label: "Latest block",
    description: "Latest block on Base, Ethereum, Arbitrum, Optimism or Polygon: number, timestamp, age in seconds, base fee, gas used % and transaction count. A liveness and chain-head check for bots. $0.001, no API key.",
    params: { chain: chainParam },
    output_example: { chain: "base", number: 39123456, timestamp: "2026-12-01T15:00:00.000Z", age_seconds: 1, base_fee_gwei: 0.005, gas_used_pct: 41.2, transactions: 182 },
    run: async (q) => {
      const b = await ch(q).client.getBlock({ blockTag: "latest" });
      return { chain: (q.chain || "base").toLowerCase(), number: Number(b.number), hash: b.hash, timestamp: new Date(Number(b.timestamp) * 1000).toISOString(),
        age_seconds: Math.max(0, Math.round(Date.now() / 1000 - Number(b.timestamp))), base_fee_gwei: b.baseFeePerGas == null ? null : Number(b.baseFeePerGas) / 1e9,
        gas_used_pct: Number(((Number(b.gasUsed) / Number(b.gasLimit)) * 100).toFixed(2)), transactions: b.transactions.length, as_of: now() };
    },
  },
  {
    path: "/nonce", price: "$0.001", label: "Next nonce",
    description: "Next transaction nonce for an address on Base, Ethereum, Arbitrum, Optimism or Polygon, with how many of its transactions are still pending. For bots building and replacing transactions. $0.001, no API key.",
    params: { address: { required: true, example: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", pattern: ADDR, message: "address must be a 0x… address" }, chain: chainParam },
    output_example: { address: "0xd8dA…6045", chain: "base", next_nonce: 1204, confirmed_nonce: 1204, pending: 0 },
    run: async (q) => {
      const c = ch(q).client;
      const [latest, pending] = await Promise.all([c.getTransactionCount({ address: q.address as Address, blockTag: "latest" }), c.getTransactionCount({ address: q.address as Address, blockTag: "pending" })]);
      return { address: q.address, chain: (q.chain || "base").toLowerCase(), next_nonce: pending, confirmed_nonce: latest, pending: Math.max(0, pending - latest), as_of: now() };
    },
  },
  {
    path: "/allowance", price: "$0.001", label: "Token allowance check",
    description: "Token allowance check: how much of a token can a spender (router, contract, drainer) move from a wallet right now? Amount, symbol and an unlimited-approval flag. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.001, no API key.",
    params: {
      owner: { required: true, example: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", pattern: ADDR, message: "owner must be a 0x… address" },
      spender: { required: true, example: "0x000000000022D473030F116dDEE9F6B43aC78BA3", pattern: ADDR, message: "spender must be a 0x… address" },
      token: { required: true, example: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", pattern: ADDR, message: "token must be a 0x… token address" },
      chain: chainParam,
    },
    output_example: { token: "USDC", owner: "0xd8dA…6045", spender: "0x0000…8BA3", allowance: "0", unlimited: false },
    run: async (q) => {
      const c = ch(q).client;
      const [raw, dec, sym] = await Promise.all([
        c.readContract({ address: q.token as Address, abi: ERC20, functionName: "allowance", args: [q.owner as Address, q.spender as Address] }),
        c.readContract({ address: q.token as Address, abi: ERC20, functionName: "decimals" }).catch(() => 18),
        c.readContract({ address: q.token as Address, abi: ERC20, functionName: "symbol" }).catch(() => null),
      ]);
      const unlimited = (raw as bigint) >= 2n ** 255n;
      return { chain: (q.chain || "base").toLowerCase(), token: sym, token_address: q.token, owner: q.owner, spender: q.spender,
        allowance: unlimited ? "unlimited" : String(Number(raw) / 10 ** Number(dec)), allowance_raw: (raw as bigint).toString(), unlimited,
        note: unlimited ? "Unlimited approval: this spender can move all of this token from the wallet at any time. Revoke it if you no longer use the spender." : null, as_of: now() };
    },
  },
  {
    path: "/nft-info", price: "$0.002", label: "NFT info",
    description: "NFT info: current owner, token URI and the metadata it points to (name, image, attributes) for any ERC-721 or ERC-1155 token on Base, Ethereum, Arbitrum, Optimism or Polygon. IPFS and data: URIs resolved. $0.002, no API key.",
    params: {
      contract: { required: true, example: "0xBC4CA0EdA7647A8aB7C2061c2E118A18a936f13D", pattern: ADDR, message: "contract must be a 0x… NFT contract" },
      tokenId: { required: true, example: "1", pattern: /^\d{1,78}$/, message: "tokenId must be a whole number" },
      chain: { ...chainParam, example: "eth" },
    },
    output_example: { collection: "BoredApeYachtClub", owner: "0x46EF…9b1c", standard: "ERC-721", metadata: { name: null, image: "ipfs://…", attributes: [] } },
    run: async (q) => {
      const c = ch(q).client, a = q.contract as Address, id = BigInt(q.tokenId);
      const [owner, uri721, uri1155, name] = await Promise.all([
        c.readContract({ address: a, abi: NFT, functionName: "ownerOf", args: [id] }).catch(() => null),
        c.readContract({ address: a, abi: NFT, functionName: "tokenURI", args: [id] }).catch(() => null),
        c.readContract({ address: a, abi: NFT, functionName: "uri", args: [id] }).catch(() => null),
        c.readContract({ address: a, abi: NFT, functionName: "name" }).catch(() => null),
      ]);
      const uri = (uri721 ?? (uri1155 ? String(uri1155).replace("{id}", id.toString(16).padStart(64, "0")) : null)) as string | null;
      if (!owner && !uri) return null;
      let metadata: any = null;
      if (uri) {
        try {
          if (uri.startsWith("data:application/json;base64,")) metadata = JSON.parse(Buffer.from(uri.split(",")[1], "base64").toString("utf8"));
          else if (uri.startsWith("data:application/json")) metadata = JSON.parse(decodeURIComponent(uri.split(",").slice(1).join(",")));
          else { const p = await fetchPage(ipfsToHttp(uri)); metadata = p ? JSON.parse(p.body) : null; }
        } catch { metadata = null; }
      }
      return { chain: (q.chain || "base").toLowerCase(), contract: a, token_id: q.tokenId, collection: name, standard: uri721 || owner ? "ERC-721" : "ERC-1155", owner,
        token_uri: uri, metadata: metadata ? { name: metadata.name ?? null, description: typeof metadata.description === "string" ? metadata.description.slice(0, 500) : null,
          image: metadata.image ?? metadata.image_url ?? null, attributes: Array.isArray(metadata.attributes) ? metadata.attributes.slice(0, 50) : [] } : null, as_of: now() };
    },
  },
  {
    path: "/read-contract", price: "$0.001", label: "Read any contract",
    description: "Read any smart contract function: give a function signature like balanceOf(address), its args and return types, get the decoded result. A generic on-chain reader for agents. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.001, no API key.",
    params: {
      address: { required: true, example: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", pattern: ADDR, message: "address must be a 0x… contract" },
      function: { required: true, example: "balanceOf(address)", pattern: /^[A-Za-z_][A-Za-z0-9_]*\([A-Za-z0-9_\[\], ]*\)$/, message: "function must be a signature like balanceOf(address)" },
      args: { example: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", description: "comma-separated arguments, or a JSON array" },
      returns: { example: "uint256", pattern: /^[A-Za-z0-9_\[\], ]*$/, description: "comma-separated return types; omit for raw hex" },
      chain: chainParam,
    },
    output_example: { function: "balanceOf(address)", result: ["123456789"], raw: "0x…" },
    run: async (q) => {
      const ret = (q.returns || "").trim();
      const item: any = parseAbiItem(`function ${q.function} view returns (${ret})`);
      let args: any[] = [];
      if (q.args) { try { args = q.args.trim().startsWith("[") ? JSON.parse(q.args) : q.args.split(",").map((s) => s.trim()); } catch { return null; } }
      if (args.length !== item.inputs.length) return { error: "wrong_arg_count", detail: `${q.function} takes ${item.inputs.length} argument(s), got ${args.length}.` };
      const data = encodeFunctionData({ abi: [item], functionName: item.name, args: args as any });
      try {
        const r = await ch(q).client.call({ to: q.address as Address, data });
        const raw = (r.data ?? "0x") as Hex;
        const decoded = ret ? decodeFunctionResult({ abi: [item], functionName: item.name, data: raw }) : null;
        return { chain: (q.chain || "base").toLowerCase(), address: q.address, function: q.function, args, result: ret ? big(Array.isArray(decoded) ? decoded : [decoded]) : null, raw, as_of: now() };
      } catch (e: any) {
        return { chain: (q.chain || "base").toLowerCase(), address: q.address, function: q.function, args, reverted: true, reason: revertReason(e), as_of: now() };
      }
    },
  },
  {
    path: "/simulate-tx", price: "$0.002", label: "Simulate a transaction",
    description: "Simulate a transaction before sending it: will it succeed or revert, the revert reason if it fails, and the gas it needs. Give from, to, calldata and value. Base, Ethereum, Arbitrum, Optimism, Polygon. Nothing is broadcast. $0.002, no API key.",
    params: {
      from: { required: true, example: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", pattern: ADDR, message: "from must be a 0x… address" },
      to: { required: true, example: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", pattern: ADDR, message: "to must be a 0x… address" },
      data: { example: "0xa9059cbb000000000000000000000000000000000000000000000000000000000000dead00000000000000000000000000000000000000000000000000000000000f4240", pattern: HEX, message: "data must be 0x-prefixed hex" },
      value: { example: "0", pattern: /^\d+(\.\d+)?$/, description: "native coin amount in ETH/POL" },
      chain: chainParam,
    },
    output_example: { success: false, revert_reason: "ERC20: transfer amount exceeds balance", gas_estimate: null },
    run: async (q) => {
      const c = ch(q).client;
      const tx: any = { account: q.from as Address, to: q.to as Address, data: (q.data || "0x") as Hex, value: BigInt(Math.round(Number(q.value || "0") * 1e9)) * 10n ** 9n };
      const base = { chain: (q.chain || "base").toLowerCase(), from: q.from, to: q.to, value: q.value || "0" };
      if (tx.value > 0n) {
        const bal = await c.getBalance({ address: q.from as Address }).catch(() => null);
        if (bal != null && bal < tx.value) return { ...base, success: false, revert_reason: `insufficient native balance: the sender holds ${Number(bal) / 1e18} but the transaction sends ${q.value}`, gas_estimate: null, as_of: now() };
      }
      try {
        await c.call(tx);
        const gas = await c.estimateGas(tx).catch(() => null);
        return { ...base, success: true, gas_estimate: gas == null ? null : Number(gas), note: "Simulated against the latest block with eth_call; nothing was sent. State can change before your real transaction lands.", as_of: now() };
      } catch (e: any) {
        const msg = `${e?.shortMessage ?? ""} ${e?.details ?? ""} ${e?.message ?? ""}`;
        const reason = /insufficient funds|exceeds balance.*gas|gas \* price \+ value/i.test(msg)
          ? "insufficient native balance: the sender cannot cover value + gas"
          : revertReason(e) ?? String(e?.shortMessage ?? "reverted").slice(0, 200);
        return { ...base, success: false, revert_reason: reason, gas_estimate: null, as_of: now() };
      }
    },
  },
  {
    path: "/oracle-price", price: "$0.001", label: "Chainlink oracle price",
    description: "Chainlink oracle price read on-chain: ETH, BTC, LINK, USDC, USDT, DAI, EUR or gold (XAU) in USD, with the round's update time and age. The same price DeFi protocols use, straight from the feed. $0.001, no API key.",
    params: { pair: { required: true, example: "ETH/USD", enum: Object.keys(FEEDS), message: `pair must be one of: ${Object.keys(FEEDS).join(", ")}` } },
    output_example: { pair: "ETH/USD", price: 3012.45, updated_at: "2026-12-01T14:59:11.000Z", age_seconds: 52, source: "Chainlink on Ethereum" },
    run: async (q) => {
      const pair = q.pair.toUpperCase();
      const a = FEEDS[pair];
      if (!a) return null;
      const c = CHAINS.eth.client;
      const [round, dec, desc] = await Promise.all([
        c.readContract({ address: a, abi: FEED, functionName: "latestRoundData" }),
        c.readContract({ address: a, abi: FEED, functionName: "decimals" }),
        c.readContract({ address: a, abi: FEED, functionName: "description" }),
      ]);
      const updated = Number((round as any)[3]);
      return { pair, feed_description: desc, price: Number((round as any)[1]) / 10 ** Number(dec), updated_at: new Date(updated * 1000).toISOString(),
        age_seconds: Math.round(Date.now() / 1000 - updated), feed: a, source: "Chainlink on Ethereum mainnet", as_of: now() };
    },
  },
  {
    path: "/contract-abi", price: "$0.001", label: "Contract ABI",
    description: "Contract ABI from Sourcify: the verified interface of any contract, plus a readable list of its functions and events, and the implementation's ABI when it is a proxy. For agents building calls. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.001, no API key.",
    params: { address: { required: true, example: "0x940181a94A35A4569E4529A3CDfB74e38FD98631", pattern: ADDR, message: "address must be a 0x… contract" }, chain: chainParam },
    output_example: { verified: true, name: "Aero", functions: ["balanceOf(address) view returns (uint256)"], events: ["Transfer(address,address,uint256)"] },
    run: async (q) => {
      const id = ch(q).id;
      const get = async (a: string) => {
        const r = await fetch(`https://sourcify.dev/server/v2/contract/${id}/${a}?fields=abi,compilation,proxyResolution`, { signal: AbortSignal.timeout(10_000) });
        return r.status === 404 ? "missing" : r.ok ? r.json() : null;
      };
      const j: any = await get(q.address);
      if (j === "missing") return { chain: (q.chain || "base").toLowerCase(), address: q.address, verified: false, detail: "Not verified on Sourcify, so no ABI is published there.", as_of: now() };
      if (!j) return null;
      let abi: any[] = j.abi ?? [];
      const impl = j.proxyResolution?.implementations?.[0]?.address;
      if (j.proxyResolution?.isProxy && impl) { const k: any = await get(impl).catch(() => null); if (k && k !== "missing" && Array.isArray(k.abi)) abi = [...abi, ...k.abi]; }
      const sig = (x: any) => `${x.name}(${(x.inputs ?? []).map((i: any) => i.type).join(",")})`;
      return { chain: (q.chain || "base").toLowerCase(), address: q.address, verified: true, name: j.compilation?.name ?? null, proxy: !!j.proxyResolution?.isProxy, implementation: impl ?? null,
        functions: abi.filter((x) => x.type === "function").map((x) => `${sig(x)}${x.stateMutability === "view" || x.stateMutability === "pure" ? " view" : ""}${x.outputs?.length ? ` returns (${x.outputs.map((o: any) => o.type).join(",")})` : ""}`),
        events: abi.filter((x) => x.type === "event").map(sig), abi, as_of: now() };
    },
  },

  // ─── Web tools ───────────────────────────────────────────────────────────
  {
    path: "/extract-links", price: "$0.001", label: "Extract links",
    description: "Extract every link from a web page: absolute URLs with their link text, split into internal and external, de-duplicated. For crawlers and research agents. $0.001, no API key.",
    params: { url: { required: true, example: "https://www.x402.org", pattern: /^https?:\/\/\S+$/, message: "url must be an absolute http(s) URL" } },
    output_example: { url: "https://www.x402.org", count: 42, internal: [{ url: "https://www.x402.org/ecosystem", text: "Ecosystem" }], external: [] },
    run: async (q) => {
      const p = await fetchPage(q.url);
      if (!p || !p.contentType.includes("html")) return null;
      const { document } = parseHTML(p.body);
      const origin = new URL(q.url).host;
      const seen = new Set<string>(); const internal: any[] = []; const external: any[] = [];
      for (const a of (document as any).querySelectorAll("a[href]")) {
        let u: URL; try { u = new URL(a.getAttribute("href"), q.url); } catch { continue; }
        if (!/^https?:$/.test(u.protocol)) continue;
        u.hash = ""; const k = u.toString(); if (seen.has(k)) continue; seen.add(k);
        (u.host === origin ? internal : external).push({ url: k, text: String(a.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 120) || null });
        if (seen.size >= 1000) break;
      }
      return { url: q.url, count: seen.size, internal, external, as_of: now() };
    },
  },
  {
    path: "/robots-check", price: "$0.001", label: "robots.txt check",
    description: "robots.txt check: may this crawler fetch this URL? Allowed or disallowed with the matching rule, crawl-delay and the site's declared sitemaps, for any user agent. For polite scrapers and research agents. $0.001, no API key.",
    params: { url: { required: true, example: "https://github.com/coinbase/x402", pattern: /^https?:\/\/\S+$/, message: "url must be an absolute http(s) URL" }, agent: { example: "GPTBot", default: "*", description: "user agent token to check" } },
    output_example: { url: "https://github.com/coinbase/x402", agent: "*", allowed: true, matched_rule: null, crawl_delay: null, sitemaps: [] },
    run: async (q) => {
      const u = new URL(q.url);
      const r: any = await W.web(`${u.protocol}//${u.host}/robots.txt`, "GET");
      const agent = (q.agent || "*").toLowerCase();
      if (r.status >= 400) return { url: q.url, agent, robots_txt: "absent", allowed: true, detail: `No robots.txt (HTTP ${r.status}): everything is allowed by default.`, as_of: now() };
      const groups: { agents: string[]; rules: { allow: boolean; path: string }[]; delay: number | null }[] = [];
      const sitemaps: string[] = [];
      let cur: (typeof groups)[number] | null = null, lastWasAgent = false;
      for (const line of String(r.body).split(/\r?\n/)) {
        const [k0, ...v] = line.replace(/#.*/, "").split(":"); const k = k0.trim().toLowerCase(); const val = v.join(":").trim();
        if (!k) continue;
        if (k === "user-agent") { if (!lastWasAgent || !cur) { cur = { agents: [], rules: [], delay: null }; groups.push(cur); } cur.agents.push(val.toLowerCase()); lastWasAgent = true; continue; }
        lastWasAgent = false;
        if (k === "sitemap") { sitemaps.push(val); continue; }
        if (!cur) continue;
        if (k === "allow" || k === "disallow") { if (val || k === "allow") cur.rules.push({ allow: k === "allow", path: val }); }
        if (k === "crawl-delay") cur.delay = Number(val) || null;
      }
      const g = groups.find((x) => x.agents.some((a) => a !== "*" && agent.includes(a))) ?? groups.find((x) => x.agents.includes("*"));
      const path = u.pathname + u.search;
      const re = (p: string) => new RegExp("^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$"));
      const hits = (g?.rules ?? []).filter((x) => x.path && re(x.path).test(path)).sort((a, b) => b.path.length - a.path.length || (a.allow ? -1 : 1));
      const top = hits[0];
      return { url: q.url, agent, allowed: top ? top.allow : true, matched_rule: top ? `${top.allow ? "Allow" : "Disallow"}: ${top.path}` : null,
        group: g ? g.agents : null, crawl_delay: g?.delay ?? null, sitemaps: sitemaps.slice(0, 20), as_of: now() };
    },
  },
  {
    path: "/sitemap", price: "$0.002", label: "Sitemap reader",
    description: "Sitemap reader: every page URL a site lists in its sitemap.xml (following sitemap indexes and robots.txt), with last-modified dates, up to 2,000 URLs. Map a site before crawling it. $0.002, no API key.",
    params: { url: { required: true, example: "https://blog.ethereum.org", pattern: /^https?:\/\/\S+$/, message: "url must be a site or sitemap URL" } },
    output_example: { site: "https://blog.ethereum.org", sitemaps_read: 1, count: 1200, urls: [{ loc: "https://blog.ethereum.org/2026/11/28/devcon-8-recap", lastmod: "2026-11-28" }] },
    run: async (q) => {
      const u = new URL(q.url);
      let starts: string[] = /\.xml(\.gz)?$/i.test(u.pathname) ? [q.url] : [];
      if (!starts.length) {
        const rb: any = await W.web(`${u.protocol}//${u.host}/robots.txt`, "GET").catch(() => null);
        starts = String(rb?.body ?? "").split(/\r?\n/).filter((l) => /^sitemap:/i.test(l.trim())).map((l) => l.split(/:(.+)/)[1].trim()).slice(0, 5);
        if (!starts.length) starts = [`${u.protocol}//${u.host}/sitemap.xml`];
      }
      const urls: { loc: string; lastmod: string | null }[] = []; let read = 0; const queue = [...starts];
      while (queue.length && read < 8 && urls.length < 2000) {
        const sm = queue.shift()!;
        const p = await fetchPage(sm).catch(() => null); read++;
        if (!p) continue;
        const doc: any = new DOMParser().parseFromString(p.body, "text/xml");
        for (const s of doc.querySelectorAll("sitemap > loc")) if (queue.length < 20) queue.push(String(s.textContent).trim());
        for (const n of doc.querySelectorAll("url")) {
          const loc = n.querySelector("loc")?.textContent?.trim(); if (!loc) continue;
          urls.push({ loc, lastmod: n.querySelector("lastmod")?.textContent?.trim() ?? null });
          if (urls.length >= 2000) break;
        }
      }
      if (!urls.length) return null; // no sitemap, or the site blocks automated access: uncharged
      return { site: `${u.protocol}//${u.host}`, sitemaps_read: read, count: urls.length, truncated: urls.length >= 2000, urls, as_of: now() };
    },
  },
  {
    path: "/dns-lookup", price: "$0.001", label: "DNS lookup",
    description: "DNS lookup: A, AAAA, MX, TXT, NS, CNAME and CAA records for any domain in one call (or one type). Check mail setup, SPF/DMARC, hosting and verification records. $0.001, no API key.",
    params: { domain: { required: true, example: "coinbase.com", pattern: DOMAIN, message: "domain must look like example.com" }, type: { default: "all", enum: ["all", "A", "AAAA", "MX", "TXT", "NS", "CNAME", "CAA"] } },
    output_example: { domain: "coinbase.com", A: ["104.18.6.10"], MX: [{ exchange: "aspmx.l.google.com", priority: 1 }], TXT: ["v=spf1 …"] },
    run: async (q) => {
      const d = cleanDomain(q.domain); const ty = (q.type || "all").toUpperCase();
      const want = ty === "ALL" ? ["A", "AAAA", "MX", "TXT", "NS", "CNAME", "CAA"] : [ty];
      const out: any = { domain: d };
      await Promise.all(want.map(async (k) => {
        try { out[k] = k === "TXT" ? (await resolver.resolveTxt(d)).map((x) => x.join("")) : await (resolver as any)[`resolve${k === "A" ? "4" : k === "AAAA" ? "6" : k.charAt(0) + k.slice(1).toLowerCase()}`](d); }
        catch { out[k] = []; }
      }));
      out.spf = (out.TXT ?? []).find((x: string) => /^v=spf1/i.test(x)) ?? null;
      if (ty === "ALL") out.dmarc = await resolver.resolveTxt("_dmarc." + d).then((r) => r.map((x) => x.join("")).find((x) => /^v=DMARC1/i.test(x)) ?? null).catch(() => null);
      out.as_of = now();
      return out;
    },
  },
  {
    path: "/ssl-check", price: "$0.001", label: "SSL certificate check",
    description: "SSL certificate check: is the HTTPS certificate valid, who issued it, which names it covers, and how many days until it expires. For uptime bots and security checks. $0.001, no API key.",
    params: { domain: { required: true, example: "github.com", pattern: /^(https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}(:\d+)?([/?#].*)?$/i, message: "domain must look like example.com" } },
    output_example: { domain: "github.com", valid: true, issuer: "Sectigo Limited", days_left: 64, names: ["github.com", "www.github.com"] },
    run: async (q) => {
      const d = cleanDomain(q.domain);
      await W.assertSafeUrl("https://" + d);
      return await new Promise((resolve) => {
        const s = tls.connect({ host: d, port: 443, servername: d, timeout: 8000, rejectUnauthorized: false }, () => {
          const c: any = s.getPeerCertificate();
          const to = c?.valid_to ? Date.parse(c.valid_to) : NaN;
          resolve({ domain: d, valid: s.authorized, error: s.authorized ? null : String(s.authorizationError ?? ""), issuer: c?.issuer?.O ?? c?.issuer?.CN ?? null,
            subject: c?.subject?.CN ?? null, names: String(c?.subjectaltname ?? "").split(",").map((x: string) => x.trim().replace(/^DNS:/, "")).filter(Boolean).slice(0, 50),
            valid_from: c?.valid_from ? new Date(c.valid_from).toISOString() : null, valid_to: Number.isFinite(to) ? new Date(to).toISOString() : null,
            days_left: Number.isFinite(to) ? Math.floor((to - Date.now()) / 86_400_000) : null, protocol: s.getProtocol(), as_of: now() });
          s.end();
        });
        s.on("error", (e) => resolve({ domain: d, valid: false, error: String(e.message).slice(0, 160), as_of: now() }));
        s.on("timeout", () => { s.destroy(); resolve({ domain: d, valid: false, error: "timeout", as_of: now() }); });
      });
    },
  },
  {
    path: "/http-check", price: "$0.001", label: "HTTP status check",
    description: "HTTP status check: is this URL up? Final status code, every redirect hop, response time in ms, content type, server and size. An uptime and redirect checker for agents. $0.001, no API key.",
    params: { url: { required: true, example: "http://github.com", pattern: /^https?:\/\/\S+$/, message: "url must be an absolute http(s) URL" } },
    output_example: { url: "http://github.com", up: true, status: 200, final_url: "https://github.com/", redirects: [{ status: 301, location: "https://github.com/" }], response_ms: 212 },
    run: async (q) => {
      let cur = q.url; const hops: { status: number; location: string }[] = []; const t0 = Date.now();
      for (let i = 0; i <= 8; i++) {
        await W.assertSafeUrl(cur);
        const r = await fetch(cur, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(12_000), headers: { "user-agent": "x402-seller-http-check/1.0" } });
        const loc = r.headers.get("location");
        if (r.status >= 300 && r.status < 400 && loc) { hops.push({ status: r.status, location: new URL(loc, cur).toString() }); cur = new URL(loc, cur).toString(); await r.body?.cancel(); continue; }
        const len = Number(r.headers.get("content-length")) || null; await r.body?.cancel();
        return { url: q.url, up: r.status < 400, status: r.status, final_url: cur, redirects: hops, response_ms: Date.now() - t0,
          content_type: r.headers.get("content-type"), server: r.headers.get("server"), content_length: len, as_of: now() };
      }
      return { url: q.url, up: false, status: null, error: "more than 8 redirects", redirects: hops, as_of: now() };
    },
  },
  {
    path: "/rss-to-json", price: "$0.001", label: "RSS to JSON",
    description: "RSS to JSON: read any RSS or Atom feed and get its items as clean JSON (title, link, date, summary, author), newest first, up to 50. For news and monitoring agents. $0.001, no API key.",
    params: { url: { required: true, example: "https://blog.ethereum.org/feed.xml", pattern: /^https?:\/\/\S+$/, message: "url must be an absolute http(s) feed URL" } },
    output_example: { feed: "Ethereum Foundation Blog", items: [{ title: "…", link: "https://blog.ethereum.org/…", published: "2026-11-28T…", summary: "…" }] },
    run: async (q) => {
      const p = await fetchPage(q.url);
      if (!p) return null;
      const doc: any = new DOMParser().parseFromString(p.body, "text/xml");
      const txt = (n: any, sel: string) => n?.querySelector(sel)?.textContent?.trim() || null;
      const strip = (s: string | null) => (s ? s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 500) : null);
      const date = (s: string | null) => { const d = s ? Date.parse(s) : NaN; return Number.isFinite(d) ? new Date(d).toISOString() : s; };
      let items = [...doc.querySelectorAll("item")].map((n: any) => ({ title: txt(n, "title"), link: txt(n, "link"), published: date(txt(n, "pubDate") ?? txt(n, "date")), summary: strip(txt(n, "description")), author: txt(n, "author") ?? txt(n, "creator") }));
      if (!items.length) items = [...doc.querySelectorAll("entry")].map((n: any) => ({ title: txt(n, "title"), link: n.querySelector("link[rel=alternate]")?.getAttribute("href") ?? n.querySelector("link")?.getAttribute("href") ?? null,
        published: date(txt(n, "published") ?? txt(n, "updated")), summary: strip(txt(n, "summary") ?? txt(n, "content")), author: txt(n, "author > name") }));
      if (!items.length) return null;
      items.sort((a: any, b: any) => (Date.parse(b.published ?? "") || 0) - (Date.parse(a.published ?? "") || 0));
      return { url: q.url, feed: txt(doc, "channel > title") ?? txt(doc, "feed > title"), count: Math.min(items.length, 50), items: items.slice(0, 50), as_of: now() };
    },
  },
  {
    path: "/email-validate", price: "$0.001", label: "Email validation",
    description: "Email validation: is this address well-formed, does its domain accept mail (MX records), is it a disposable throwaway or a role account (info@, admin@)? No email is sent. For lead and signup agents. $0.001, no API key.",
    params: { email: { required: true, example: "support@coinbase.com", pattern: /^[^@\s]{1,64}@[^@\s]{3,253}$/, message: "email must look like name@example.com" } },
    output_example: { email: "support@coinbase.com", valid_syntax: true, mx: true, disposable: false, role_account: true, deliverable_guess: "likely" },
    run: async (q) => {
      const email = q.email.trim(); const [local, domain0] = email.split("@"); const domain = (domain0 ?? "").toLowerCase();
      const syntax = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local) && !local.startsWith(".") && !local.endsWith(".") && !local.includes("..") && DOMAIN.test(domain);
      const mx = syntax ? await dns.resolveMx(domain).catch(() => []) : [];
      const a = syntax && !mx.length ? await dns.resolve4(domain).catch(() => []) : [];
      const disposable = DISPOSABLE.has(domain);
      const role = /^(info|admin|support|sales|contact|hello|help|noreply|no-reply|billing|office|team|marketing|abuse|postmaster|webmaster|security)$/i.test(local);
      const accepts = mx.length > 0 || a.length > 0;
      return { email, valid_syntax: syntax, domain, mx: mx.length > 0, mx_hosts: mx.sort((x, y) => x.priority - y.priority).map((m) => m.exchange).slice(0, 3), disposable, role_account: role,
        deliverable_guess: !syntax || !accepts ? "no" : disposable ? "risky" : "likely",
        note: "Checked syntax and DNS only; no mailbox is contacted, so a 'likely' address can still bounce.", as_of: now() };
    },
  },

  // ─── Data tools ──────────────────────────────────────────────────────────
  {
    path: "/fx-rate", price: "$0.001", label: "Currency exchange rate",
    description: "Currency exchange rate: convert between USD, EUR, GBP, JPY and 30+ fiat currencies at the European Central Bank's daily reference rate, with an optional amount. $0.001, no API key.",
    params: { from: { required: true, example: "USD", pattern: /^[A-Za-z]{3}$/, message: "from must be a 3-letter currency code" }, to: { required: true, example: "EUR", pattern: /^[A-Za-z]{3}(,[A-Za-z]{3}){0,9}$/, message: "to must be 3-letter codes, comma-separated" }, amount: { example: "100", pattern: /^\d+(\.\d+)?$/ } },
    output_example: { from: "USD", amount: 100, date: "2026-11-30", rates: { EUR: 0.918 }, converted: { EUR: 91.79 } },
    run: async (q) => {
      const from = q.from.toUpperCase(), to = q.to.toUpperCase(), amount = Number(q.amount || 1);
      const j: any = await cached(`fx:${from}:${to}`, () => getJson(`https://api.frankfurter.dev/v1/latest?base=${from}&symbols=${to}`)).catch(() => null);
      if (!j?.rates || !Object.keys(j.rates).length) return null;
      return { from, amount, date: j.date, rates: j.rates, converted: Object.fromEntries(Object.entries(j.rates).map(([k, v]) => [k, Number(((v as number) * amount).toFixed(4))])),
        source: "European Central Bank reference rates via Frankfurter (updated each working day around 16:00 CET)", as_of: now() };
    },
  },
  {
    path: "/wiki-summary", price: "$0.001", label: "Wikipedia summary",
    description: "Wikipedia summary: the opening summary of any English Wikipedia article, with its short description, thumbnail and link. Fast background facts for agents. Content CC BY-SA 4.0, attribution included. $0.001, no API key.",
    params: { title: { required: true, example: "Ethereum", pattern: /^.{1,200}$/, message: "title must be 1-200 characters" } },
    output_example: { title: "Ethereum", description: "Blockchain-based computing platform", extract: "Ethereum is a decentralized blockchain…", url: "https://en.wikipedia.org/wiki/Ethereum" },
    run: async (q) => {
      const r = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(q.title.trim().replace(/ /g, "_"))}?redirect=true`, {
        headers: { "user-agent": "x402-seller/1.0 (https://x402-seller-m8nx.onrender.com; paid agent API)", accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
      if (!r.ok) return null;
      const j: any = await r.json();
      if (j.type === "not_found" || !j.extract) return null;
      return { title: j.title, description: j.description ?? null, type: j.type, extract: j.extract, thumbnail: j.thumbnail?.source ?? null,
        url: j.content_urls?.desktop?.page ?? null, license: "CC BY-SA 4.0", attribution: `From the Wikipedia article "${j.title}", ${j.content_urls?.desktop?.page ?? ""}, licensed CC BY-SA 4.0.`, as_of: now() };
    },
  },
  {
    path: "/holidays", price: "$0.001", label: "Public holidays",
    description: "Public holidays for 100+ countries by year: date, local and English name, and whether it is nationwide. Plan around bank and market closures. $0.001, no API key.",
    params: { country: { required: true, example: "US", pattern: /^[A-Za-z]{2}$/, message: "country must be a 2-letter ISO code" }, year: { example: "2026", pattern: /^20\d\d$/, message: "year must be like 2026" } },
    output_example: { country: "US", year: 2026, count: 11, holidays: [{ date: "2026-01-01", name: "New Year's Day", local_name: "New Year's Day", nationwide: true }] },
    run: async (q) => {
      const c = q.country.toUpperCase(), y = q.year || String(new Date().getUTCFullYear());
      const j: any = await cached(`hol:${c}:${y}`, () => getJson(`https://date.nager.at/api/v3/PublicHolidays/${y}/${c}`)).catch(() => null);
      if (!Array.isArray(j) || !j.length) return null;
      const today = new Date().toISOString().slice(0, 10);
      return { country: c, year: Number(y), count: j.length, next: j.find((h: any) => h.date >= today)?.date ?? null,
        holidays: j.map((h: any) => ({ date: h.date, name: h.name, local_name: h.localName, nationwide: h.global !== false, types: h.types })), source: "Nager.Date", as_of: now() };
    },
  },
  {
    path: "/qr-code", price: "$0.001", label: "QR code generator",
    description: "QR code generator: turn any text, URL or payment link into a QR code, returned as SVG markup and a PNG data URL. For agents that need to show a link or address to a human. $0.001, no API key.",
    params: { data: { required: true, example: "https://x402-seller-m8nx.onrender.com", pattern: /^[\s\S]{1,2000}$/, message: "data must be 1-2000 characters" } },
    output_example: { data: "https://x402-seller-m8nx.onrender.com", svg: "<svg …>", png_data_url: "data:image/png;base64,…" },
    run: async (q) => {
      const [svg, png] = await Promise.all([QRCode.toString(q.data, { type: "svg", margin: 2, errorCorrectionLevel: "M" }), QRCode.toDataURL(q.data, { margin: 2, width: 512, errorCorrectionLevel: "M" })]);
      return { data: q.data, svg, png_data_url: png, size_px: 512, as_of: now() };
    },
  },
  // ─── Batch 2 (2026-12-01): payments, events, identity, web security, text, world data ───
  {
    path: "/payment-check", price: "$0.002", label: "Payment received check",
    description: "Payment received check: did this address receive USDC (or USDT, DAI, WETH, any token) in the last hours, and how much? Every incoming transfer with sender, amount, time and tx hash, filterable by sender and minimum amount. For agents that sell something and must confirm they were paid. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.002, no API key.",
    params: {
      address: { required: true, example: "0x72B944dA66263bE35c2a2eDFeF5c525d58fa53Df", pattern: ADDR, message: "address must be a 0x… address" },
      token: { default: "USDC", example: "USDC", pattern: /^(USDC|USDT|DAI|WETH|0x[a-fA-F0-9]{40})$/i, message: "token must be USDC, USDT, DAI, WETH or a 0x… token address" },
      hours: { default: "24", example: "24", pattern: /^([1-9]|1\d|2[0-4])$/, message: "hours must be 1-24" },
      min_amount: { example: "0.001", pattern: /^\d+(\.\d+)?$/ },
      from: { pattern: ADDR, message: "from must be a 0x… address", description: "only count transfers from this sender" },
      chain: chainParam,
    },
    output_example: { address: "0x72B9…53Df", token: "USDC", hours: 24, received: 2, total: 0.013, transfers: [{ from: "0x6c57…", amount: 0.003, at: "2026-11-25T03:56:34Z", tx: "0x…" }] },
    run: async (q) => {
      const chain = (q.chain || "base").toLowerCase(); const c = CHAINS[chain].client;
      const tokenAddr = (ADDR.test(q.token) ? q.token : STABLES[chain]?.[q.token.toUpperCase()]) as Address | undefined;
      if (!tokenAddr) return { error: "unknown_token", detail: `${q.token} is not known on ${chain}; pass its 0x… address.` };
      const dec = Number(await c.readContract({ address: tokenAddr, abi: ERC20, functionName: "decimals" }).catch(() => 18));
      const sym = await c.readContract({ address: tokenAddr, abi: ERC20, functionName: "symbol" }).catch(() => q.token);
      const head = await c.getBlockNumber();
      const span = BigInt(Math.round((Number(q.hours) * 3600) / BLOCK_SECONDS[chain]));
      const step = BigInt(chain === "polygon" ? 9000 : 45000);
      const transfer = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
      const logs: any[] = [];
      for (let b = head - span; b <= head; b += step) {
        const to = b + step - 1n > head ? head : b + step - 1n;
        logs.push(...(await c.getLogs({ address: tokenAddr, event: transfer, args: { to: q.address as Address, ...(q.from ? { from: q.from as Address } : {}) }, fromBlock: b, toBlock: to })));
      }
      const min = Number(q.min_amount || 0);
      const rows = logs.map((l) => ({ from: l.args.from, amount: Number(l.args.value) / 10 ** dec, block: Number(l.blockNumber), tx: l.transactionHash })).filter((r) => r.amount >= min);
      const tsOf = async (bn: number) => new Date(Number((await c.getBlock({ blockNumber: BigInt(bn) })).timestamp) * 1000).toISOString();
      const recent = rows.slice(-50).reverse();
      const withTime = await Promise.all(recent.map(async (r) => ({ ...r, at: await tsOf(r.block).catch(() => null) })));
      return { address: q.address, chain, token: sym, token_address: tokenAddr, hours: Number(q.hours), received: rows.length,
        total: Number(rows.reduce((s, r) => s + r.amount, 0).toFixed(6)), transfers: withTime, as_of: now() };
    },
  },
  {
    path: "/tx-transfers", price: "$0.002", label: "Token transfers in a transaction",
    description: "Token transfers in a transaction: every ERC-20, NFT (ERC-721) and ERC-1155 movement inside a transaction, decoded with token symbols and human amounts. See what a swap, airdrop or contract call actually moved. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.002, no API key.",
    params: { hash: { required: true, example: "0x0c07851e2196dcef7a31578f88ffc80aaa8e2b93c8341adab2593e418c82f196", pattern: /^0x[a-fA-F0-9]{64}$/, message: "hash must be a 0x… 32-byte transaction hash" }, chain: chainParam },
    output_example: { hash: "0x0c07…", status: "success", transfers: [{ standard: "ERC-20", token: "USDC", from: "0x625d…", to: "0x72B9…", amount: 0.005 }] },
    run: async (q) => {
      const c = ch(q).client;
      const rc = await c.getTransactionReceipt({ hash: q.hash as Hex }).catch(() => null);
      if (!rc) return null;
      const T = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", T1155 = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";
      const meta = new Map<string, { symbol: string | null; decimals: number | null }>();
      const metaOf = async (a: string) => {
        if (!meta.has(a)) meta.set(a, { symbol: await c.readContract({ address: a as Address, abi: ERC20, functionName: "symbol" }).catch(() => null), decimals: await c.readContract({ address: a as Address, abi: ERC20, functionName: "decimals" }).then(Number).catch(() => null) });
        return meta.get(a)!;
      };
      const addr = (topic: string) => "0x" + topic.slice(26);
      const out: any[] = [];
      for (const l of rc.logs.slice(0, 200)) {
        if (l.topics[0] === T && l.topics.length === 3) { const m = await metaOf(l.address); out.push({ standard: "ERC-20", token: m.symbol, token_address: l.address, from: addr(l.topics[1]!), to: addr(l.topics[2]!), amount: m.decimals == null ? null : Number(BigInt(l.data)) / 10 ** m.decimals, raw: BigInt(l.data).toString() }); }
        else if (l.topics[0] === T && l.topics.length === 4) { const m = await metaOf(l.address); out.push({ standard: "ERC-721", token: m.symbol, token_address: l.address, from: addr(l.topics[1]!), to: addr(l.topics[2]!), token_id: BigInt(l.topics[3]!).toString() }); }
        else if (l.topics[0] === T1155 && l.topics.length === 4) { out.push({ standard: "ERC-1155", token_address: l.address, from: addr(l.topics[2]!), to: addr(l.topics[3]!), token_id: BigInt("0x" + l.data.slice(2, 66)).toString(), amount: BigInt("0x" + l.data.slice(66, 130)).toString() }); }
      }
      return { chain: (q.chain || "base").toLowerCase(), hash: q.hash, status: rc.status, block: Number(rc.blockNumber), from: rc.from, to: rc.to, transfer_count: out.length, transfers: out, as_of: now() };
    },
  },
  {
    path: "/read-events", price: "$0.002", label: "Read contract events",
    description: "Read contract events: decoded logs for any event signature on any contract over the last N blocks (up to 10,000), newest first. E.g. Transfer, Swap, Approval or your own. For agents watching a contract. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.002, no API key.",
    params: {
      address: { required: true, example: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", pattern: ADDR, message: "address must be a 0x… contract" },
      event: { required: true, example: "Transfer(address indexed from, address indexed to, uint256 value)", pattern: /^[A-Za-z_][A-Za-z0-9_]*\([A-Za-z0-9_\[\], ]*\)$/, message: "event must be a signature like Transfer(address indexed from, address indexed to, uint256 value)" },
      blocks: { default: "100", example: "100", pattern: /^\d{1,5}$/, message: "blocks must be 1-10000" },
      chain: chainParam,
    },
    output_example: { event: "Transfer", count: 182, logs: [{ block: 39123456, tx: "0x…", args: { from: "0x…", to: "0x…", value: "1000000" } }] },
    run: async (q) => {
      const c = ch(q).client;
      const ev: any = parseAbiItem(`event ${q.event}`);
      const n = BigInt(Math.min(10_000, Math.max(1, Number(q.blocks || 100))));
      const head = await c.getBlockNumber();
      const logs: any[] = await c.getLogs({ address: q.address as Address, event: ev, fromBlock: head - n + 1n, toBlock: head });
      return { chain: (q.chain || "base").toLowerCase(), address: q.address, event: ev.name, from_block: Number(head - n + 1n), to_block: Number(head), count: logs.length,
        truncated: logs.length > 200, logs: logs.slice(-200).reverse().map((l) => ({ block: Number(l.blockNumber), tx: l.transactionHash, log_index: l.logIndex, args: big(l.args) })), as_of: now() };
    },
  },
  {
    path: "/block-at-time", price: "$0.001", label: "Block at a timestamp",
    description: "Block at a timestamp: the block number closest to any date or Unix time on Base, Ethereum, Arbitrum, Optimism or Polygon. For historical balance and state queries. $0.001, no API key.",
    params: { timestamp: { required: true, example: "2026-11-01T00:00:00Z", pattern: /^(\d{9,11}|\d{4}-\d\d-\d\d(T[\d:.]+Z?)?)$/, message: "timestamp must be Unix seconds or an ISO date" }, chain: chainParam },
    output_example: { chain: "base", target: "2026-11-01T00:00:00.000Z", block: 37700000, block_time: "2026-11-01T00:00:01.000Z", off_by_seconds: 1 },
    run: async (q) => {
      const c = ch(q).client;
      const target = /^\d+$/.test(q.timestamp) ? Number(q.timestamp) : Math.floor(Date.parse(q.timestamp) / 1000);
      const head = await c.getBlock({ blockTag: "latest" });
      if (!Number.isFinite(target) || target > Number(head.timestamp)) return { error: "future_or_invalid", detail: "The timestamp is in the future or not a valid date." };
      const ts = async (n: bigint) => Number((await c.getBlock({ blockNumber: n })).timestamp);
      let lo = 1n, hi = head.number as bigint, steps = 0;
      if (target <= (await ts(lo))) return { chain: (q.chain || "base").toLowerCase(), target: new Date(target * 1000).toISOString(), block: 1, detail: "Before the chain's first blocks." };
      while (hi - lo > 1n && steps < 40) { const mid = (lo + hi) / 2n; if ((await ts(mid)) <= target) lo = mid; else hi = mid; steps++; }
      const [tl, th] = await Promise.all([ts(lo), ts(hi)]);
      const best = target - tl <= th - target ? { n: lo, t: tl } : { n: hi, t: th };
      return { chain: (q.chain || "base").toLowerCase(), target: new Date(target * 1000).toISOString(), block: Number(best.n), block_time: new Date(best.t * 1000).toISOString(), off_by_seconds: Math.abs(best.t - target), as_of: now() };
    },
  },
  {
    path: "/ens-profile", price: "$0.001", label: "ENS profile",
    description: "ENS profile: the address, avatar and public profile records (website, Twitter/X, GitHub, Telegram, Discord, email, description) behind an ENS or Basename like vitalik.eth or name.base.eth. $0.001, no API key.",
    params: { name: { required: true, example: "vitalik.eth", pattern: /^[^\s/?#]{3,255}\.eth$/i, message: "name must be an ENS name ending in .eth" } },
    output_example: { name: "vitalik.eth", address: "0xd8dA…6045", avatar: "https://…", records: { url: "https://vitalik.ca", "com.twitter": "VitalikButerin" } },
    run: async (q) => {
      const c = CHAINS.eth.client; const name = normalizeName(q.name);
      if (!name) return null;
      const keys = ["url", "description", "com.twitter", "com.github", "org.telegram", "com.discord", "email", "location"];
      const [address, avatar, ...vals] = await Promise.all([c.getEnsAddress({ name }).catch(() => null), c.getEnsAvatar({ name }).catch(() => null), ...keys.map((key) => c.getEnsText({ name, key }).catch(() => null))]);
      if (!address && vals.every((v) => !v)) return null;
      return { name, address, avatar, records: Object.fromEntries(keys.map((k, i) => [k, vals[i]]).filter(([, v]) => v)), as_of: now() };
    },
  },
  {
    path: "/whois", price: "$0.001", label: "Domain WHOIS",
    description: "Domain WHOIS (RDAP): registrar, creation, update and expiry dates, status codes, nameservers and DNSSEC for a domain, straight from its registry. $0.001, no API key.",
    params: { domain: { required: true, example: "uniswap.org", pattern: DOMAIN, message: "domain must look like example.com" } },
    output_example: { domain: "uniswap.org", registrar: "Cloudflare, Inc.", created: "2018-11-26", expires: "2031-11-26", age_days: 2927, nameservers: ["…"], status: ["client transfer prohibited"] },
    run: async (q) => {
      const d = cleanDomain(q.domain).split(".").slice(-2).join(".");
      const tld = d.split(".").pop()!;
      const baseUrl = await rdapBaseFor(tld);
      if (!baseUrl) return { domain: d, error: "no_rdap", detail: `The .${tld} registry does not publish RDAP.` };
      const r = await fetch(baseUrl.replace(/\/?$/, "/") + "domain/" + d, { headers: { accept: "application/rdap+json" }, signal: AbortSignal.timeout(10_000) });
      if (r.status === 404) return { domain: d, registered: false, detail: "This domain is not registered.", as_of: now() };
      if (!r.ok) return null;
      const j: any = await r.json();
      const ev = (k: string) => j.events?.find((e: any) => e.eventAction === k)?.eventDate ?? null;
      const created = ev("registration");
      return { domain: d, registered: true, registrar: j.entities?.find((e: any) => (e.roles ?? []).includes("registrar"))?.vcardArray?.[1]?.find((v: any) => v[0] === "fn")?.[3] ?? null,
        created, updated: ev("last changed"), expires: ev("expiration"), age_days: created ? Math.floor((Date.now() - Date.parse(created)) / 86_400_000) : null,
        status: j.status ?? [], nameservers: (j.nameservers ?? []).map((n: any) => String(n.ldhName).toLowerCase()), dnssec: j.secureDNS?.delegationSigned ?? null, as_of: now() };
    },
  },
  {
    path: "/security-headers", price: "$0.001", label: "Security headers check",
    description: "Security headers check: grade a website A to F on its HTTP security headers (HSTS, Content-Security-Policy, clickjacking protection, X-Content-Type-Options, Referrer-Policy, Permissions-Policy), with what is missing and why it matters. $0.001, no API key.",
    params: { url: { required: true, example: "https://github.com", pattern: /^https?:\/\/\S+$/, message: "url must be an absolute http(s) URL" } },
    output_example: { url: "https://github.com", grade: "A", present: ["strict-transport-security", "content-security-policy"], missing: [] },
    run: async (q) => {
      let cur = q.url, r: globalThis.Response | null = null;
      for (let i = 0; i <= 6; i++) {
        await W.assertSafeUrl(cur);
        r = await fetch(cur, { redirect: "manual", signal: AbortSignal.timeout(12_000), headers: { "user-agent": "x402-seller-security-headers/1.0" } });
        const loc = r.headers.get("location");
        if (r.status >= 300 && r.status < 400 && loc) { await r.body?.cancel(); cur = new URL(loc, cur).toString(); continue; }
        break;
      }
      if (!r) return null;
      await r.body?.cancel();
      const h = (k: string) => r!.headers.get(k);
      const csp = h("content-security-policy");
      const checks: [string, boolean, string][] = [
        ["strict-transport-security", !!h("strict-transport-security"), "forces HTTPS so traffic cannot be downgraded"],
        ["content-security-policy", !!csp, "limits where scripts can load from (XSS protection)"],
        ["clickjacking protection", !!h("x-frame-options") || /frame-ancestors/i.test(csp ?? ""), "X-Frame-Options or CSP frame-ancestors stops the page being framed"],
        ["x-content-type-options", /nosniff/i.test(h("x-content-type-options") ?? ""), "stops browsers guessing content types"],
        ["referrer-policy", !!h("referrer-policy"), "limits what URL data leaks to other sites"],
        ["permissions-policy", !!h("permissions-policy"), "restricts camera, microphone and other browser features"],
      ];
      const score = checks.filter((c) => c[1]).length;
      const grade = score >= 6 ? "A" : score === 5 ? "B" : score === 4 ? "C" : score === 3 ? "D" : "F";
      return { url: q.url, final_url: cur, status: r.status, https: cur.startsWith("https:"), grade, score: `${score}/6`,
        present: checks.filter((c) => c[1]).map((c) => c[0]), missing: checks.filter((c) => !c[1]).map((c) => ({ header: c[0], why: c[2] })), server: h("server"), as_of: now() };
    },
  },
  {
    path: "/text-stats", price: "$0.001", label: "Text statistics",
    description: "Text statistics: word, sentence and character counts, reading and speaking time, Flesch reading ease and grade level, and the most frequent words for any text up to 20,000 characters. For writing and content agents. $0.001, no API key.",
    params: { text: { required: true, example: "Agents pay per call. No accounts, no API keys, just a payment header and a response.", pattern: /^[\s\S]{1,20000}$/, message: "text must be 1-20000 characters" } },
    output_example: { words: 15, sentences: 2, reading_time_seconds: 4, flesch_reading_ease: 72.4, grade_level: 6.1, top_words: [["payment", 1]] },
    run: async (q) => {
      const text = q.text;
      const words = text.match(/[\p{L}\p{N}'’-]+/gu) ?? [];
      const sentences = Math.max(1, (text.match(/[.!?]+(\s|$)/g) ?? []).length);
      const syl = (w: string) => { const s = w.toLowerCase().replace(/[^a-z]/g, ""); if (s.length <= 3) return 1; const m = s.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, "").replace(/^y/, "").match(/[aeiouy]{1,2}/g); return Math.max(1, m?.length ?? 1); };
      const syllables = words.reduce((a, w) => a + syl(w), 0);
      const W0 = Math.max(1, words.length);
      const ease = 206.835 - 1.015 * (W0 / sentences) - 84.6 * (syllables / W0);
      const grade = 0.39 * (W0 / sentences) + 11.8 * (syllables / W0) - 15.59;
      const STOP = new Set("the a an and or but of to in on for with at by from is are was were be been it this that as not no your you we they he she i our their its into than then so if".split(" "));
      const freq = new Map<string, number>();
      for (const w of words) { const k = w.toLowerCase(); if (k.length > 2 && !STOP.has(k)) freq.set(k, (freq.get(k) ?? 0) + 1); }
      return { characters: text.length, characters_no_spaces: text.replace(/\s/g, "").length, words: words.length, sentences, paragraphs: text.split(/\n\s*\n/).filter((p) => p.trim()).length,
        avg_words_per_sentence: Number((W0 / sentences).toFixed(1)), reading_time_seconds: Math.round((words.length / 238) * 60), speaking_time_seconds: Math.round((words.length / 150) * 60),
        flesch_reading_ease: Number(ease.toFixed(1)), grade_level: Number(Math.max(0, grade).toFixed(1)),
        top_words: [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10), note: "Readability formulas are tuned for English.", as_of: now() };
    },
  },
  {
    path: "/language-detect", price: "$0.001", label: "Language detection",
    description: "Language detection: which language is this text in? ISO 639-3 code, English name and confidence, plus the runner-up guesses, for 80+ languages. Route content to the right translator or model. $0.001, no API key.",
    params: { text: { required: true, example: "Bonjour, je voudrais acheter du pain pour ce soir.", pattern: /^[\s\S]{10,5000}$/, message: "text must be 10-5000 characters" } },
    output_example: { language: "fra", name: "French", confidence: 1, alternatives: [{ code: "cat", name: "Catalan", score: 0.81 }] },
    run: async (q) => {
      const { francAll } = await import("franc-min");
      const all = francAll(q.text, { minLength: 10 }).slice(0, 4);
      if (!all.length || all[0][0] === "und") return { language: "und", name: "undetermined", confidence: 0, detail: "Too short or too mixed to tell.", as_of: now() };
      const name = (c: string) => LANG_NAMES[c] ?? c;
      return { language: all[0][0], name: name(all[0][0]), confidence: Number(all[0][1].toFixed(3)), alternatives: all.slice(1).map(([c, s]) => ({ code: c, name: name(c), score: Number(s.toFixed(3)) })), as_of: now() };
    },
  },
  {
    path: "/earthquakes", price: "$0.001", label: "Recent earthquakes",
    description: "Recent earthquakes worldwide from the US Geological Survey: magnitude, place, time, depth, coordinates and tsunami flag, for the past hour, day or week above a magnitude you choose. $0.001, no API key.",
    params: { period: { default: "day", enum: ["hour", "day", "week"] }, min_magnitude: { default: "4.5", enum: ["significant", "4.5", "2.5", "1.0", "all"] } },
    output_example: { period: "day", min_magnitude: "4.5", count: 13, quakes: [{ magnitude: 4.8, place: "179 km WSW of Gorontalo, Indonesia", time: "2026-12-01T…", depth_km: 35, tsunami: false }] },
    run: async (q) => {
      const period = q.period || "day", mag = q.min_magnitude || "4.5";
      const j: any = await cached(`usgs:${mag}:${period}`, () => getJson(`https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/${mag}_${period}.geojson`)).catch(() => null);
      if (!j?.features) return null;
      return { period, min_magnitude: mag, count: j.features.length, quakes: j.features.slice(0, 100).map((f: any) => ({ magnitude: f.properties.mag, place: f.properties.place,
        time: new Date(f.properties.time).toISOString(), depth_km: f.geometry?.coordinates?.[2] ?? null, lat: f.geometry?.coordinates?.[1] ?? null, lon: f.geometry?.coordinates?.[0] ?? null,
        tsunami: f.properties.tsunami === 1, alert: f.properties.alert ?? null, url: f.properties.url })), source: "USGS (public domain)", as_of: now() };
    },
  },
  {
    path: "/fear-greed", price: "$0.001", label: "Crypto fear and greed index",
    description: "Crypto Fear & Greed Index: today's market sentiment score 0-100 (extreme fear to extreme greed) with its label, plus the last 7 days and the change, from alternative.me. A one-number mood check for trading bots. $0.001, no API key.",
    params: {},
    output_example: { value: 12, label: "Extreme Fear", change_7d: -9, history: [{ date: "2026-12-01", value: 12, label: "Extreme Fear" }] },
    run: async () => {
      const j: any = await cached("fng:7", () => getJson("https://api.alternative.me/fng/?limit=7")).catch(() => null);
      const d = j?.data; if (!Array.isArray(d) || !d.length) return null;
      const row = (x: any) => ({ date: new Date(Number(x.timestamp) * 1000).toISOString().slice(0, 10), value: Number(x.value), label: x.value_classification });
      return { value: Number(d[0].value), label: d[0].value_classification, change_1d: d[1] ? Number(d[0].value) - Number(d[1].value) : null,
        change_7d: d[6] ? Number(d[0].value) - Number(d[6].value) : null, history: d.map(row), source: "alternative.me Crypto Fear & Greed Index", as_of: now() };
    },
  },
  {
    path: "/treasury-yields", price: "$0.001", label: "US Treasury yields",
    description: "US Treasury yield curve: today's par yields from 1 month to 30 years from the US Treasury, with the change since the previous day and the 2y-10y spread (inversion check). For finance and macro agents. $0.001, no API key.",
    params: {},
    output_example: { date: "2026-11-30", yields: { "3 Mo": 4.32, "2 Yr": 4.74, "10 Yr": 4.93, "30 Yr": 5.31 }, spread_2y_10y: 0.19, inverted: false },
    run: async () => {
      const y = new Date().getUTCFullYear();
      const csv: string | null = await cached(`ust:${y}`, async () => {
        const r = await fetch(`https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/${y}/all?type=daily_treasury_yield_curve&field_tdr_date_value=${y}&page&_format=csv`, { signal: AbortSignal.timeout(15_000) });
        if (!r.ok) throw new Error(`treasury ${r.status}`);
        return r.text();
      }).catch(() => null);
      if (!csv) return null;
      const lines = csv.trim().split(/\r?\n/);
      const head = lines[0].split(",").map((h) => h.replace(/"/g, ""));
      const parse = (l: string) => { const v = l.split(","); return Object.fromEntries(head.slice(1).map((h, i) => [h, v[i + 1] === "" || v[i + 1] == null ? null : Number(v[i + 1])])); };
      const today = parse(lines[1]), prev = lines[2] ? parse(lines[2]) : null;
      const s = today["10 Yr"] != null && today["2 Yr"] != null ? Number((today["10 Yr"]! - today["2 Yr"]!).toFixed(2)) : null;
      const [mm, dd, yy] = lines[1].split(",")[0].replace(/"/g, "").split("/");
      return { date: yy && mm && dd ? `${yy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}` : lines[1].split(",")[0], yields: today, change_bp: prev ? Object.fromEntries(Object.keys(today).map((k) => [k, today[k] != null && prev[k] != null ? Math.round((today[k]! - prev[k]!) * 100) : null])) : null,
        spread_2y_10y: s, inverted: s != null ? s < 0 : null, source: "US Department of the Treasury (public domain)", as_of: now() };
    },
  },

  // ─── Batch 3 (2026-12-01): stablecoins, Bitcoin, token lists, business data, time ───
  {
    path: "/stablecoin-pegs", price: "$0.001", label: "Stablecoin depeg check",
    description: "Stablecoin depeg check: USDC, USDT and DAI against $1 from Chainlink's on-chain feeds, with the deviation in basis points and a depeg flag. Check before holding or swapping stables. $0.001, no API key.",
    params: {},
    output_example: { pegs: [{ coin: "USDC", price: 0.9997, deviation_bps: -3, depegged: false }], any_depeg: false },
    run: async () => {
      const c = CHAINS.eth.client;
      const rows = await Promise.all(["USDC/USD", "USDT/USD", "DAI/USD"].map(async (pair) => {
        const [round, dec] = await Promise.all([c.readContract({ address: FEEDS[pair], abi: FEED, functionName: "latestRoundData" }), c.readContract({ address: FEEDS[pair], abi: FEED, functionName: "decimals" })]);
        const p = Number((round as any)[1]) / 10 ** Number(dec); const bps = Math.round((p - 1) * 10_000);
        return { coin: pair.split("/")[0], price: p, deviation_bps: bps, depegged: Math.abs(bps) >= 100, updated_at: new Date(Number((round as any)[3]) * 1000).toISOString() };
      }));
      return { pegs: rows, any_depeg: rows.some((r) => r.depegged), threshold: "depegged = more than 1% (100 bps) from $1", source: "Chainlink on Ethereum mainnet", as_of: now() };
    },
  },
  {
    path: "/bitcoin-fees", price: "$0.001", label: "Bitcoin fee rates",
    description: "Bitcoin fee rates right now in sat/vB for next block, 30 minutes, 1 hour and economy, plus what a typical transaction costs in USD, from mempool.space. For bots sending BTC. $0.001, no API key.",
    params: {},
    output_example: { fastest_sat_vb: 2, half_hour_sat_vb: 1, hour_sat_vb: 1, economy_sat_vb: 1, typical_tx_usd: { fastest: 0.17 } },
    run: async () => {
      // mempool.space first; Blockstream's Esplora as the fallback (mempool.space can refuse shared hosting IPs).
      const f: any = await getJson("https://mempool.space/api/v1/fees/recommended").catch(async () => {
        const e: any = await getJson("https://blockstream.info/api/fee-estimates");
        const r = (n: string) => Math.max(1, Math.ceil(Number(e[n] ?? 1)));
        return { fastestFee: r("1"), halfHourFee: r("3"), hourFee: r("6"), economyFee: r("144"), minimumFee: 1, _source: "blockstream.info" };
      });
      const btc = await cryptoPriceUsd("BTC");
      const usd = (satvb: number) => (btc == null ? null : Number(((satvb * 141) / 1e8 * btc).toFixed(4))); // 141 vB: a 1-in/2-out segwit spend
      return { fastest_sat_vb: f.fastestFee, half_hour_sat_vb: f.halfHourFee, hour_sat_vb: f.hourFee, economy_sat_vb: f.economyFee, minimum_sat_vb: f.minimumFee, btc_usd: btc,
        typical_tx_usd: { fastest: usd(f.fastestFee), half_hour: usd(f.halfHourFee), economy: usd(f.economyFee) }, note: "Typical transaction = 141 vB (one segwit input, two outputs).", source: f._source ?? "mempool.space", as_of: now() };
    },
  },
  {
    path: "/bitcoin-address", price: "$0.001", label: "Bitcoin address balance",
    description: "Bitcoin address balance: confirmed and unconfirmed BTC balance, USD value, transaction count and totals received and sent for any Bitcoin address (legacy, segwit or taproot), from mempool.space. $0.001, no API key.",
    params: { address: { required: true, example: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh", pattern: /^(bc1[a-z0-9]{25,90}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/, message: "address must be a Bitcoin address" } },
    output_example: { address: "bc1q…0wlh", balance_btc: 3.998, balance_usd: 242000, tx_count: 1176, unconfirmed_btc: 0 },
    run: async (q) => {
      const r = await esplora(`/address/${q.address}`);
      if (!r || !r.ok) return null;
      const [j, btc]: any = await Promise.all([r.json(), cryptoPriceUsd("BTC")]);
      const bal = (j.chain_stats.funded_txo_sum - j.chain_stats.spent_txo_sum) / 1e8;
      return { address: q.address, balance_btc: bal, balance_usd: btc == null ? null : Number((bal * btc).toFixed(2)), unconfirmed_btc: (j.mempool_stats.funded_txo_sum - j.mempool_stats.spent_txo_sum) / 1e8,
        tx_count: j.chain_stats.tx_count, total_received_btc: j.chain_stats.funded_txo_sum / 1e8, total_sent_btc: j.chain_stats.spent_txo_sum / 1e8, source: r.source, as_of: now() };
    },
  },
  {
    path: "/bitcoin-tx", price: "$0.001", label: "Bitcoin transaction status",
    description: "Bitcoin transaction status: confirmed or in the mempool, confirmations, block, fee and fee rate, size, and inputs and outputs totals, for any txid, from mempool.space. $0.001, no API key.",
    params: { txid: { required: true, example: "f4184fc596403b9d638783cf57adfe4c75c605f6356fbc91338530e9831e9e16", pattern: /^[a-fA-F0-9]{64}$/, message: "txid must be a 64-character hex Bitcoin transaction id" } },
    output_example: { txid: "f418…9e16", confirmed: true, confirmations: 900000, block: 170, fee_sats: 0, outputs_btc: 50 },
    run: async (q) => {
      const r = await esplora(`/tx/${q.txid}`);
      if (!r) return null;
      if (r.status === 404 || r.status === 400) return { txid: q.txid, found: false, detail: "Not in the mempool or the chain. It may not have been broadcast, or was dropped." };
      if (!r.ok) return null;
      const [j, tip]: any = await Promise.all([r.json(), esplora("/blocks/tip/height").then((x) => (x?.ok ? x.text() : null)).then((t) => (t ? Number(t) : null)).catch(() => null)]);
      const outs = j.vout.reduce((s: number, o: any) => s + o.value, 0) / 1e8;
      return { txid: q.txid, found: true, confirmed: j.status.confirmed, block: j.status.block_height ?? null, block_time: j.status.block_time ? new Date(j.status.block_time * 1000).toISOString() : null,
        confirmations: j.status.confirmed && tip ? tip - j.status.block_height + 1 : 0, fee_sats: j.fee, fee_rate_sat_vb: j.weight ? Number((j.fee / (j.weight / 4)).toFixed(2)) : null,
        vsize: j.weight ? Math.ceil(j.weight / 4) : null, inputs: j.vin.length, outputs: j.vout.length, outputs_btc: outs, source: r.source, as_of: now() };
    },
  },
  {
    path: "/token-list-check", price: "$0.001", label: "Token list check",
    description: "Token list check: is this token on Uniswap's default token list (the curated list wallets and swap UIs trust)? Returns the listed name, symbol, decimals and logo, or says it is unlisted. A quick legitimacy signal before buying. Ethereum, Base, Arbitrum, Optimism, Polygon. $0.001, no API key.",
    params: { address: { required: true, example: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", pattern: ADDR, message: "address must be a 0x… token address" }, chain: chainParam },
    output_example: { listed: true, list: "Uniswap Labs Default", name: "USD Coin", symbol: "USDC", decimals: 6 },
    run: async (q) => {
      const j: any = await cached("uniswap:tokenlist", () => getJson("https://tokens.uniswap.org")).catch(() => null);
      if (!j?.tokens) return null;
      const id = ch(q).id, a = q.address.toLowerCase();
      const hit = j.tokens.find((x: any) => x.chainId === id && String(x.address).toLowerCase() === a);
      const elsewhere = hit ? [] : j.tokens.filter((x: any) => String(x.address).toLowerCase() === a).map((x: any) => x.chainId);
      return { chain: (q.chain || "base").toLowerCase(), address: q.address, listed: !!hit, list: j.name, list_version: `${j.version?.major}.${j.version?.minor}.${j.version?.patch}`,
        name: hit?.name ?? null, symbol: hit?.symbol ?? null, decimals: hit?.decimals ?? null, logo: hit?.logoURI ?? null,
        note: hit ? "Listed tokens are curated, but being listed does not make a token safe to buy." : elsewhere.length ? `Not listed on this chain; the same address is listed on chain id(s) ${elsewhere.join(", ")}.` : "Not on Uniswap's default list. Most new and small tokens are not; check it with /verdict before buying.", as_of: now() };
    },
  },
  {
    path: "/timezone-convert", price: "$0.001", label: "Time zone converter",
    description: "Time zone converter: convert a date and time from one IANA time zone to another (or to several), with UTC offsets and daylight-saving awareness. For scheduling agents. $0.001, no API key.",
    params: { time: { required: true, example: "2026-12-01T09:00", pattern: /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?$/, message: "time must be like 2026-12-01T09:00" },
      from: { required: true, example: "America/New_York", pattern: /^[A-Za-z_]+(\/[A-Za-z_+-]+){0,2}$|^UTC$/, message: "from must be an IANA zone like America/New_York" },
      to: { required: true, example: "Europe/London,Asia/Tokyo", pattern: /^([A-Za-z_]+(\/[A-Za-z_+-]+){0,2}|UTC)(,([A-Za-z_]+(\/[A-Za-z_+-]+){0,2}|UTC)){0,9}$/, message: "to must be IANA zones, comma-separated" } },
    output_example: { input: "2026-12-01T09:00 America/New_York", utc: "2026-12-01T14:00:00.000Z", results: [{ zone: "Europe/London", local: "2026-12-01 14:00", offset: "GMT" }] },
    run: async (q) => {
      const valid = (z: string) => { try { new Intl.DateTimeFormat("en-US", { timeZone: z }); return true; } catch { return false; } };
      const zones = q.to.split(","); if (!valid(q.from) || zones.some((z) => !valid(z))) return { error: "unknown_zone", detail: "Use IANA zone names like America/New_York or Europe/London." };
      const [d, tm] = q.time.split("T"); const [Y, M, D] = d.split("-").map(Number); const [h, m, s] = tm.split(":").map(Number);
      const parts = (ms: number, z: string) => Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: z, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
      // Solve for the UTC instant whose wall time in `from` equals the input (two passes handle DST edges).
      let utc = Date.UTC(Y, M - 1, D, h, m, s || 0);
      for (let i = 0; i < 2; i++) { const p: any = parts(utc, q.from); const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second); utc += Date.UTC(Y, M - 1, D, h, m, s || 0) - wall; }
      const off = (z: string) => new Intl.DateTimeFormat("en-US", { timeZone: z, timeZoneName: "shortOffset" }).formatToParts(new Date(utc)).find((p) => p.type === "timeZoneName")?.value ?? null;
      return { input: `${q.time} ${q.from}`, from_offset: off(q.from), utc: new Date(utc).toISOString(),
        results: zones.map((z) => { const p: any = parts(utc, z); return { zone: z, local: `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`, offset: off(z) }; }), as_of: now() };
    },
  },
  {
    path: "/unshorten-url", price: "$0.001", label: "URL unshortener",
    description: "URL unshortener: follow a short or tracking link (bit.ly, t.co, lnkd.in…) to where it really goes, every hop shown, without loading the final page, plus the final domain. Check a link before clicking or sending it. $0.001, no API key.",
    params: { url: { required: true, example: "http://github.com/coinbase/x402", pattern: /^https?:\/\/\S+$/, message: "url must be an absolute http(s) URL" } },
    output_example: { url: "https://bit.ly/…", final_url: "https://www.x402.org/", final_domain: "www.x402.org", hops: 2 },
    run: async (q) => {
      let cur = q.url; const chain: string[] = [];
      for (let i = 0; i < 10; i++) {
        await W.assertSafeUrl(cur);
        const r = await fetch(cur, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(10_000), headers: { "user-agent": "x402-seller-unshorten/1.0" } }).catch(() => null)
          ?? await fetch(cur, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(10_000) });
        const loc = r.headers.get("location"); await r.body?.cancel().catch(() => {});
        if (r.status >= 300 && r.status < 400 && loc) { cur = new URL(loc, cur).toString(); chain.push(cur); continue; }
        return { url: q.url, final_url: cur, final_domain: new URL(cur).hostname, final_status: r.status, hops: chain.length, chain, as_of: now() };
      }
      return { url: q.url, final_url: cur, error: "too_many_redirects", chain, as_of: now() };
    },
  },
  {
    path: "/phone-validate", price: "$0.001", label: "Phone number validation",
    description: "Phone number validation: is this number valid, which country, mobile or landline, and its E.164 and international formats, for numbers worldwide (Google's libphonenumber data). For lead, CRM and signup agents. $0.001, no API key.",
    params: { phone: { required: true, example: "+14155552671", pattern: /^[+\d][\d\s().-]{5,24}$/, message: "phone must be a phone number, ideally with +country code" }, country: { example: "US", pattern: /^[A-Za-z]{2}$/, description: "default country for numbers without +code" } },
    output_example: { valid: true, country: "US", type: "FIXED_LINE_OR_MOBILE", e164: "+14155552671", international: "+1 415 555 2671" },
    run: async (q) => {
      const { parsePhoneNumberFromString } = await import("libphonenumber-js/max");
      const p = parsePhoneNumberFromString(q.phone, (q.country?.toUpperCase() as any) || undefined);
      if (!p) return { phone: q.phone, valid: false, detail: "Could not parse a phone number. Include the + country code.", as_of: now() };
      return { phone: q.phone, valid: p.isValid(), possible: p.isPossible(), country: p.country ?? null, country_code: `+${p.countryCallingCode}`, type: p.getType() ?? null,
        e164: p.number, international: p.formatInternational(), national: p.formatNational(), as_of: now() };
    },
  },
  {
    path: "/iban-validate", price: "$0.001", label: "IBAN validation",
    description: "IBAN validation: checks an International Bank Account Number's country format, length and mod-97 checksum, and returns the country, check digits and bank code. Catches typos before a payment. Nothing is looked up or stored. $0.001, no API key.",
    params: { iban: { required: true, example: "DE89370400440532013000", pattern: /^[A-Za-z]{2}\d{2}[A-Za-z0-9 ]{10,40}$/, message: "iban must look like DE89 3704 0044 0532 0130 00" } },
    output_example: { valid: true, country: "DE", check_digits: "89", bank_code: "37040044", formatted: "DE89 3704 0044 0532 0130 00" },
    run: async (q) => {
      const iban = q.iban.replace(/\s/g, "").toUpperCase(); const cc = iban.slice(0, 2);
      const len = IBAN_LENGTHS[cc];
      const rearranged = iban.slice(4) + iban.slice(0, 4);
      const num = rearranged.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
      let mod = 0; for (const d of num) mod = (mod * 10 + Number(d)) % 97;
      const lengthOk = len ? iban.length === len : null;
      return { iban: q.iban, valid: mod === 1 && lengthOk !== false, checksum_ok: mod === 1, country: cc, length_ok: lengthOk, expected_length: len ?? null, check_digits: iban.slice(2, 4),
        bank_code: BANK_CODE_SPAN[cc] ? iban.slice(4, 4 + BANK_CODE_SPAN[cc]) : null, formatted: iban.replace(/(.{4})/g, "$1 ").trim(),
        note: "A valid checksum means the number is well-formed, not that the account exists.", as_of: now() };
    },
  },
  {
    path: "/vat-check", price: "$0.002", label: "EU VAT number check",
    description: "EU VAT number check: is this VAT number valid and registered, and to which company name and address, from the European Commission's official VIES service. For B2B invoicing and KYB agents. $0.002, no API key.",
    params: { vat: { required: true, example: "IE6388047V", pattern: /^[A-Za-z]{2}[A-Za-z0-9+*.]{2,13}$/, message: "vat must start with a 2-letter EU country code, e.g. IE6388047V" } },
    output_example: { vat: "IE6388047V", valid: true, country: "IE", name: "GOOGLE IRELAND LIMITED", address: "…" },
    run: async (q) => {
      const v = q.vat.replace(/[\s.-]/g, "").toUpperCase(); const cc = v.slice(0, 2) === "GR" ? "EL" : v.slice(0, 2);
      const r = await fetch(`https://ec.europa.eu/taxation_customs/vies/rest-api/ms/${cc}/vat/${encodeURIComponent(v.slice(2))}`, { signal: AbortSignal.timeout(15_000) });
      if (!r.ok) return null;
      const j: any = await r.json();
      if (j.userError && !["VALID", "INVALID"].includes(j.userError)) return { vat: v, valid: null, detail: `VIES could not answer for ${cc} right now (${j.userError}). Member-state services go down; try again later.`, as_of: now() };
      return { vat: v, valid: !!j.isValid, country: cc, name: j.name && j.name !== "---" ? j.name : null, address: j.address && j.address !== "---" ? String(j.address).replace(/\n/g, ", ") : null,
        checked_at: j.requestDate ?? null, source: "European Commission VIES", as_of: now() };
    },
  },
  {
    path: "/zip-lookup", price: "$0.001", label: "Postal code lookup",
    description: "Postal code lookup: the place name, state or region and coordinates for a ZIP or postal code in 60+ countries (US, UK, Germany, France, Canada…). Address checks and geocoding for agents. $0.001, no API key.",
    params: { code: { required: true, example: "90210", pattern: /^[A-Za-z0-9 -]{2,10}$/, message: "code must be a postal code" }, country: { default: "US", example: "US", pattern: /^[A-Za-z]{2}$/, message: "country must be a 2-letter code" } },
    output_example: { code: "90210", country: "US", places: [{ name: "Beverly Hills", state: "California", state_code: "CA", lat: 34.0901, lon: -118.4065 }] },
    run: async (q) => {
      const r = await fetch(`https://api.zippopotam.us/${(q.country || "US").toLowerCase()}/${encodeURIComponent(q.code.trim())}`, { signal: AbortSignal.timeout(10_000) });
      if (!r.ok) return null;
      const j: any = await r.json();
      return { code: j["post code"], country: j["country abbreviation"], country_name: j.country,
        places: (j.places ?? []).map((p: any) => ({ name: p["place name"], state: p.state, state_code: p["state abbreviation"], lat: Number(p.latitude), lon: Number(p.longitude) })), source: "Zippopotam.us", as_of: now() };
    },
  },
  {
    path: "/sun-times", price: "$0.001", label: "Sunrise, sunset and moon phase",
    description: "Sunrise, sunset, solar noon and day length for any coordinates and date, plus the moon phase and illumination, computed with NOAA's solar equations. For scheduling, photography and outdoor agents. $0.001, no API key.",
    params: { lat: { required: true, example: "40.71", pattern: /^-?\d{1,2}(\.\d+)?$/, message: "lat must be -90 to 90" }, lon: { required: true, example: "-74.00", pattern: /^-?\d{1,3}(\.\d+)?$/, message: "lon must be -180 to 180" }, date: { example: "2026-12-01", pattern: /^\d{4}-\d\d-\d\d$/ } },
    output_example: { date: "2026-12-01", sunrise_utc: "2026-12-01T12:02:00Z", sunset_utc: "2026-12-01T21:29:00Z", day_length: "9h 27m", moon: { phase: "Waning Gibbous", illumination_pct: 82 } },
    run: async (q) => {
      const lat = Number(q.lat), lon = Number(q.lon); if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
      const day = q.date ? new Date(q.date + "T12:00:00Z") : new Date();
      const s = solar(day, lat, lon), m = moonPhase(day);
      const iso = (min: number | null) => (min == null ? null : new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) + min * 60_000).toISOString());
      const len = s.sunrise != null && s.sunset != null ? s.sunset - s.sunrise : null;
      return { date: day.toISOString().slice(0, 10), lat, lon, sunrise_utc: iso(s.sunrise), sunset_utc: iso(s.sunset), solar_noon_utc: iso(s.noon),
        day_length: len == null ? (s.polar ?? null) : `${Math.floor(len / 60)}h ${Math.round(len % 60)}m`, moon: m, method: "NOAA solar equations; times are UTC, about ±1 minute", as_of: now() };
    },
  },

  // ─── Batch 4 (2026-12-01): the raw-chain toolset agents buy most, priced under the market ───
  // Bazaar quality data (30-day distinct payers) showed a family of plain JSON-RPC wrappers with
  // 100-440 paying wallets each at $0.001-$0.008. These are the same reads, on 5 chains, cheaper.
  {
    path: "/erc20-balance", price: "$0.002", label: "ERC-20 token balance",
    description: "ERC-20 token balance: how much of any token (USDC, USDT, DAI or any address) a wallet holds, with symbol and decimals, on Base, Ethereum, Arbitrum, Optimism or Polygon. $0.002, no API key.",
    params: { address: { required: true, example: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", pattern: ADDR, message: "address must be a 0x… wallet" }, token: { required: true, example: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", pattern: /^(USDC|USDT|DAI|WETH|0x[a-fA-F0-9]{40})$/i, message: "token must be USDC, USDT, DAI, WETH or a 0x… token" }, chain: chainParam },
    output_example: { address: "0xd8dA…6045", token: "USDC", balance: 81.8161, raw: "81816100", decimals: 6 },
    run: async (q) => {
      const chain = (q.chain || "base").toLowerCase(), c = CHAINS[chain].client;
      const t = (ADDR.test(q.token) ? q.token : STABLES[chain]?.[q.token.toUpperCase()]) as Address;
      if (!t) return null;
      const [raw, dec, sym] = await Promise.all([c.readContract({ address: t, abi: ERC20B, functionName: "balanceOf", args: [q.address as Address] }), c.readContract({ address: t, abi: ERC20, functionName: "decimals" }).catch(() => 18), c.readContract({ address: t, abi: ERC20, functionName: "symbol" }).catch(() => null)]);
      return { chain, address: q.address, token: sym, token_address: t, balance: Number(raw) / 10 ** Number(dec), raw: (raw as bigint).toString(), decimals: Number(dec), as_of: now() };
    },
  },
  {
    path: "/block-number", price: "$0.0005", label: "Block number",
    description: "Latest block number (chain tip) on Base, Ethereum, Arbitrum, Optimism or Polygon. The cheapest liveness check there is. $0.0005, no API key.",
    params: { chain: chainParam },
    output_example: { chain: "base", block_number: 39123456 },
    run: async (q) => ({ chain: (q.chain || "base").toLowerCase(), block_number: Number(await ch(q).client.getBlockNumber()), as_of: now() }),
  },
  {
    path: "/erc20-transfers", price: "$0.003", label: "ERC-20 transfer history",
    description: "ERC-20 transfer history: recent Transfer events for a token, optionally only to or from one wallet, over the last N blocks (up to 5,000), decoded with amounts. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.003, no API key.",
    params: { token: { required: true, example: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", pattern: /^(USDC|USDT|DAI|WETH|0x[a-fA-F0-9]{40})$/i, message: "token must be USDC, USDT, DAI, WETH or a 0x… token" }, address: { pattern: ADDR, message: "address must be a 0x… wallet", description: "only transfers to or from this wallet" }, blocks: { default: "1000", example: "1000", pattern: /^\d{1,4}$/, message: "blocks must be 1-5000" }, chain: chainParam },
    output_example: { token: "USDC", count: 3, transfers: [{ from: "0x…", to: "0x…", amount: 12.5, block: 39123400, tx: "0x…" }] },
    run: async (q) => {
      const chain = (q.chain || "base").toLowerCase(), c = CHAINS[chain].client;
      const t = (ADDR.test(q.token) ? q.token : STABLES[chain]?.[q.token.toUpperCase()]) as Address; if (!t) return null;
      const n = BigInt(Math.min(5000, Math.max(1, Number(q.blocks || 1000)))); const head = await c.getBlockNumber();
      const ev = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
      const dec = Number(await c.readContract({ address: t, abi: ERC20, functionName: "decimals" }).catch(() => 18));
      const range = { address: t, event: ev, fromBlock: head - n + 1n, toBlock: head };
      const logs: any[] = q.address
        ? [...(await c.getLogs({ ...range, args: { from: q.address as Address } })), ...(await c.getLogs({ ...range, args: { to: q.address as Address } }))].sort((a, b) => Number(a.blockNumber - b.blockNumber))
        : await c.getLogs(range);
      return { chain, token_address: t, wallet: q.address ?? null, from_block: Number(head - n + 1n), to_block: Number(head), count: logs.length, truncated: logs.length > 200,
        transfers: logs.slice(-200).reverse().map((l) => ({ from: l.args.from, to: l.args.to, amount: Number(l.args.value) / 10 ** dec, block: Number(l.blockNumber), tx: l.transactionHash })), as_of: now() };
    },
  },
  {
    path: "/contract-info", price: "$0.003", label: "Contract introspection",
    description: "Contract introspection: is this address a contract, an EIP-7702 wallet or a plain wallet; bytecode size; token metadata (name, symbol, decimals, supply); ERC-721/1155/165 support; and EIP-1967 proxy implementation, in one call. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.003, no API key.",
    params: { address: { required: true, example: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", pattern: ADDR, message: "address must be a 0x… address" }, chain: chainParam },
    output_example: { kind: "contract", bytecode_bytes: 1855, token: { name: "USD Coin", symbol: "USDC", decimals: 6 }, interfaces: { erc165: false }, proxy: { implementation: "0x2Ce6…" } },
    run: async (q) => {
      const c = ch(q).client, a = q.address as Address;
      const code: string = (await c.getCode({ address: a })) ?? "0x";
      const kind = code === "0x" ? "wallet" : code.toLowerCase().startsWith("0xef0100") && code.length === 48 ? "eip7702_wallet" : "contract";
      if (kind !== "contract") return { chain: (q.chain || "base").toLowerCase(), address: a, kind, bytecode_bytes: (code.length - 2) / 2, ...(kind === "eip7702_wallet" ? { delegate: "0x" + code.slice(8) } : {}), as_of: now() };
      const r = (fn: string, abi: any, args: any[] = []) => c.readContract({ address: a, abi, functionName: fn, args }).catch(() => null);
      const [name, symbol, decimals, supply, i165, i721, i1155, impl, admin, beacon] = await Promise.all([
        r("name", ERC20N), r("symbol", ERC20), r("decimals", ERC20), r("totalSupply", ERC20S),
        r("supportsInterface", ERC165, ["0x01ffc9a7"]), r("supportsInterface", ERC165, ["0x80ac58cd"]), r("supportsInterface", ERC165, ["0xd9b67a26"]),
        c.getStorageAt({ address: a, slot: SLOT_IMPL }).catch(() => null), c.getStorageAt({ address: a, slot: SLOT_ADMIN }).catch(() => null), c.getStorageAt({ address: a, slot: SLOT_BEACON }).catch(() => null),
      ]);
      const slotAddr = (v: any) => (v && BigInt(v) !== 0n ? "0x" + String(v).slice(-40) : null);
      const minimal = /^0x363d3d373d3d3d363d73([a-f0-9]{40})5af43d82803e903d91602b57fd5bf3$/i.exec(code);
      return { chain: (q.chain || "base").toLowerCase(), address: a, kind, bytecode_bytes: (code.length - 2) / 2,
        token: symbol || name ? { name, symbol, decimals: decimals == null ? null : Number(decimals), total_supply_raw: supply == null ? null : (supply as bigint).toString() } : null,
        interfaces: { erc165: i165 === true, erc721: i721 === true, erc1155: i1155 === true },
        proxy: { eip1967_implementation: slotAddr(impl), eip1967_admin: slotAddr(admin), eip1967_beacon: slotAddr(beacon), eip1167_target: minimal ? "0x" + minimal[1] : null }, as_of: now() };
    },
  },
  {
    path: "/total-supply", price: "$0.002", label: "Token total supply",
    description: "Token total supply of any ERC-20 or ERC-721 contract, raw and in whole tokens, with symbol and decimals. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.002, no API key.",
    params: { token: { required: true, example: "0x940181a94A35A4569E4529A3CDfB74e38FD98631", pattern: ADDR, message: "token must be a 0x… contract" }, chain: chainParam },
    output_example: { token: "AERO", total_supply: 2008752775.33, raw: "2008752775327773745982212451", decimals: 18 },
    run: async (q) => {
      const c = ch(q).client, a = q.token as Address;
      const [s, d, sym] = await Promise.all([c.readContract({ address: a, abi: ERC20S, functionName: "totalSupply" }), c.readContract({ address: a, abi: ERC20, functionName: "decimals" }).catch(() => 0), c.readContract({ address: a, abi: ERC20, functionName: "symbol" }).catch(() => null)]);
      return { chain: (q.chain || "base").toLowerCase(), token_address: a, token: sym, total_supply: Number(s) / 10 ** Number(d), raw: (s as bigint).toString(), decimals: Number(d), as_of: now() };
    },
  },
  {
    path: "/tx-details", price: "$0.003", label: "Transaction details",
    description: "Transaction details by hash: from, to, value, nonce, gas limit and price, input data, block and position, on Base, Ethereum, Arbitrum, Optimism or Polygon. $0.003, no API key.",
    params: { hash: { required: true, example: "0x0c07851e2196dcef7a31578f88ffc80aaa8e2b93c8341adab2593e418c82f196", pattern: /^0x[a-fA-F0-9]{64}$/, message: "hash must be a 0x… 32-byte transaction hash" }, chain: chainParam },
    output_example: { hash: "0x0c07…", from: "0x625d…", to: "0x8335…", value_native: 0, nonce: 12, block: 39123456, input_selector: "0xe3ee160e" },
    run: async (q) => {
      const tx = await ch(q).client.getTransaction({ hash: q.hash as Hex }).catch(() => null);
      if (!tx) return { hash: q.hash, found: false, detail: "No such transaction on this chain.", as_of: now() };
      return { chain: (q.chain || "base").toLowerCase(), hash: q.hash, found: true, from: tx.from, to: tx.to, value_native: Number(tx.value) / 1e18, nonce: tx.nonce, type: tx.type,
        gas_limit: Number(tx.gas), gas_price_gwei: tx.gasPrice == null ? null : Number(tx.gasPrice) / 1e9, max_fee_gwei: tx.maxFeePerGas == null ? null : Number(tx.maxFeePerGas) / 1e9,
        block: tx.blockNumber == null ? null : Number(tx.blockNumber), index: tx.transactionIndex, input_selector: tx.input.length >= 10 ? tx.input.slice(0, 10) : null, input: tx.input.slice(0, 2000), as_of: now() };
    },
  },
  {
    path: "/tx-receipt", price: "$0.003", label: "Transaction receipt",
    description: "Transaction receipt: success or failure, gas used, effective gas price, fee, contract created and every event log (address, topics, data) for a transaction hash. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.003, no API key.",
    params: { hash: { required: true, example: "0x0c07851e2196dcef7a31578f88ffc80aaa8e2b93c8341adab2593e418c82f196", pattern: /^0x[a-fA-F0-9]{64}$/, message: "hash must be a 0x… 32-byte transaction hash" }, chain: chainParam },
    output_example: { status: "success", gas_used: 86262, fee_native: 0.00000086, logs: [{ address: "0x8335…", topics: ["0xddf2…"], data: "0x…" }] },
    run: async (q) => {
      const rc = await ch(q).client.getTransactionReceipt({ hash: q.hash as Hex }).catch(() => null);
      if (!rc) return { hash: q.hash, found: false, detail: "No receipt: the transaction is unknown or still pending.", as_of: now() };
      return { chain: (q.chain || "base").toLowerCase(), hash: q.hash, found: true, status: rc.status, block: Number(rc.blockNumber), from: rc.from, to: rc.to, contract_created: rc.contractAddress ?? null,
        gas_used: Number(rc.gasUsed), effective_gas_price_gwei: Number(rc.effectiveGasPrice) / 1e9, fee_native: (Number(rc.gasUsed) * Number(rc.effectiveGasPrice)) / 1e18,
        log_count: rc.logs.length, logs: rc.logs.slice(0, 100).map((l: any) => ({ address: l.address, topics: l.topics, data: l.data.slice(0, 1000), index: l.logIndex })), as_of: now() };
    },
  },
  {
    path: "/erc721-tokens", price: "$0.004", label: "NFTs owned in a collection",
    description: "NFTs a wallet owns in a collection: every ERC-721 token ID the wallet holds (via tokenOfOwnerByIndex, up to 200), plus its balance. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.004, no API key.",
    params: { owner: { required: true, example: "0x29469395eAf6f95920E59F858042f0e28D98a20B", pattern: ADDR, message: "owner must be a 0x… wallet" }, contract: { required: true, example: "0x524cAB2ec69124574082676e6F654a18df49A048", pattern: ADDR, message: "contract must be a 0x… ERC-721 collection" }, chain: { ...chainParam, example: "eth" } },
    output_example: { owner: "0x2946…", collection: "LilPudgys", balance: 3, token_ids: ["101", "2077", "4410"] },
    run: async (q) => {
      const c = ch(q).client, a = q.contract as Address, o = q.owner as Address;
      const [bal, name] = await Promise.all([c.readContract({ address: a, abi: NFT721, functionName: "balanceOf", args: [o] }), c.readContract({ address: a, abi: NFT, functionName: "name" }).catch(() => null)]);
      const n = Math.min(200, Number(bal));
      const ids = await Promise.all(Array.from({ length: n }, (_, i) => c.readContract({ address: a, abi: NFT721, functionName: "tokenOfOwnerByIndex", args: [o, BigInt(i)] }).then((x: bigint) => x.toString()).catch(() => null)));
      const enumerable = n === 0 || ids.some((x) => x != null);
      return { chain: (q.chain || "base").toLowerCase(), owner: o, contract: a, collection: name, balance: Number(bal), token_ids: ids.filter(Boolean),
        enumerable, note: enumerable ? null : "This collection does not support tokenOfOwnerByIndex, so only the balance is known.", truncated: Number(bal) > 200, as_of: now() };
    },
  },
  {
    path: "/chain-id", price: "$0.0005", label: "Chain ID",
    description: "Chain ID (EIP-155) of Base, Ethereum, Arbitrum, Optimism or Polygon, confirmed live from the network: check which chain you are on before signing. $0.0005, no API key.",
    params: { chain: chainParam },
    output_example: { chain: "base", chain_id: 8453, hex: "0x2105" },
    run: async (q) => { const id = await ch(q).client.getChainId(); return { chain: (q.chain || "base").toLowerCase(), chain_id: id, hex: "0x" + id.toString(16), as_of: now() }; },
  },
  {
    path: "/contract-code", price: "$0.001", label: "Contract bytecode",
    description: "Contract bytecode check: is there code at this address, its size and keccak hash, and the bytecode itself (up to 24 KB). Base, Ethereum, Arbitrum, Optimism, Polygon. $0.001, no API key.",
    params: { address: { required: true, example: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", pattern: ADDR, message: "address must be a 0x… address" }, chain: chainParam },
    output_example: { is_contract: true, bytes: 1855, code_hash: "0x…", bytecode: "0x60806040…" },
    run: async (q) => {
      const code: string = (await ch(q).client.getCode({ address: q.address as Address })) ?? "0x";
      const { keccak256 } = await import("viem");
      return { chain: (q.chain || "base").toLowerCase(), address: q.address, is_contract: code !== "0x" && !(code.toLowerCase().startsWith("0xef0100") && code.length === 48), bytes: (code.length - 2) / 2,
        code_hash: code === "0x" ? null : keccak256(code as Hex), bytecode: code.slice(0, 2 + 49_152), as_of: now() };
    },
  },
  {
    path: "/estimate-gas", price: "$0.002", label: "Gas estimate",
    description: "Gas estimate for a transaction before signing: gas units, and the cost in native coin and USD at the current gas price. Give from, to, calldata and value. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.002, no API key.",
    params: { from: { required: true, example: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", pattern: ADDR, message: "from must be a 0x… address" }, to: { required: true, example: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", pattern: ADDR, message: "to must be a 0x… address" },
      data: { example: "0xa9059cbb000000000000000000000000000000000000000000000000000000000000dead00000000000000000000000000000000000000000000000000000000000f4240", pattern: HEX, message: "data must be 0x-prefixed hex" }, value: { example: "0", pattern: /^\d+(\.\d+)?$/ }, chain: chainParam },
    output_example: { gas: 45223, gas_price_gwei: 0.006, cost_native: 0.00000027, cost_usd: 0.0005 },
    run: async (q) => {
      const chain = (q.chain || "base").toLowerCase(), c = CHAINS[chain].client;
      const tx: any = { account: q.from as Address, to: q.to as Address, data: (q.data || "0x") as Hex, value: BigInt(Math.round(Number(q.value || "0") * 1e9)) * 10n ** 9n };
      try {
        const [gas, gp, px] = await Promise.all([c.estimateGas(tx), c.getGasPrice(), cryptoPriceUsd(chain === "polygon" ? "POL" : "ETH")]);
        const cost = (Number(gas) * Number(gp)) / 1e18;
        return { chain, gas: Number(gas), gas_price_gwei: Number(gp) / 1e9, cost_native: cost, cost_usd: px == null ? null : Number((cost * px).toFixed(6)), note: "L2 costs exclude the L1 data fee.", as_of: now() };
      } catch (e: any) { return { chain, gas: null, would_revert: true, reason: revertReason(e) ?? String(e?.shortMessage ?? "estimate failed").slice(0, 200), as_of: now() }; }
    },
  },
  {
    path: "/erc1155-balance", price: "$0.002", label: "ERC-1155 balance",
    description: "ERC-1155 balance: how many copies of a token ID a wallet holds in a multi-token contract. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.002, no API key.",
    params: { owner: { required: true, example: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", pattern: ADDR, message: "owner must be a 0x… wallet" }, contract: { required: true, example: "0x76BE3b62873462d2142405439777e971754E8E77", pattern: ADDR, message: "contract must be a 0x… ERC-1155 contract" }, tokenId: { required: true, example: "10419", pattern: /^\d{1,78}$/, message: "tokenId must be a whole number" }, chain: { ...chainParam, example: "eth" } },
    output_example: { owner: "0xd8dA…", contract: "0x76BE…", token_id: "10419", balance: "0" },
    run: async (q) => {
      const b = await ch(q).client.readContract({ address: q.contract as Address, abi: NFT1155, functionName: "balanceOf", args: [q.owner as Address, BigInt(q.tokenId)] });
      return { chain: (q.chain || "base").toLowerCase(), owner: q.owner, contract: q.contract, token_id: q.tokenId, balance: (b as bigint).toString(), as_of: now() };
    },
  },
  {
    path: "/storage-slot", price: "$0.002", label: "Read a storage slot",
    description: "Read a raw storage slot from any contract (eth_getStorageAt): the 32-byte value as hex, as a number and as an address. For proxies, admin keys and packed state. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.002, no API key.",
    params: { address: { required: true, example: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", pattern: ADDR, message: "address must be a 0x… contract" }, slot: { required: true, example: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc", pattern: /^(0x[a-fA-F0-9]{1,64}|\d{1,78})$/, message: "slot must be hex or a decimal number" }, chain: chainParam },
    output_example: { slot: "0x3608…2bbc", value: "0x0000…7d19fd779", as_number: "251…", as_address: "0x2Ce6311ddAE708829bc0784C967b7d77D19FD779" },
    run: async (q) => {
      const slot = (q.slot.startsWith("0x") ? "0x" + q.slot.slice(2).padStart(64, "0") : "0x" + BigInt(q.slot).toString(16).padStart(64, "0")) as Hex;
      const v: string = (await ch(q).client.getStorageAt({ address: q.address as Address, slot })) ?? "0x" + "0".repeat(64);
      return { chain: (q.chain || "base").toLowerCase(), address: q.address, slot, value: v, as_number: BigInt(v).toString(), as_address: "0x" + v.slice(-40), as_of: now() };
    },
  },
  {
    path: "/proxy-detect", price: "$0.002", label: "Proxy detection",
    description: "Proxy detection: is this contract upgradeable? Reads the EIP-1967 implementation, admin and beacon slots, the legacy OpenZeppelin slot and EIP-1167 minimal-proxy bytecode, and names the pattern. An upgradeable token can change its rules later. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.002, no API key.",
    params: { address: { required: true, example: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", pattern: ADDR, message: "address must be a 0x… contract" }, chain: chainParam },
    output_example: { is_proxy: true, pattern: "EIP-1967 transparent/UUPS", implementation: "0x2Ce6311ddAE708829bc0784C967b7d77D19FD779", admin: "0x…" },
    run: async (q) => {
      const c = ch(q).client, a = q.address as Address;
      const [code, impl, admin, beacon, oz] = await Promise.all([c.getCode({ address: a }), c.getStorageAt({ address: a, slot: SLOT_IMPL }), c.getStorageAt({ address: a, slot: SLOT_ADMIN }), c.getStorageAt({ address: a, slot: SLOT_BEACON }), c.getStorageAt({ address: a, slot: SLOT_OZ_LEGACY })]);
      const s = (v: any) => (v && BigInt(v) !== 0n ? "0x" + String(v).slice(-40) : null);
      const minimal = /^0x363d3d373d3d3d363d73([a-f0-9]{40})5af43d82803e903d91602b57fd5bf3$/i.exec(String(code ?? ""));
      const implementation = s(impl) ?? s(oz) ?? (minimal ? "0x" + minimal[1] : null);
      const pattern = s(impl) ? (s(admin) ? "EIP-1967 transparent proxy" : "EIP-1967 (UUPS or transparent)") : s(beacon) ? "EIP-1967 beacon proxy" : s(oz) ? "OpenZeppelin legacy proxy" : minimal ? "EIP-1167 minimal proxy (clone, not upgradeable)" : null;
      return { chain: (q.chain || "base").toLowerCase(), address: a, is_contract: !!code && code !== "0x", is_proxy: !!pattern, pattern, implementation, admin: s(admin), beacon: s(beacon),
        upgradeable: !!pattern && !minimal, as_of: now() };
    },
  },
  {
    path: "/network-info", price: "$0.0005", label: "Network info",
    description: "Network info: chain ID, block height, gas price and how old the chain head is, for Base, Ethereum, Arbitrum, Optimism or Polygon in one cheap call. $0.0005, no API key.",
    params: { chain: chainParam },
    output_example: { chain: "base", chain_id: 8453, block: 39123456, gas_price_gwei: 0.006, head_age_seconds: 1 },
    run: async (q) => {
      const c = ch(q).client;
      const [id, b, gp] = await Promise.all([c.getChainId(), c.getBlock({ blockTag: "latest" }), c.getGasPrice()]);
      return { chain: (q.chain || "base").toLowerCase(), chain_id: id, block: Number(b.number), gas_price_gwei: Number(gp) / 1e9, head_age_seconds: Math.max(0, Math.round(Date.now() / 1000 - Number(b.timestamp))), as_of: now() };
    },
  },
  {
    path: "/nft-owner", price: "$0.001", label: "NFT owner",
    description: "NFT owner: the current owner of an ERC-721 token ID (ownerOf). Base, Ethereum, Arbitrum, Optimism, Polygon. $0.001, no API key.",
    params: { contract: { required: true, example: "0xBC4CA0EdA7647A8aB7C2061c2E118A18a936f13D", pattern: ADDR, message: "contract must be a 0x… ERC-721 contract" }, tokenId: { required: true, example: "1", pattern: /^\d{1,78}$/, message: "tokenId must be a whole number" }, chain: { ...chainParam, example: "eth" } },
    output_example: { contract: "0xBC4C…", token_id: "1", owner: "0x46EF…" },
    run: async (q) => {
      const o = await ch(q).client.readContract({ address: q.contract as Address, abi: NFT, functionName: "ownerOf", args: [BigInt(q.tokenId)] }).catch(() => null);
      if (!o) return { contract: q.contract, token_id: q.tokenId, owner: null, detail: "ownerOf failed: the token does not exist, was burned, or this is not ERC-721.", as_of: now() };
      return { chain: (q.chain || "base").toLowerCase(), contract: q.contract, token_id: q.tokenId, owner: o, as_of: now() };
    },
  },

];

// ─── Helpers for batch 2 ─────────────────────────────────────────────────────
const BLOCK_SECONDS: Record<string, number> = { base: 0.2, eth: 12, arbitrum: 0.25, optimism: 2, polygon: 2.1 };
const STABLES: Record<string, Record<string, string>> = {
  base: { USDC: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", USDT: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", DAI: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", WETH: "0x4200000000000000000000000000000000000006" },
  eth: { USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", USDT: "0xdAC17F958D2ee523a2206206994597C13D831ec7", DAI: "0x6B175474E89094C44Da98b954EedeAC495271d0F", WETH: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" },
  arbitrum: { USDC: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", USDT: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", DAI: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1", WETH: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1" },
  optimism: { USDC: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", USDT: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58", DAI: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1", WETH: "0x4200000000000000000000000000000000000006" },
  polygon: { USDC: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", USDT: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", DAI: "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063", WETH: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619" },
};
function normalizeName(n: string): string | null { try { return normalize(n.trim()); } catch { return null; } }
let RDAP_MAP: { at: number; map: Record<string, string> } | null = null;
async function rdapBaseFor(tld: string): Promise<string | null> {
  if (!RDAP_MAP || Date.now() - RDAP_MAP.at > 24 * 3600_000) {
    const b: any = await getJson("https://data.iana.org/rdap/dns.json");
    const map: Record<string, string> = {};
    for (const [tlds, urls] of b.services) for (const x of tlds) map[x] = urls[0];
    RDAP_MAP = { at: Date.now(), map };
  }
  return RDAP_MAP.map[tld] ?? null;
}
const LANG_NAMES: Record<string, string> = { eng: "English", fra: "French", spa: "Spanish", deu: "German", ita: "Italian", por: "Portuguese", nld: "Dutch", rus: "Russian", ukr: "Ukrainian",
  pol: "Polish", tur: "Turkish", arb: "Arabic", cmn: "Chinese (Mandarin)", jpn: "Japanese", kor: "Korean", hin: "Hindi", ben: "Bengali", vie: "Vietnamese", ind: "Indonesian", zlm: "Malay",
  tha: "Thai", swe: "Swedish", nob: "Norwegian", dan: "Danish", fin: "Finnish", ces: "Czech", slk: "Slovak", hun: "Hungarian", ron: "Romanian", ell: "Greek", heb: "Hebrew",
  pes: "Persian", urd: "Urdu", tam: "Tamil", tel: "Telugu", mar: "Marathi", cat: "Catalan", glg: "Galician", hrv: "Croatian", srp: "Serbian", bul: "Bulgarian", tgl: "Tagalog", swh: "Swahili" };

// ─── Helpers for batch 3 ─────────────────────────────────────────────────────
const cryptoPriceUsd = (sym: string) => import("./data.js").then((m) => m.cryptoPrice(sym)).then((p: any) => Number(p?.price_usd)).catch(() => null);
const IBAN_LENGTHS: Record<string, number> = { AD: 24, AE: 23, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22, BR: 29, CH: 21, CR: 22, CY: 28, CZ: 24, DE: 22, DK: 18, DO: 28, EE: 20, EG: 29, ES: 24,
  FI: 18, FO: 18, FR: 27, GB: 22, GE: 22, GI: 23, GL: 18, GR: 27, GT: 28, HR: 21, HU: 28, IE: 22, IL: 23, IQ: 23, IS: 26, IT: 27, JO: 30, KW: 30, KZ: 20, LB: 28, LC: 32, LI: 21, LT: 20,
  LU: 20, LV: 21, MC: 27, MD: 24, ME: 22, MK: 19, MR: 27, MT: 31, MU: 30, NL: 18, NO: 15, PK: 24, PL: 28, PS: 29, PT: 25, QA: 29, RO: 24, RS: 22, SA: 24, SC: 31, SE: 24, SI: 19, SK: 24,
  SM: 27, ST: 25, SV: 28, TL: 23, TN: 24, TR: 26, UA: 29, VA: 22, VG: 24, XK: 20 };
const BANK_CODE_SPAN: Record<string, number> = { DE: 8, GB: 4, FR: 5, ES: 4, IT: 6, NL: 4, BE: 3, AT: 5, CH: 5, IE: 4, PL: 8, PT: 4, SE: 3, DK: 4, NO: 4, FI: 3, LU: 3 };
// NOAA General Solar Position equations (public domain). Minutes after 00:00 UTC.
function solar(date: Date, lat: number, lon: number): { sunrise: number | null; sunset: number | null; noon: number; polar?: string } {
  const rad = Math.PI / 180;
  const start = Date.UTC(date.getUTCFullYear(), 0, 0);
  const doy = Math.floor((Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) - start) / 86_400_000);
  const g = ((2 * Math.PI) / 365) * (doy - 1);
  const eqtime = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  const cosH = Math.cos(90.833 * rad) / (Math.cos(lat * rad) * Math.cos(decl)) - Math.tan(lat * rad) * Math.tan(decl);
  const noon = 720 - 4 * lon - eqtime;
  if (cosH > 1) return { sunrise: null, sunset: null, noon, polar: "polar night (the sun does not rise)" };
  if (cosH < -1) return { sunrise: null, sunset: null, noon, polar: "midnight sun (the sun does not set)" };
  const ha = Math.acos(cosH) / rad;
  return { sunrise: noon - 4 * ha, sunset: noon + 4 * ha, noon };
}
function moonPhase(date: Date) {
  const synodic = 29.530588853, ref = Date.UTC(2000, 0, 6, 18, 14); // a known new moon
  const age = ((((date.getTime() - ref) / 86_400_000) % synodic) + synodic) % synodic;
  const illum = Math.round(((1 - Math.cos((2 * Math.PI * age) / synodic)) / 2) * 100);
  const names = ["New Moon", "Waxing Crescent", "First Quarter", "Waxing Gibbous", "Full Moon", "Waning Gibbous", "Last Quarter", "Waning Crescent"];
  return { phase: names[Math.floor(((age / synodic) * 8 + 0.5) % 8)], illumination_pct: illum, age_days: Number(age.toFixed(1)) };
}

// ─── Helpers for batch 4 ─────────────────────────────────────────────────────
const ERC20B = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const ERC20N = parseAbi(["function name() view returns (string)"]);
const ERC20S = parseAbi(["function totalSupply() view returns (uint256)"]);
const ERC165 = parseAbi(["function supportsInterface(bytes4) view returns (bool)"]);
const NFT721 = parseAbi(["function balanceOf(address) view returns (uint256)", "function tokenOfOwnerByIndex(address,uint256) view returns (uint256)"]);
const NFT1155 = parseAbi(["function balanceOf(address,uint256) view returns (uint256)"]);
const SLOT_IMPL = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as Hex;
const SLOT_ADMIN = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103" as Hex;
const SLOT_BEACON = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50" as Hex;
const SLOT_OZ_LEGACY = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3" as Hex;

// Esplora (mempool.space, then Blockstream): same API, two operators, so one refusing a shared
// hosting IP does not take the Bitcoin tools down.
async function esplora(path: string): Promise<(globalThis.Response & { source: string }) | null> {
  for (const [base, source] of [["https://mempool.space/api", "mempool.space"], ["https://blockstream.info/api", "blockstream.info"]] as const) {
    try {
      const r = await fetch(base + path, { signal: AbortSignal.timeout(10_000), headers: { "user-agent": "x402-seller/1.0 (+https://x402-seller-m8nx.onrender.com)" } });
      if (r.ok || r.status === 404 || r.status === 400) return Object.assign(r, { source });
    } catch { /* next operator */ }
  }
  return null;
}

// A compact disposable-email list (the most common throwaway providers).
const DISPOSABLE = new Set([
  "mailinator.com", "guerrillamail.com", "guerrillamail.net", "10minutemail.com", "tempmail.com", "temp-mail.org", "throwawaymail.com", "yopmail.com",
  "getnada.com", "trashmail.com", "sharklasers.com", "maildrop.cc", "dispostable.com", "fakeinbox.com", "mintemail.com", "mohmal.com", "emailondeck.com",
  "tempmailo.com", "tempinbox.com", "burnermail.io", "mailnesia.com", "spamgourmet.com", "33mail.com", "inboxkitten.com", "minuteinbox.com", "tmpmail.org",
  "tmail.ws", "1secmail.com", "byom.de", "discard.email", "mail.tm", "mailpoof.com", "moakt.com", "emailfake.com", "tempail.com", "linshiyouxiang.net",
]);

// ─── Wiring: routes, validation, catalog, discovery ──────────────────────────
export const TOOLKIT_PATHS = new Set(TOOLS.map((x) => x.path));
const byPath = new Map(TOOLS.map((x) => [x.path, x]));

/** Pre-paywall check: only a malformed value that WAS provided gets a 400 (missing ones still see 402). */
export function validateToolkit(path: string, q: Record<string, any>): string | null {
  const tool = byPath.get(path);
  if (!tool) return null;
  for (const [k, p] of Object.entries(tool.params)) {
    const v = q[k];
    if (v === undefined || v === "") continue;
    const s = String(v);
    if (p.enum && !p.enum.map((e) => e.toLowerCase()).includes(s.toLowerCase())) return p.message ?? `${k} must be one of: ${p.enum.join(", ")}`;
    if (p.pattern && !p.pattern.test(s)) return p.message ?? `${k} is malformed`;
  }
  return null;
}

/** The query a handler sees: provided values, else defaults. Null if a required one is missing. */
function inputsFor(tool: Tool, q: Record<string, any>): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const [k, p] of Object.entries(tool.params)) {
    const v = q[k];
    if (v === undefined || v === "") { if (p.required) return null; if (p.default !== undefined) out[k] = p.default; continue; }
    out[k] = String(v);
  }
  return out;
}

const priceOf = (tool: Tool) => process.env[`PRICE_${tool.path.slice(1).replace(/[^a-z0-9]/gi, "_").toUpperCase()}`]?.trim() || tool.price;
const usage = (tool: Tool) => `usage: ${tool.path}?${Object.entries(tool.params).filter(([, p]) => p.required).map(([k, p]) => `${k}=${p.example ?? "…"}`).join("&")}`;

export const toolkitRouter: Router = Router();
for (const tool of TOOLS) {
  toolkitRouter.get(tool.path, (req: Request, res: Response) => {
    const input = inputsFor(tool, req.query as Record<string, any>);
    return serve(res, `GET ${tool.path}`, priceToUsd(priceOf(tool)), Object.values(input ?? {}).join(",").slice(0, 32),
      () => (input ? tool.run(input) : Promise.resolve(null)),
      `Nothing to return: a required input is missing, or the source had no answer for it. You were not charged. ${usage(tool)}`);
  });
}

export const toolkitRoutes = Object.fromEntries(TOOLS.map((tool) => [`GET ${tool.path}`, {
  accepts: [{ scheme: "exact", price: priceOf(tool), network: NETWORK, payTo: getReceiveAddress() }],
  description: tool.description,
  mimeType: "application/json",
}]));

export const toolkitCatalog = TOOLS.map((tool) => ({
  route: `GET ${tool.path}`,
  price: priceOf(tool),
  params: "?" + Object.entries(tool.params).filter(([, p]) => p.required || p.example).map(([k, p]) => `${k}=${p.example ?? p.default ?? "…"}`).join("&"),
  desc: tool.description.split(". ")[0] + ".",
}));

export const toolkitDiscovery = TOOLS.map((tool) => ({
  method: "GET",
  path: tool.path,
  price: priceOf(tool),
  description: tool.description,
  input: Object.fromEntries(Object.entries(tool.params).map(([k, p]) => [k, { type: "string", required: !!p.required, ...(p.example ? { example: p.example } : {}), ...(p.default ? { default: p.default } : {}), ...(p.enum ? { enum: p.enum } : {}), ...(p.description ? { description: p.description } : {}) }])),
  output_example: tool.output_example,
}));

/** Labels for keywords.ts: each description already opens with its search words. */
export const TOOLKIT_LABELS = Object.fromEntries(TOOLS.map((tool) => [tool.path, tool.description.split(":")[0] + ":"]));
