/**
 * tools2.ts: pre-transaction tools for agents, the third utility batch (2026-12-01).
 *
 *   GET /swap-quote?chain=base&sell=USDC&buy=WETH&amount=100        $0.002
 *       best on-chain quote across Uniswap V3 fee tiers (and Aerodrome on Base), price impact, gas
 *   GET /decode-tx?data=0x…  |  ?chain=base&hash=0x…                 $0.002
 *       what does this transaction do? function, arguments, and risk flags (unlimited approvals,
 *       NFT operator grants, permits) before you sign it
 *   GET /address-check?address=0x…                                  $0.002
 *       safe to send to? OFAC sanctions + MyEtherWallet darklist + ScamSniffer, wallet or contract,
 *       activity on 5 chains, ENS name
 *   GET /contract-verified?chain=base&address=0x…                    $0.001
 *       is the source code published and verified on Sourcify? name, compiler, match type
 *
 * Sources: Uniswap's QuoterV2 and Aerodrome's router over public RPC (eth_call, nothing is sent),
 * the OpenChain signature database (fallback 4byte.directory), the three blocklists safety.ts
 * already merges, and Sourcify's public API. No upstream key or cost.
 */
import { Router, type Request, type Response } from "express";
import { createPublicClient, fallback, http, parseAbi, parseAbiItem, encodeFunctionData, decodeFunctionResult, decodeFunctionData, type Address, type Hex } from "viem";
import { mainnet, base as baseChain, arbitrum, optimism, polygon } from "viem/chains";
import { getReceiveAddress } from "./wallet.js";
import { serve } from "./crypto.js";
import { priceToUsd } from "./stats.js";
import { price } from "./prices.js";
import { getJson, cached } from "./data.js";
import { knownBadMap } from "./safety.js";

const NETWORK = (process.env.NETWORK?.trim() || "eip155:84532") as `${string}:${string}`;
export const PRICE_SWAP_QUOTE = price("PRICE_SWAP_QUOTE");
export const PRICE_DECODE_TX = price("PRICE_DECODE_TX");
export const PRICE_ADDRESS_CHECK = price("PRICE_ADDRESS_CHECK");
export const PRICE_CONTRACT_VERIFIED = price("PRICE_CONTRACT_VERIFIED");

const ADDR = /^0x[a-fA-F0-9]{40}$/;
const HASH = /^0x[a-fA-F0-9]{64}$/;
const HEXDATA = /^0x[a-fA-F0-9]{8,}$/;
const t = (ms: number) => ({ timeout: ms });
const mk = (chain: any, urls: string[]) => createPublicClient({ chain, transport: fallback(urls.map((u) => http(u, t(10_000)))) });

