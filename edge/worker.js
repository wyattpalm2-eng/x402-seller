/**
 * edge/worker.js: the public front door for x402-seller, on Cloudflare Workers.
 *
 * Render's free plan sits behind a Cloudflare setup that answers bursts of bot traffic with
 * 429 challenges, which blocked directories (x402scan, 402index) and paying agents. This Worker
 * takes the public traffic instead and forwards every request unchanged to the Render server.
 * It sends X-Forwarded-Host so the server builds payment resource URLs and listings with this
 * Worker's address (the server accepts only this Worker's host there).
 *
 * A cron trigger pings /health every 10 minutes so the free Render instance never sleeps
 * (a cold start takes ~50 s, longer than most agents wait).
 */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = new URL(env.ORIGIN);
    const target = new URL(url.pathname + url.search, origin);
    const headers = new Headers(request.headers);
    headers.set("X-Forwarded-Host", url.host);
    headers.set("X-Forwarded-Proto", "https");
    const ip = request.headers.get("CF-Connecting-IP");
    if (ip) headers.set("X-Forwarded-For", ip);
    headers.delete("Host");
    const init = { method: request.method, headers, redirect: "manual" };
    if (request.method !== "GET" && request.method !== "HEAD") init.body = request.body;
    let res;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await fetch(target, init.body ? { ...init, body: attempt ? null : init.body } : init);
      // Render waking up, or a transient edge challenge: retry idempotent requests once or twice.
      if (![429, 502, 503, 504].includes(res.status) || init.body) break;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
    const out = new Response(res.body, res);
    out.headers.set("X-Edge", `upstream ${res.status}`);
    const loc = out.headers.get("Location");
    if (loc && loc.startsWith(origin.origin)) out.headers.set("Location", loc.replace(origin.origin, url.origin));
    return out;
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(fetch(new URL("/health", env.ORIGIN)).catch(() => {}));
  },
};
