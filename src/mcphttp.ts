/**
 * mcphttp.ts — a REMOTE MCP server (Streamable HTTP) mounted at /mcp.
 *
 * This makes x402-seller directly usable inside Claude / Cursor / any MCP host
 * WITHOUT the user cloning the repo — and, crucially, it's publishable to the
 * official MCP Registry as a REMOTE server (no npm package needed), which
 * PulseMCP / Glama / mcp.so all ingest. That's a free discovery channel.
 *
 * It exposes a FREE taste of the product: a global daily demo budget on the
 * analysis tools (so we don't give away unlimited paid data), plus the always-
 * free track record and catalog. Agents that like it integrate the paid HTTP
 * API (or pass a wallet) for unlimited use.
 *
 * Stateless transport: a fresh server + transport per request (no session
 * state), which is the simplest robust pattern for request/response tools.
 */
import type { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { vetToken, tokenVerdict, PRICE_VET, PRICE_VERDICT } from "./composites.js";
import { launchRadar, PRICE_ALPHA } from "./alpha.js";
import { safetyReport, PRICE_SAFETY } from "./safety.js";
import { PRICE_LIQUIDITY } from "./history.js";
import { trackRecordSummary } from "./record.js";
import { washReport } from "./wash.js";
import { screenTokens } from "./screen.js";
import { bumpTool } from "./demand.js";

const CHAINS = ["base", "eth", "bsc", "polygon", "arbitrum", "optimism", "solana"] as const;
const BASE_URL = (process.env.PUBLIC_BASE_URL || "https://x402-seller-m8nx.onrender.com").replace(/\/+$/, "");

// Shared daily demo budget across the analysis tools, so the free remote server
// can't be used to farm unlimited paid data. Paid HTTP API has no such cap.
const DEMO_DAILY = Number(process.env.MCP_DEMO_DAILY || 400);
let _day = "";
let _used = 0;
function demoAllowed(): boolean {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== _day) { _day = today; _used = 0; }
  if (_used >= DEMO_DAILY) return false;
  _used++;
  return true;
}
const overBudget = () => ({
  content: [{ type: "text" as const, text: JSON.stringify({ error: "demo_budget_exhausted", note: `Free MCP demo budget is used up for today. The paid HTTP API has no limits — call ${BASE_URL}/vet etc. with an x402 client, or add a funded wallet.`, paid_api: BASE_URL }) }],
});
// Every tool invocation feeds the real-demand signal (/demand) — which tools do
// actual MCP clients reach for? That's the crew's build compass.
function demoAllowedFor(tool: string): boolean {
  bumpTool(tool);
  return demoAllowed();
}
const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data) }] });