const CHAINS: Record<string, { id: number; client: any; quoter: Address; weth: Address; symbols: Record<string, Address>; explorer: string }> = {
  base: { id: 8453, client: mk(baseChain, ["https://base-rpc.publicnode.com", "https://mainnet.base.org"]), quoter: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a", weth: "0x4200000000000000000000000000000000000006",
    symbols: { USDC: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", USDT: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", DAI: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", WETH: "0x4200000000000000000000000000000000000006", CBBTC: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", AERO: "0x940181a94A35A4569E4529A3CDfB74e38FD98631" }, explorer: "https://basescan.org/address/" },
  eth: { id: 1, client: mk(mainnet, ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"]), quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e", weth: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    symbols: { USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", USDT: "0xdAC17F958D2ee523a2206206994597C13D831ec7", DAI: "0x6B175474E89094C44Da98b954EedeAC495271d0F", WETH: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", WBTC: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599" }, explorer: "https://etherscan.io/address/" },
  arbitrum: { id: 42161, client: mk(arbitrum, ["https://arbitrum-one-rpc.publicnode.com", "https://arb1.arbitrum.io/rpc"]), quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e", weth: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
    symbols: { USDC: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", USDT: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", DAI: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1", WETH: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", ARB: "0x912CE59144191C1204E64559FE8253a0e49E6548" }, explorer: "https://arbiscan.io/address/" },
  optimism: { id: 10, client: mk(optimism, ["https://optimism-rpc.publicnode.com", "https://mainnet.optimism.io"]), quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e", weth: "0x4200000000000000000000000000000000000006",
    symbols: { USDC: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", USDT: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58", DAI: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1", WETH: "0x4200000000000000000000000000000000000006", OP: "0x4200000000000000000000000000000000000042" }, explorer: "https://optimistic.etherscan.io/address/" },
  polygon: { id: 137, client: mk(polygon, ["https://polygon-bor-rpc.publicnode.com", "https://polygon-rpc.com"]), quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e", weth: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619",
    symbols: { USDC: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", USDT: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", DAI: "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063", WETH: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619", WPOL: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270" }, explorer: "https://polygonscan.com/address/" },
};
export const TOOLS2_CHAINS = Object.keys(CHAINS);
const erc20 = parseAbi(["function decimals() view returns (uint8)", "function symbol() view returns (string)"]);

// ─── /swap-quote ─────────────────────────────────────────────────────────────
const QUOTER_ABI = parseAbi(["function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)"]);
const AERO_ROUTER: Address = "0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43";
const AERO_FACTORY: Address = "0x420DD381b31aEf6683db6B902084cB0FFECe40Da";
const AERO_ABI = parseAbi(["function getAmountsOut(uint256 amountIn, (address from, address to, bool stable, address factory)[] routes) view returns (uint256[] amounts)"]);

function tokenOf(chain: string, s: string): Address | null {
  const c = CHAINS[chain];
  if (ADDR.test(s)) return s as Address;
  const k = s.toUpperCase() === "ETH" ? "WETH" : s.toUpperCase() === "POL" || s.toUpperCase() === "MATIC" ? "WPOL" : s.toUpperCase();
  return c.symbols[k] ?? null;
}
async function meta(chain: string, a: Address) {
  const c = CHAINS[chain].client;
  const [d, s] = await Promise.all([
    c.readContract({ address: a, abi: erc20, functionName: "decimals" }),
    c.readContract({ address: a, abi: erc20, functionName: "symbol" }).catch(() => null),
  ]);
  return { decimals: Number(d), symbol: s as string | null };
}
async function quotes(chain: string, tin: Address, tout: Address, amountIn: bigint) {
  const c = CHAINS[chain];
  const v3 = await Promise.all([100, 500, 3000, 10000].map(async (fee) => {
    try {
      const data = encodeFunctionData({ abi: QUOTER_ABI, functionName: "quoteExactInputSingle", args: [{ tokenIn: tin, tokenOut: tout, amountIn, fee, sqrtPriceLimitX96: 0n }] });
      const r = await c.client.call({ to: c.quoter, data });
      const [out, , , gas] = decodeFunctionResult({ abi: QUOTER_ABI, functionName: "quoteExactInputSingle", data: r.data as Hex }) as any;
      return { venue: `uniswap_v3_${fee / 10000}%`, amount_out: out as bigint, gas: Number(gas) };
    } catch { return null; }
  }));
  const aero = chain !== "base" ? [] : await Promise.all([false, true].map(async (stable) => {
    try {
      const r = await c.client.readContract({ address: AERO_ROUTER, abi: AERO_ABI, functionName: "getAmountsOut", args: [amountIn, [{ from: tin, to: tout, stable, factory: AERO_FACTORY }]] });
      const out = (r as bigint[])[1];
      return out > 0n ? { venue: stable ? "aerodrome_stable" : "aerodrome", amount_out: out, gas: 130_000 } : null;
    } catch { return null; }
  }));
  return [...v3, ...aero].filter(Boolean) as { venue: string; amount_out: bigint; gas: number }[];
}
export async function swapQuote(chain: string, sell: string, buy: string, amount: number) {
  const tin = tokenOf(chain, sell), tout = tokenOf(chain, buy);
  if (!tin || !tout) return { error: "unknown_token", detail: `Use a token address or one of: ${Object.keys(CHAINS[chain].symbols).join(", ")}, ETH.` };
  const [mi, mo] = await Promise.all([meta(chain, tin), meta(chain, tout)]);
  const amountIn = BigInt(Math.round(amount * 10 ** Math.min(mi.decimals, 12))) * 10n ** BigInt(Math.max(0, mi.decimals - 12));
  const all = await quotes(chain, tin, tout, amountIn);
  if (!all.length) return { chain, sell: mi.symbol ?? tin, buy: mo.symbol ?? tout, error: "no_route", detail: "No direct Uniswap V3 pool (or Aerodrome pool on Base) between these two tokens on this chain. Try routing through WETH or USDC." };
  const best = all.reduce((a, b) => (b.amount_out > a.amount_out ? b : a));
  const fmt = (x: bigint) => Number(x) / 10 ** mo.decimals;
  // Price impact: compare against the same pool quoted at 1/1000 of the size.
  const small = amountIn / 1000n > 0n ? await quotes(chain, tin, tout, amountIn / 1000n) : [];
  const smallBest = small.find((q) => q.venue === best.venue);
  const impact = smallBest && smallBest.amount_out > 0n ? Math.max(0, 1 - Number(best.amount_out) / (Number(smallBest.amount_out) * 1000)) : null;
  return {
    chain,
    sell: { token: mi.symbol ?? tin, address: tin, amount },
    buy: { token: mo.symbol ?? tout, address: tout },
    best: { venue: best.venue, amount_out: Number(fmt(best.amount_out).toPrecision(8)), price: Number((fmt(best.amount_out) / amount).toPrecision(8)), gas_estimate: best.gas },
    price_impact_pct: impact == null ? null : Number((impact * 100).toFixed(3)),
    all_venues: all.sort((a, b) => (b.amount_out > a.amount_out ? 1 : -1)).map((q) => ({ venue: q.venue, amount_out: Number(fmt(q.amount_out).toPrecision(8)) })),
    note: "Quoted on-chain with eth_call against Uniswap V3's QuoterV2 (and Aerodrome's router on Base), single pool only, before fees of any aggregator. Nothing is sent. Re-quote right before trading; set slippage from price_impact_pct.",
    as_of: new Date().toISOString(),
  };
}

// ─── /decode-tx ──────────────────────────────────────────────────────────────
const MAX_UINT = 2n ** 256n - 1n;
const VERIFIED_SIG = new Map<string, Set<string>>();
async function signaturesFor(selector: string): Promise<string[]> {
  const j: any = await cached(`sig:${selector}`, () => getJson(`https://api.openchain.xyz/signature-database/v1/lookup?function=${selector}&filter=true`)).catch(() => null);
  // Prefer names seen in verified contracts: anyone can register a name for any selector, so a
  // bare match can be a joke or a collision.
  const rows = (j?.result?.function?.[selector] ?? []) as any[];
  const a = [...rows.filter((x) => x.hasVerifiedContract), ...rows.filter((x) => !x.hasVerifiedContract)].map((x) => String(x.name));
  if (a.length) { VERIFIED_SIG.set(selector, new Set(rows.filter((x) => x.hasVerifiedContract).map((x) => String(x.name)))); return a; }
  const f: any = await cached(`4byte:${selector}`, () => getJson(`https://www.4byte.directory/api/v1/signatures/?hex_signature=${selector}`)).catch(() => null);
  return (f?.results ?? []).sort((x: any, y: any) => x.id - y.id).map((x: any) => String(x.text_signature));
}
const show = (v: any): any => (typeof v === "bigint" ? v.toString() : Array.isArray(v) ? v.map(show) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, show(x)])) : v);
export async function decodeTx(data: string | null, chain: string, hash: string | null) {
  let input = data, to: string | null = null, valueEth: number | null = null, from: string | null = null;
  if (hash) {
    const tx = await CHAINS[chain].client.getTransaction({ hash: hash as Hex }).catch(() => null);
    if (!tx) return { chain, hash, error: "not_found", detail: "No such transaction on this chain." };
    input = tx.input; to = tx.to ?? null; from = tx.from; valueEth = Number(tx.value) / 1e18;
  }
  if (!input || input === "0x") return { chain: hash ? chain : null, hash, to, from, value_native: valueEth, function: null, detail: "Plain native-coin transfer: no contract call." };
  const selector = input.slice(0, 10).toLowerCase();
  const sigs = await signaturesFor(selector);
  for (const sig of sigs) {
    try {
      const item: any = parseAbiItem(`function ${sig}`);
      const dec = decodeFunctionData({ abi: [item], data: input as Hex });
      const args = (dec.args ?? []) as any[];
      const flags: string[] = [];
      const name = item.name as string;
      if (name === "approve" && args.length === 2) flags.push(args[1] >= MAX_UINT / 2n ? `UNLIMITED approval: ${args[0]} can spend all of this token from your wallet, now and later` : `approval for ${args[1].toString()} base units to ${args[0]}`);
      if (name === "increaseAllowance") flags.push(`raises the allowance of ${args[0]}`);
      if (name === "setApprovalForAll" && args[1] === true) flags.push(`grants ${args[0]} control of ALL your NFTs in this collection`);
      if (/^permit/i.test(name)) flags.push("signature-based approval (permit): lets a spender move tokens without a further transaction");
      if (name === "transferFrom" || name === "safeTransferFrom") flags.push(`moves an asset from ${args[0]} to ${args[1]}`);
      if (name === "transfer" && args.length === 2) flags.push(`sends ${args[1].toString()} base units of the token to ${args[0]}`);
      if (/multicall|execute/i.test(name)) flags.push("batched call: the outer function hides what each inner step does; decode the inner calls before signing");
      return {
        chain: hash ? chain : null, hash, from, to, value_native: valueEth,
        selector, function: name, signature: sig, args: show(args),
        params: item.inputs.map((p: any, i: number) => ({ name: p.name || `arg${i}`, type: p.type, value: show(args[i]) })),
        risk_flags: flags,
        signature_confidence: VERIFIED_SIG.get(selector)?.has(sig) ? "seen in verified contracts" : "unverified name: may be a collision or a joke entry, check the contract",
        other_signatures: sigs.filter((s) => s !== sig).slice(0, 3),
        note: "Decoded from public signature databases (OpenChain, 4byte). A selector can collide; check other_signatures and the contract you are calling.",
        as_of: new Date().toISOString(),
      };
    } catch { /* try the next candidate signature */ }
  }
  return { chain: hash ? chain : null, hash, to, selector, function: null, candidates: sigs.slice(0, 5), detail: sigs.length ? "Known selector, but no candidate signature decodes this data." : "Unknown function selector: not in the public signature databases. Treat an unknown call with caution." };
}

// ─── /address-check ──────────────────────────────────────────────────────────
export async function addressCheck(address: string) {
  const a = address.toLowerCase();
  const [bad, per, ens] = await Promise.all([
    knownBadMap().catch(() => null),
    Promise.all(TOOLS2_CHAINS.map(async (ch) => {
      const c = CHAINS[ch].client;
      const [code, nonce, bal] = await Promise.all([
        c.getCode({ address: address as Address }).catch(() => null),
        c.getTransactionCount({ address: address as Address }).catch(() => null),
        c.getBalance({ address: address as Address }).catch(() => null),
      ]);
      const type = !code || code === "0x" ? "wallet" : String(code).toLowerCase().startsWith("0xef0100") ? "wallet (EIP-7702 smart account)" : "contract";
      return { chain: ch, type, transactions_sent: nonce, native_balance: bal == null ? null : Number(bal) / 1e18 };
    })),
    CHAINS.eth.client.getEnsName({ address: address as Address }).catch(() => null),
  ]);
  const hit = bad?.get(a) ?? null;
  const flags: string[] = [];
  let risk: "critical" | "high" | "medium" | "low" = "low";
  if (hit) { flags.push(`${hit.src}: ${hit.reason}`); risk = hit.src.toUpperCase().includes("OFAC") ? "critical" : "high"; }
  const active = per.filter((p) => (p.transactions_sent ?? 0) > 0 || (p.native_balance ?? 0) > 0 || p.type === "contract");
  if (!active.length) { flags.push("no activity on any of 5 chains: a brand-new or mistyped address. Double-check it before sending."); if (risk === "low") risk = "medium"; }
  return {
    address,
    risk,
    flags,
    sanctioned: !!hit && hit.src.toUpperCase().includes("OFAC"),
    on_scam_list: !!hit && !hit.src.toUpperCase().includes("OFAC"),
    ens_name: ens,
    chains: per,
    lists_checked: bad ? "OFAC SDN (US Treasury), MyEtherWallet darklist, ScamSniffer" : "unavailable right now (lists could not be loaded)",
    note: "A clean result means none of these lists has the address, not that it is safe. A sanctioned (OFAC) address is illegal for US persons to transact with.",
    as_of: new Date().toISOString(),
  };
}

// ─── /contract-verified ──────────────────────────────────────────────────────
export async function contractVerified(chain: string, address: string) {
  const id = CHAINS[chain].id;
  const r = await fetch(`https://sourcify.dev/server/v2/contract/${id}/${address}?fields=compilation,proxyResolution`, { signal: AbortSignal.timeout(10_000) });
  if (r.status === 404) {
    const code = await CHAINS[chain].client.getCode({ address: address as Address }).catch(() => null);
    return { chain, address, verified: false, is_contract: !!code && code !== "0x",
      detail: code && code !== "0x" ? "Not verified on Sourcify: its source code is not public there. Unverified contracts deserve extra caution (it may still be verified on a block explorer)." : "No contract code at this address on this chain.",
      as_of: new Date().toISOString() };
  }
  if (!r.ok) return null;
  const j: any = await r.json();
  return {
    chain, address, verified: true,
    match: j.match ?? j.runtimeMatch ?? null,
    name: j.compilation?.name ?? null,
    compiler: j.compilation ? `${j.compilation.compiler} ${j.compilation.compilerVersion}` : null,
    language: j.compilation?.language ?? null,
    proxy: j.proxyResolution?.isProxy ?? null,
    implementations: (j.proxyResolution?.implementations ?? []).map((x: any) => x.address ?? x).slice(0, 3),
    source: `https://repo.sourcify.dev/${id}/${address}`,
    note: "exact_match means the published source compiles to exactly the deployed bytecode, metadata included; match means the code matches but metadata differs.",
    as_of: new Date().toISOString(),
  };
}

// ─── Validation, router, x402, catalog, discovery ────────────────────────────
export const TOOLS2_PATHS = new Set(["/swap-quote", "/decode-tx", "/address-check", "/contract-verified"]);
export function validateTools2(path: string, q: Record<string, any>): string | null {
  const chain = String(q.chain ?? "base").toLowerCase();
  if ((path === "/swap-quote" || path === "/contract-verified" || (path === "/decode-tx" && q.hash !== undefined)) && !CHAINS[chain]) return `unsupported chain. supported: ${TOOLS2_CHAINS.join(", ")}`;
  if (path === "/swap-quote" && q.amount !== undefined && !(Number(q.amount) > 0 && Number(q.amount) < 1e15)) return "amount must be a positive number of the sell token (e.g. 100)";
  if (path === "/decode-tx") {
    if (q.hash !== undefined && !HASH.test(String(q.hash))) return "hash must be a 0x… 32-byte transaction hash";
    if (q.data !== undefined && (!HEXDATA.test(String(q.data)) || String(q.data).length > 20_000)) return "data must be 0x-prefixed hex calldata (at least a 4-byte selector, max 10KB)";
  }
  if ((path === "/address-check" || path === "/contract-verified") && q.address !== undefined && !ADDR.test(String(q.address))) return "address must be a 0x… address";
  return null;
}

export const tools2Router: Router = Router();
const chOf = (req: Request) => String(req.query.chain ?? "base").toLowerCase();
tools2Router.get("/swap-quote", (req: Request, res: Response) => {
  const sell = String(req.query.sell ?? ""), buy = String(req.query.buy ?? ""), amount = Number(req.query.amount ?? 0);
  return serve(res, "GET /swap-quote", priceToUsd(PRICE_SWAP_QUOTE), `${sell}>${buy}`.slice(0, 24), () => (sell && buy && amount > 0 ? swapQuote(chOf(req), sell, buy, amount) : Promise.resolve(null)),
    "usage: /swap-quote?chain=base&sell=USDC&buy=WETH&amount=100 (symbols or token addresses)");
});
tools2Router.get("/decode-tx", (req: Request, res: Response) => {
  const data = req.query.data ? String(req.query.data) : null, hash = req.query.hash ? String(req.query.hash) : null;
  return serve(res, "GET /decode-tx", priceToUsd(PRICE_DECODE_TX), (hash ?? data ?? "").slice(0, 12), () => (data || hash ? decodeTx(data, chOf(req), hash) : Promise.resolve(null)),
    "usage: /decode-tx?data=0x095ea7b3…  or  /decode-tx?chain=base&hash=0x…");
});
tools2Router.get("/address-check", (req: Request, res: Response) => {
  const a = String(req.query.address ?? "");
  return serve(res, "GET /address-check", priceToUsd(PRICE_ADDRESS_CHECK), a.slice(0, 12), () => (ADDR.test(a) ? addressCheck(a) : Promise.resolve(null)),
    "usage: /address-check?address=0x…");
});
tools2Router.get("/contract-verified", (req: Request, res: Response) => {
  const a = String(req.query.address ?? "");
  return serve(res, "GET /contract-verified", priceToUsd(PRICE_CONTRACT_VERIFIED), a.slice(0, 12), () => (ADDR.test(a) ? contractVerified(chOf(req), a) : Promise.resolve(null)),
    "usage: /contract-verified?chain=base&address=0x…");
});

function accept(p: string, description: string) {
  return { accepts: [{ scheme: "exact", price: p, network: NETWORK, payTo: getReceiveAddress() }], description, mimeType: "application/json" };
}
const D = {
  swap: "Swap quote API: how much of token B do I get for X of token A right now? Best on-chain quote across Uniswap V3 fee tiers (and Aerodrome on Base) with price impact and gas estimate. Base, Ethereum, Arbitrum, Optimism, Polygon; symbols or token addresses. $0.002, no API key.",
  decode: "Decode transaction calldata: what does this transaction do before I sign it? Function name, named arguments and risk flags (unlimited token approvals, NFT setApprovalForAll, permits, batched calls) from raw calldata or a transaction hash. $0.002, no API key.",
  addr: "Address check / sanctions screening: is it safe to send funds to this address? OFAC sanctions, MyEtherWallet darklist and ScamSniffer scam lists, wallet or contract, and activity on 5 chains, as a risk level with reasons. $0.002, no API key.",
  verified: "Contract verification check: is this smart contract's source code published and verified on Sourcify? Contract name, compiler, exact or partial match, proxy detection. Base, Ethereum, Arbitrum, Optimism, Polygon. $0.001, no API key.",
};
export const tools2Routes = {
  "GET /swap-quote": accept(PRICE_SWAP_QUOTE, D.swap),
  "GET /decode-tx": accept(PRICE_DECODE_TX, D.decode),
  "GET /address-check": accept(PRICE_ADDRESS_CHECK, D.addr),
  "GET /contract-verified": accept(PRICE_CONTRACT_VERIFIED, D.verified),
};
export const tools2Catalog = [
  { route: "GET /swap-quote", price: PRICE_SWAP_QUOTE, params: "?chain=base&sell=USDC&buy=WETH&amount=100", desc: "Best on-chain swap quote + price impact (Uniswap V3, Aerodrome)" },
  { route: "GET /decode-tx", price: PRICE_DECODE_TX, params: "?data=0x… | ?chain=base&hash=0x…", desc: "What does this transaction do? function, args, risk flags" },
  { route: "GET /address-check", price: PRICE_ADDRESS_CHECK, params: "?address=0x…", desc: "Sanctions + scam lists + wallet/contract, 5 chains" },
  { route: "GET /contract-verified", price: PRICE_CONTRACT_VERIFIED, params: "?chain=base&address=0x…", desc: "Is the source verified on Sourcify? name, compiler, proxy" },
];
const chainEnum = { type: "string", required: false, default: "base", enum: TOOLS2_CHAINS };
export const tools2Discovery = [
  { method: "GET", path: "/swap-quote", price: PRICE_SWAP_QUOTE, description: D.swap,
    input: { chain: chainEnum, sell: { type: "string", required: true, example: "USDC" }, buy: { type: "string", required: true, example: "WETH" }, amount: { type: "number", required: true, example: 100 } },
    output_example: { chain: "base", best: { venue: "uniswap_v3_0.05%", amount_out: 0.0331, price: 0.000331 }, price_impact_pct: 0.01 } },
  { method: "GET", path: "/decode-tx", price: PRICE_DECODE_TX, description: D.decode,
    input: { data: { type: "string", required: false, example: "0x095ea7b3000000000000000000000000000000000022d473030f116ddee9f6b43ac78ba3ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff" }, chain: chainEnum, hash: { type: "string", required: false } },
    output_example: { function: "approve", risk_flags: ["UNLIMITED approval: 0x0000…78ba3 can spend all of this token from your wallet, now and later"] } },
  { method: "GET", path: "/address-check", price: PRICE_ADDRESS_CHECK, description: D.addr,
    input: { address: { type: "string", required: true, example: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045" } },
    output_example: { risk: "low", sanctioned: false, on_scam_list: false, ens_name: "vitalik.eth" } },
  { method: "GET", path: "/contract-verified", price: PRICE_CONTRACT_VERIFIED, description: D.verified,
    input: { chain: chainEnum, address: { type: "string", required: true, example: "0x940181a94A35A4569E4529A3CDfB74e38FD98631" } },
    output_example: { verified: true, match: "exact_match", name: "Aero", compiler: "solc 0.8.19+commit.7dd6d404" } },
];
