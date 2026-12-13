import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { ApiError } from "../errors.js";

export interface TurnstileConfig {
  siteKey: string;
  secret: string;
  origin: string;
}

const action = "flick_link";

export async function checkTurnstile(cfg: TurnstileConfig, proof: unknown, request = fetch): Promise<void> {
  if (proof === undefined) throw new ApiError(403, "turnstile_required", "Complete the verification to continue.");
  const invalid = () => new ApiError(403, "turnstile_invalid", "Verification expired or failed. Try again.");
  if (typeof proof !== "string" || !proof || proof.length > 2048) throw invalid();
  let data: { success?: unknown; action?: unknown; hostname?: unknown };
  try {
    const res = await request("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: new URLSearchParams({ secret: cfg.secret, response: proof }),
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) throw new Error();
    data = await res.json() as typeof data;
  } catch {
    throw new ApiError(503, "turnstile_unavailable", "Verification is unavailable. Please try again.");
  }
  if (data?.success !== true || data.action !== action || data.hostname !== new URL(cfg.origin).hostname) throw invalid();
}

// Serve the widget on the API origin. The frame never receives a bind URL,
// wallet address or any other application data from its parent.
export function registerWidget(app: FastifyInstance, cfg: TurnstileConfig, webOrigin: string): void {
  app.get("/api/link/verify", async (req, reply) => {
    if (req.host !== new URL(cfg.origin).host) return reply.code(404).send();
    const nonce = randomBytes(18).toString("base64");
    reply.removeHeader("x-frame-options");
    reply.header("Cache-Control", "no-store");
    reply.header("Content-Security-Policy", [
      "default-src 'none'", "base-uri 'none'", "form-action 'none'",
      "frame-ancestors " + webOrigin, "frame-src https://challenges.cloudflare.com",
      "script-src 'nonce-" + nonce + "' https://challenges.cloudflare.com",
      "style-src 'unsafe-inline'", "connect-src https://challenges.cloudflare.com",
    ].join("; "));
    return reply.type("text/html; charset=utf-8").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<title>Verify your request</title><style>body{margin:0}</style></head>
<body><div id="challenge"></div>
<script nonce="${nonce}">
const send = proof => parent.postMessage({type:"flick-turnstile", proof}, ${JSON.stringify(webOrigin)});
window.ready = () => turnstile.render("#challenge", {
  sitekey: ${JSON.stringify(cfg.siteKey)}, action: "${action}", language: "en",
  size: innerWidth < 305 ? "compact" : "flexible",
  appearance: "interaction-only", "before-interactive-callback": () => send("interactive"),
  callback: send, "expired-callback": () => send(null),
  "error-callback": () => { send(null); return true; }
});
</script>
<script nonce="${nonce}" src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=ready&amp;render=explicit" defer></script>
</body></html>`);
  });
}
