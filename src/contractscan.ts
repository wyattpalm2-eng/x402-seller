/**
 * contractscan.ts: what a token contract can do, read from its bytecode and storage on-chain.
 *
 * A second static source next to GoPlus (whose API terms we could not find). Everything here is
 * public chain data:
 *   - which risky functions the contract exposes, found by their 4-byte selectors in the deployed
 *     bytecode (a PUSH4 of the selector in the dispatcher): mint, blacklist, pause, fee/tax setters,
 *     max-transaction/wallet limits, trading switches;
 *   - owner() and whether ownership is renounced (owner is the zero or dead address);
 *   - EIP-1967 / EIP-1822 proxy slots: an upgradeable token can change its rules later.
 * Selector matching is heuristic: a function can exist under another name, and a selector can appear
 * as data. Results say "exposes", not "uses".
 */
import { createPublicClient, fallback, http, type Address } from "viem";
import { arbitrum, base, mainnet, optimism, polygon } from "viem/chains";

const CHAINS: Record<string, { chain: any; rpcs: string[] }> = {
  base: { chain: base, rpcs: ["https://base-rpc.publicnode.com", "https://mainnet.base.org"] },
  ethereum: { chain: mainnet, rpcs: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org"] },
  arbitrum: { chain: arbitrum, rpcs: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"] },
  optimism: { chain: optimism, rpcs: ["https://mainnet.optimism.io", "https://optimism-rpc.publicnode.com"] },
  polygon: { chain: polygon, rpcs: ["https://polygon-bor-rpc.publicnode.com", "https://polygon.drpc.org"] },
};
const ALIAS: Record<string, string> = { "8453": "base", "1": "ethereum", eth: "ethereum", "42161": "arbitrum", "10": "optimism", "137": "polygon" };
const clients = new Map<string, any>();
const client = (k: string) => { if (!clients.has(k)) clients.set(k, createPublicClient({ chain: CHAINS[k].chain, transport: fallback(CHAINS[k].rpcs.map((u) => http(u, { timeout: 10_000 }))) })); return clients.get(k); };

/** Risky capabilities, by the selectors of their common function signatures. */
// Selectors computed with viem's toFunctionSelector from the signatures listed beside each group.
const RISKY: Record<string, { label: string; severity: "high" | "medium" | "low"; selectors: string[] }> = {
  // mint(address,uint256), mint(uint256), mintTo(address,uint256)
  mint: { label: "owner can mint new tokens", severity: "high", selectors: ["40c10f19", "a0712d68", "449a52f8"] },
  // blacklist(address), addToBlacklist(address), blacklistAddress(address,bool), setBlacklist(address,bool),
  // addBots(address[]), setBots(address[],bool), blockBots(address[]), manageBlacklist(address[],bool)
  blacklist: { label: "can blacklist addresses (block them from selling)", severity: "high", selectors: ["f9f92be4", "44337ea1", "455a4396", "153b0d1e", "d34628cc", "9c0db5f3", "00b8cf2a", "fb2f3492", "0ecb93c0", "f3bdc228", "417c73a7", "68092bd9"] }, // + addBlackList, destroyBlackFunds, addToBlackList, setBlackList
  // pause(), setPaused(bool)
  pause: { label: "can pause transfers", severity: "high", selectors: ["8456cb59", "16c38b3c"] },
  // setTaxFeePercent, setFees, setFee, setBuyFee, setSellFee, updateFees, setTaxes, setBuyTax, setSellTax
  fees: { label: "can change buy/sell taxes", severity: "medium", selectors: ["061c82d0", "0b78f9c0", "52f7c988", "0cc835a3", "8b4cee08", "6db79437", "c647b20e", "dc1052e2", "8cd09d50"] },
  // setMaxTxAmount, setMaxWalletSize, setMaxWallet, updateMaxTxnAmount, updateMaxWalletAmount, removeLimits()
  max_tx: { label: "can set max transaction / wallet limits", severity: "medium", selectors: ["ec28438a", "ea1644d5", "5d0044ca", "203e727e", "c18bc195", "751039fc"] },
  // enableTrading(), openTrading(), startTrading(), setTradingEnabled(bool), setTrading(bool)
  trading_switch: { label: "has a trading on/off switch", severity: "medium", selectors: ["8a8c523c", "c9567bf9", "293230b8", "c2e5ec04", "8f70ccf7"] },
  // excludeFromFee(address), excludeFromFees(address,bool), setExcludedFromFee(address,bool)
  exclude_fee: { label: "can exempt wallets from fees", severity: "low", selectors: ["437823ec", "c0246668", "6612e66f"] },
};
const OWNER_SEL = "0x8da5cb5b";
const DEAD = new Set(["0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dead"]);
const SLOT_1967_IMPL = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const SLOT_1967_ADMIN = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";
const SLOT_1822 = "0xc5f16f0fcc639fa48a6947836d9850f504798523bf8c9a3a87d5876cf622bcf7";
const SLOT_ZOS = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3"; // older OpenZeppelin proxies (e.g. USDC)

const hasSelector = (code: string, sel: string) => code.includes("63" + sel); // PUSH4 <selector>

export async function contractScan(chainKey: string, token: string) {
  const k = CHAINS[chainKey] ? chainKey : ALIAS[chainKey];
  if (!k || !/^0x[0-9a-fA-F]{40}$/.test(token)) return null;
  const c = client(k), a = token as Address;
  const [code, ownerRaw, impl, admin, s1822, zos] = await Promise.all([
    c.getCode({ address: a }).catch(() => null),
    c.call({ to: a, data: OWNER_SEL }).then((r: any) => r?.data ?? null).catch(() => null),
    c.getStorageAt({ address: a, slot: SLOT_1967_IMPL }).catch(() => null),
    c.getStorageAt({ address: a, slot: SLOT_1967_ADMIN }).catch(() => null),
    c.getStorageAt({ address: a, slot: SLOT_1822 }).catch(() => null),
    c.getStorageAt({ address: a, slot: SLOT_ZOS }).catch(() => null),
  ]);
  if (!code || code === "0x") return { chain: k, address: token, is_contract: false };
  const addr = (w: string | null) => (w && /^0x0*[0-9a-f]+$/i.test(w) && BigInt(w) !== 0n ? "0x" + w.slice(-40).toLowerCase() : null);
  const implAddr = addr(impl) ?? addr(zos), adminAddr = addr(admin), uupsAddr = addr(s1822);
  // A proxy's own bytecode only forwards calls: scan the implementation's code as well.
  const implCode = implAddr || uupsAddr ? await c.getCode({ address: (implAddr ?? uupsAddr) as Address }).catch(() => null) : null;
  const hex = (code + (implCode ? implCode.slice(2) : "")).toLowerCase();
  const owner = ownerRaw && ownerRaw.length >= 66 ? "0x" + ownerRaw.slice(-40).toLowerCase() : null;
  const capabilities = Object.entries(RISKY).filter(([, r]) => r.selectors.some((sel) => hasSelector(hex, sel))).map(([key, r]) => ({ key, label: r.label, severity: r.severity }));
  const renounced = owner == null ? null : DEAD.has(owner);
  // Capabilities only matter while someone holds them: an owner-gated function is dormant once
  // ownership is renounced (unless the token is upgradeable).
  const proxy = !!(implAddr || uupsAddr);
  const active = capabilities.filter(() => renounced !== true || proxy);
  return {
    chain: k, address: token, is_contract: true, bytecode_bytes: (hex.length - 2) / 2,
    owner, ownership_renounced: renounced,
    upgradeable_proxy: proxy, implementation: implAddr ?? uupsAddr, proxy_admin: adminAddr,
    capabilities, active_risks: active.map((x) => x.label),
    risk_level: active.some((x) => x.severity === "high") || proxy ? "high" : active.some((x) => x.severity === "medium") ? "medium" : "low",
    method: "bytecode selector scan + owner() + EIP-1967/1822 slots, read on-chain",
    source: "onchain contract scan",
  };
}
