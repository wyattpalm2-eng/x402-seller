/**
 * scoreboard-snapshot.mts: measure the x402 seller scoreboard and write data/scoreboard.json.
 * Run by .github/workflows/scoreboard-snapshot.yml every 12h (takes ~20 minutes of public-RPC reads).
 *   PAY_TO=0x72B9... npx tsx scripts/scoreboard-snapshot.mts
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildIndexNow } from "../src/trust.js";
import { measure, boardToJson } from "../src/scoreboard.js";

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "scoreboard.json");
const t0 = Date.now();
const idx = await buildIndexNow();
if (!idx) { console.error("directory index did not build"); process.exit(1); }
console.log(`index: ${idx.sellers.size} sellers in ${Math.round((Date.now() - t0) / 1000)}s`);
await measure();
const j = boardToJson();
if (!j) { console.error("measurement failed"); process.exit(1); }
const active = Object.values(j.stats).filter((a) => a[0] > 0 || a[4]).length;
if (active < 50) { console.error(`only ${active} sellers with payments; refusing to overwrite with a bad read`); process.exit(1); }
fs.writeFileSync(OUT, JSON.stringify(j) + "\n");
console.log(`wrote ${Object.keys(j.stats).length} sellers (${active} with payments) in ${Math.round((Date.now() - t0) / 1000)}s`);
process.exit(0);
