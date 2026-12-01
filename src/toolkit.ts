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
];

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
