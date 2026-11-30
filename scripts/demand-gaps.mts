/**
 * demand-gaps.mts: where do repeat buyers spend, and where is supply thin?
 *   npx tsx scripts/demand-gaps.mts   (needs data/scoreboard.json; builds the directory index, ~3 min)
 *
 * For every niche: 48h USDC, repeat buyers, how many sellers actually earn, the price those earners
 * charge, and the top earners' sample endpoints. A niche with real repeat money and few earners is
 * a gap worth building into.
 */
import fs from "node:fs";
import { buildIndexNow } from "../src/trust.js";

const NICHES: [string, RegExp][] = [
  ["ai_models", /\bllm|gpt|claude|gemini|openai|anthropic|chat completion|inference|ai model|text generation|embedding/],
  ["image_video_audio", /image gen|generate (an )?image|text.to.(image|video|speech)|\btts\b|speech.to.text|transcri|video|audio|voice/],
  ["web_search_scrape", /web search|search the web|serp|google search|scrape|crawl|extract (text|content)|markdown|fetch (a )?url|screenshot/],
  ["people_company_data", /enrich|people|person|company|linkedin|lead|email (lookup|finder|verif)|contact|kyb|business data/],
  ["security_trust", /rug|honeypot|scam|phishing|malicious|risk score|security|audit|trust|reputation|sanction|fraud/],
  ["wallet_onchain", /wallet|portfolio|balance|transactions?|on-?chain|holders?|whale|smart money/],
  ["crypto_prices", /price|ohlc|candle|market cap|token data|dex|swap quote|liquidity/],
  ["finance_stocks", /stock|equity|ticker|sec filing|earnings|forex|fx rate|etf/],
  ["weather_geo", /weather|forecast|geocod|maps?\b|location|ip lookup/],
  ["documents_files", /pdf|ocr|document|convert|file|translate/],
  ["social_news", /twitter|\bx\.com|tweet|reddit|news|social|sentiment|farcaster/],
];
const nicheOf = (text: string) => NICHES.find(([, re]) => re.test(text.toLowerCase()))?.[0] ?? "other";

const board = JSON.parse(fs.readFileSync("data/scoreboard.json", "utf8"));
const idx = await buildIndexNow();
if (!idx) throw new Error("index did not build");

type Row = { pay: string; host: string; usdc: number; buyers: number; repeat: number; payments: number; price: number | null; niche: string; samples: string[] };
const rows: Row[] = [];
for (const [pay, s] of idx.sellers) {
  const a = board.stats[pay];
  if (!a || !(a[0] > 0)) continue;
  const prices = [...s.prices].sort((x, y) => x - y);
  rows.push({
    pay, host: [...s.hosts][0], payments: a[0], usdc: a[1], buyers: a[2], repeat: a[3],
    price: prices.length ? prices[Math.floor(prices.length / 2)] : null,
    niche: nicheOf(s.text), samples: s.samples.slice(0, 3).map((r) => `$${r.price ?? "?"} ${r.url.slice(0, 90)} — ${r.desc.slice(0, 90)}`),
  });
}
const by = new Map<string, Row[]>();
for (const r of rows) (by.get(r.niche) ?? by.set(r.niche, []).get(r.niche)!).push(r);
const out = [...by.entries()].map(([niche, rs]) => {
  const earners = rs.filter((r) => r.repeat >= 3);
  const usdc = rs.reduce((a, r) => a + r.usdc, 0);
  const rep = rs.reduce((a, r) => a + r.repeat, 0);
  const ps = earners.map((r) => r.price).filter((x): x is number => x != null).sort((a, b) => a - b);
  return { niche, usdc_48h: +usdc.toFixed(2), repeat_buyers: rep, sellers_paid: rs.length, sellers_with_3plus_repeat: earners.length, median_price_of_earners: ps.length ? ps[Math.floor(ps.length / 2)] : null, top: rs.sort((a, b) => b.repeat - a.repeat || b.usdc - a.usdc).slice(0, 4) };
}).sort((a, b) => b.repeat_buyers - a.repeat_buyers);

for (const n of out) {
  console.log(`\n== ${n.niche}: $${n.usdc_48h}/48h, ${n.repeat_buyers} repeat buyers, ${n.sellers_paid} sellers paid, ${n.sellers_with_3plus_repeat} with 3+ repeat, earners' median price $${n.median_price_of_earners}`);
  for (const r of n.top) {
    console.log(`  ${r.host}  $${r.usdc}  ${r.payments} pays  ${r.buyers} buyers  ${r.repeat} repeat  median $${r.price}`);
    for (const s of r.samples) console.log(`      ${s}`);
  }
}
fs.writeFileSync("data/demand_gaps.json", JSON.stringify({ measured_at: board.measured_at, niches: out.map(({ top, ...n }) => ({ ...n, top: top.map(({ samples, ...t }) => ({ ...t, samples })) })) }, null, 1) + "\n");
process.exit(0);