function buildServer(): McpServer {
  const server = new McpServer({ name: "x402-seller", version: "1.4.0" });

  // Tool set rewritten 2026-12-01 after Glama's tool-definition review scored it B (3.3/5): three
  // token tools that read as interchangeable, inconsistent names, an off-topic weather tool, two
  // overlapping track-record tools, and no fake-volume or batch tool. Every name is now verb_noun and
  // every description says when to use it INSTEAD of its neighbours.
  const tokenArgs = {
    chain: z.enum(CHAINS).default("base").describe("Chain the token is on. Default base."),
    address: z.string().min(32).max(64).describe("Token contract address (0x… on EVM) or Solana mint address."),
  };

  server.tool(
    "get_token_verdict",
    "START HERE before buying or swapping into a token. Returns one letter grade (A = no flags, B = soft flag or partial data, C = caution on an established token, D = caution on a fresh launch, F = avoid), a one-sentence reason, the top 3 reasons, can_sell from a live sell simulation, sell tax, price and liquidity, and for fresh launches the measured 6h rug rate of tokens scored like it. Use vet_token only if you need the full evidence; use get_contract_risk only to inspect raw contract flags. EVM chains and Solana. Free demo (shared daily budget); unlimited at /verdict ($0.01, x402).",
    tokenArgs,
    async ({ chain, address }) => {
      if (!demoAllowedFor("get_token_verdict")) return overBudget();
      const data = await tokenVerdict(String(chain).toLowerCase(), String(address)).catch(() => null);
      return data == null ? ok({ error: "not_found", detail: "no market or contract data for that token on that chain" }) : ok(data);
    },
  );

  server.tool(
    "vet_token",
    "The full evidence behind a token verdict, for when get_token_verdict's grade is not enough: every reason, the contract security report, live buy/sell simulation, liquidity-drain trend from our own pool history, wash-trading check, market data, the calibrated 6h rug probability and our measured hit rate at that confidence. Returns clear / caution / avoid. Slower and larger than get_token_verdict. EVM chains and Solana. Free demo (shared daily budget); unlimited at /vet ($0.02, x402).",
    tokenArgs,
    async ({ chain, address }) => {
      if (!demoAllowedFor("vet_token")) return overBudget();
      const data = await vetToken(String(chain).toLowerCase(), String(address)).catch(() => null);
      return data == null ? ok({ error: "not_found", detail: "no market or contract data for that token on that chain" }) : ok(data);
    },
  );

  server.tool(
    "get_contract_risk",
    "Contract-level only: the raw security report for one token with no market verdict on top. Static analysis flags (mint, proxy, owner powers, blacklist, LP lock), live honeypot simulation with buy/sell tax, a 0-100 risk score and a flag when the static and simulated checks disagree. Use this to inspect WHY a contract is risky; for a buy/no-buy answer use get_token_verdict. EVM chains and Solana. Free demo (shared daily budget); unlimited at /onchain/safety (x402).",
    tokenArgs,
    async ({ chain, address }) => {
      if (!demoAllowedFor("get_contract_risk")) return overBudget();
      const data = await safetyReport(String(chain).toLowerCase(), String(address)).catch(() => null);
      return data == null ? ok({ error: "not_found", detail: "no contract data for that token on that chain" }) : ok(data);
    },
  );

  server.tool(
    "check_volume_authenticity",
    "Is this token's trading volume real or wash traded? Reads the token's recent DEX swaps on-chain and reports a likely_wash / suspicious / organic verdict with a wash score, distinct traders, self-trade and round-trip share. Use when a token's volume looks too good relative to its liquidity. Base and Ethereum only. Free demo (shared daily budget); unlimited at /token/wash/{address} (x402).",
    { chain: z.enum(["base", "eth"]).default("base").describe("base or eth"), address: z.string().regex(/^0x[a-fA-F0-9]{40}$/).describe("Token contract address (0x…).") },
    async ({ chain, address }) => {
      if (!demoAllowedFor("check_volume_authenticity")) return overBudget();
      const data = await washReport(chain as any, String(address)).catch(() => null);
      return data == null ? ok({ error: "not_found", detail: "no readable DEX pool or recent swaps for that token" }) : ok(data);
    },
  );

  server.tool(
    "screen_tokens",
    "Batch safety screen: up to 8 token addresses on one EVM chain in a single call, each with an ok / warning / danger contract verdict, risk score and top red flag, plus a summary count (clear / caution / avoid). Use to filter a watchlist or a list of new launches; then call get_token_verdict on the survivors. EVM chains only. Free demo (shared daily budget); unlimited at /screen (x402).",
    {
      chain: z.enum(["base", "eth", "bsc", "polygon", "arbitrum", "optimism"]).default("base").describe("EVM chain. Default base."),
      addresses: z.array(z.string().regex(/^0x[a-fA-F0-9]{40}$/)).min(1).max(8).describe("1 to 8 token contract addresses."),
    },
    async ({ chain, addresses }) => {
      if (!demoAllowedFor("screen_tokens")) return overBudget();
      const data = await screenTokens(String(chain), addresses.map(String)).catch(() => null);
      return data == null ? ok({ error: "upstream_unavailable", detail: "security sources are busy; try again shortly" }) : ok(data);
    },
  );

  server.tool(
    "find_new_launches",
    "Discover tokens that just launched AND rug-screen them in one call: fresh DEX pools on one chain, deepest liquidity first, each with a rug verdict (a clean contract with unlocked LP is caution, not clear: most fresh rugs are liquidity pulls). Use to find candidates; then call get_token_verdict on one before buying. An empty window is a normal result, not an error. Free demo (shared daily budget); unlimited at /alpha/launches (x402).",
    { chain: z.enum(CHAINS).default("base").describe("Chain to scan for launches. Default base.") },
    async ({ chain }) => {
      if (!demoAllowedFor("find_new_launches")) return overBudget();
      const ch = String(chain).toLowerCase();
      const data = await launchRadar(ch).catch(() => null);
      if (data != null) return ok(data);
      // An empty launch window is not an error; say so, and point at a chain that has launches.
      const alt = ch === "base" ? "eth" : "base";
      const altHas = await launchRadar(alt).then((d) => d != null).catch(() => false);
      return ok({
        result: "empty",
        chain: ch,
        detail: `No pools launched on ${ch} inside the freshness window. This is a normal empty result, not a failure: launch activity is bursty.`,
        retry: "Safe to retry in a few minutes; the window moves continuously.",
        suggestion: altHas ? `${alt} has fresh launches right now; retry with chain=${alt}.` : `${alt} is also quiet, so this is a market-wide lull.`,
      });
    },
  );

  server.tool(
    "get_market_regime",
    "Is the crypto market risk-on or risk-off right now? One answer built from BTC, ETH and SOL price moves, perp funding, market breadth and fear/greed, each with its reason. Use before deciding whether to trade at all. For the list of individual gainers and losers use get_top_movers instead. Free demo (shared daily budget); unlimited at /pulse ($0.003, x402).",
    {},
    async () => {
      if (!demoAllowedFor("get_market_regime")) return overBudget();
      const { marketPulse } = await import("./batch.js");
      const data = await marketPulse().catch(() => null);
      return data == null ? ok({ error: "upstream_unavailable", detail: "market sources are busy; try again shortly" }) : ok(data);
    },
  );

  server.tool(
    "get_top_movers",
    "The biggest 24h gainers and losers among coins with at least $2M of 24h volume (so no thin-pair pumps), each with where it sits in its day range. Use to find momentum candidates. For the overall risk-on/off call use get_market_regime instead. Free demo (shared daily budget); unlimited at /movers ($0.003, x402).",
    { limit: z.number().int().min(1).max(10).default(5).describe("How many gainers and losers to return, 1-10. Default 5.") },
    async ({ limit }) => {
      if (!demoAllowedFor("get_top_movers")) return overBudget();
      const { marketMovers } = await import("./batch.js");
      const data = await marketMovers(Number(limit)).catch(() => null);
      return data == null ? ok({ error: "upstream_unavailable", detail: "market source is busy; try again shortly" }) : ok(data);
    },
  );

  server.tool(
    "get_track_record",
    "How accurate is this service? Free, always. The rug scorer graded in public against what actually happened to each token 6 hours later (hits and misses, out-of-time test results, the rate at which tokens it said to avoid really rugged), plus the self-graded market-call and weather ledgers. Use to decide how much to trust get_token_verdict. Ledgers are git-snapshotted so verdicts cannot be rewritten afterwards.",
    {},
    async () => {
      bumpTool("get_track_record");
      const { truthWeatherSummary } = await import("./truth.js");
      const { truthSignalSummary } = await import("./truth-signal.js");
      return ok({
        rug_scorer: trackRecordSummary(),
        model: `${BASE_URL}/model`,
        market_calls: truthSignalSummary(),
        weather: truthWeatherSummary(),
        human_pages: { receipts: `${BASE_URL}/accuracy`, raw_rows: `${BASE_URL}/track-record/raw` },
      });
    },
  );

  server.tool(
    "get_catalog",
    "Free: every paid HTTP endpoint behind these tools, with its price and how to pay. The HTTP API needs no signup or API key: pay per call in USDC on Base, Polygon or Arbitrum via x402. Use when the free demo budget runs out or you want unlimited calls.",
    {},
    async () =>
      ok({
        service: "x402-seller: rug check, honeypot check and token safety grade for trading bots",
        base_url: BASE_URL,
        keyless: "no signup, no API key; pay per call in USDC on Base, Polygon or Arbitrum via x402",
        // Prices are read from the price constants, never retyped, so the catalog cannot drift from
        // what the paywall charges.
        endpoints: {
          [`GET /verdict`]: `${PRICE_VERDICT}: grade A-F + one line (same as /rug-check, /honeypot-check, /token-safety, /scam-check, /token-verdict)`,
          [`GET /vet`]: `${PRICE_VET}: full token go/no-go with the calibrated 6h rug model`,
          [`GET /onchain/safety`]: `${PRICE_SAFETY}: contract security report + live sell simulation`,
          [`GET /alpha/launches`]: `${PRICE_ALPHA}: new launches, rug-screened`,
          [`GET /onchain/liquidity`]: `${PRICE_LIQUIDITY}: liquidity-drain detector`,
        },
        model: `${BASE_URL}/model`,
        discovery: { catalog: `${BASE_URL}/catalog`, llms: `${BASE_URL}/llms.txt`, openapi: `${BASE_URL}/openapi.json` },
      }),
  );

  return server;
}

/** Express handler for POST /mcp (Streamable HTTP, stateless). */
export async function handleMcp(req: Request, res: Response): Promise<void> {
  try {
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err: any) {
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "internal error" }, id: null });
    }
  }
}

/** Stateless server: GET (server-initiated SSE) and DELETE (session end) are N/A. */
export function mcpMethodNotAllowed(_req: Request, res: Response): void {
  res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed — this MCP server is stateless; use POST /mcp." }, id: null });
}
