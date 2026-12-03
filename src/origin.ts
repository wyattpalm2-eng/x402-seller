/**
 * origin.ts: the public address buyers and directories should use.
 *
 * Public traffic goes through the Cloudflare Worker (edge/worker.js), not straight to Render:
 * Render's own edge answers bursts of bot traffic with 429 challenges. Everything we advertise
 * (OpenAPI servers, x402 resource URLs, listings, MCP, dashboard links) uses this address.
 * PUBLIC_BASE_URL stays the Render address: the keepalive pings the server itself through it.
 */
export const ADVERTISED_ORIGIN = (process.env.ADVERTISED_BASE_URL?.trim() || "https://x402-seller.sweetteacleaning.workers.dev").replace(/\/+$/, "");
