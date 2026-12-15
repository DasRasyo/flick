import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalAttester, LinkMonitor } from "../src/attester.js";
import { LinkCheck } from "../src/bot/link-check.js";
import { BotCore } from "../src/bot/core.js";
import { loadConfig } from "../src/config.js";
import { checkOnlineKey } from "../src/chain/online-key.js";
import { checkTurnstile, registerWidget } from "../src/http/turnstile.js";
import { signerApp } from "../src/signer-ipc.js";
import { silentLogger } from "../src/log.js";
import Fastify from "fastify";
import helmet from "@fastify/helmet";
import { makeCore, SECRET, WEB } from "./helpers.js";
import { ADDR_BOB, ADDR_ALICE } from "./fakes.js";

const cfg = loadConfig({ BIND_SECRET: SECRET });
const widget = { siteKey: "site-key", secret: "private-key", origin: "https://api.example" };
const publicEnv = {
  CHAIN_ID: "onyx-1", REALM_PATH: "gno.land/r/example/flick", RPC_URL: "https://rpc.example", WEB_URL: WEB,
  GNOKEY_PASSWORD: "test", ATTESTER_SOCKET: "/run/flick/signer.sock",
  TURNSTILE_SITE_KEY: widget.siteKey, TURNSTILE_ORIGIN: widget.origin,
};
const opened: ReturnType<typeof makeCore>[] = [];
function setup() {
  const env = makeCore();
  opened.push(env);
  let balance = 10_000_000n;
  const now = () => env.clock.t;
  const db = env.store.db;
  const service = () => new LocalAttester(db, cfg, env.tx, async () => balance, now);
  const signer = service();
  const check = new LinkCheck(db, cfg, now);
  const guard = { service: signer, check, configured: true, turnstile: false, refresh: () => {} };
  const core = new BotCore(env.store, env.chain, env.tx, env.tokens, {
    chainId: "dev", webUrl: WEB, intentTtlSec: 900, bindTokenTtlSec: 600, now, linkGuard: guard,
  });
  const issue = (handle: string) => env.tokens!.issue(handle, now() / 1000);
  return { ...env, core, db, check, issue, service, signer, guard, now, setBalance: (n: bigint) => { balance = n; } };
}
afterEach(() => {
  for (const env of opened.splice(0)) env.store.close();
  vi.restoreAllMocks();
});
const input = { handle: "discord:12", address: ADDR_BOB };
const min = 60_000;

describe("Turnstile", () => {
  it("requires a separate public origin, private signer and reachable alert configuration", () => {
    const api = { ...publicEnv, BIND_SECRET: SECRET, BIND_ALERT_TO: "telegram:99", TELEGRAM_TOKEN: "test" };
    expect(loadConfig(api).linkingConfigured).toBe(true);
    for (const name of ["ATTESTER_SOCKET", "BIND_ALERT_TO"]) {
      expect(loadConfig({ ...api, [name]: "" }).linkingConfigured).toBe(false);
    }
    expect(loadConfig({ ...api, TURNSTILE_SITE_KEY: "", TURNSTILE_ORIGIN: "" }).linkingConfigured).toBe(false);
    expect(() => loadConfig({ ...api, TURNSTILE_ORIGIN: WEB })).toThrow(/separate/);
    expect(() => loadConfig({ ...api, TURNSTILE_SECRET_KEY: "test" })).toThrow(/signer only/);
    expect(() => loadConfig(api, "signer")).toThrow(/own environment/);
    expect(() => loadConfig(publicEnv, "signer")).toThrow(/TURNSTILE_SECRET_KEY/);
    expect(() => loadConfig({ ...publicEnv, TURNSTILE_SITE_KEY: "", TURNSTILE_ORIGIN: "" }, "signer")).toThrow(/Turnstile/);
    expect(loadConfig({ ...publicEnv, TURNSTILE_SECRET_KEY: widget.secret }, "signer").turnstile).toEqual(widget);
  });

  it("isolates the widget with a restricted parent and no secret", async () => {
    const app = Fastify();
    await app.register(helmet, { contentSecurityPolicy: false });
    registerWidget(app, widget, WEB);
    const res = await app.inject({ url: "/api/link/verify", headers: {host: "api.example"} });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-security-policy"]).toContain("frame-ancestors " + WEB);
    expect(res.headers["x-frame-options"]).toBeUndefined();
    expect(res.body).toContain("interaction-only");
    expect(res.body).not.toContain(widget.secret);
    expect((await app.inject({ url: "/api/link/verify" })).statusCode).toBe(404);
    await app.close();
  });

  it("checks action, hostname, single-use result and provider errors on the server", async () => {
    const valid = { success: true, action: "flick_link", hostname: "api.example" };
    const request = vi.fn<typeof fetch>();
    for (const token of [undefined, "", "x".repeat(2049)]) await expect(checkTurnstile(widget, token, request)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    for (const data of [{ success: false }, { ...valid, hostname: "else.example" }, { ...valid, action: "other" }]) {
      request.mockResolvedValueOnce(Response.json(data));
      await expect(checkTurnstile(widget, "proof", request)).rejects.toMatchObject({ code: "turnstile_invalid" });
    }
    request.mockRejectedValueOnce(new Error("offline"));
    await expect(checkTurnstile(widget, "proof", request)).rejects.toMatchObject({ code: "turnstile_unavailable" });
    request.mockResolvedValueOnce(Response.json(valid));
    await expect(checkTurnstile(widget, "proof", request)).resolves.toBeUndefined();
  });
});

describe("new account traffic", () => {
  it("does not count repeated visits as new people, including after a restart", async () => {
    const { issue, check, db, now } = setup();
    const dm = vi.fn(async () => true);
    for (let i = 0; i < 7; i++) await check.confirm(issue("telegram:1").payload, "client", ADDR_BOB, undefined, dm);
    for (const n of [2,3]) await check.confirm(issue("telegram:"+n).payload, "client"+n, ADDR_BOB, undefined, dm);
    expect(dm).not.toHaveBeenCalled();
    const restarted = new LinkCheck(db, cfg, now);
    await expect(restarted.confirm(issue("telegram:4").payload, "else", ADDR_BOB, undefined, dm)).rejects.toMatchObject({ code: "link_code_required" });
    const records = JSON.stringify(db.prepare("SELECT * FROM link_activity").all());
    for (const value of ["client", "telegram:1", ADDR_BOB]) expect(records).not.toContain(value);
  });

  it("checks distinct accounts on shared IPs, remembers one code and expires the window", async () => {
    const { issue, check, clock, db } = setup();
    const dm = vi.fn(async (_who: string, _msg: string) => true);
    for (let i = 1; i <= 5; i++) await check.confirm(issue("discord:"+i).payload, "a", "wallet"+i, undefined, dm);
    const user = issue("discord:6").payload;
    const attempt = (code?: string) => check.confirm(user, "a", ADDR_ALICE, code, dm);
    await expect(attempt()).rejects.toMatchObject({ code: "link_code_required" });
    await expect(attempt()).rejects.toMatchObject({ code: "link_code_required" });
    expect(dm).toHaveBeenCalledTimes(1);
    const digits = dm.mock.calls[0]![1].match(/\d{6}/)![0];
    await expect(attempt("bad")).rejects.toMatchObject({ code: "link_code_wrong" });
    await expect(attempt(digits)).resolves.toBeUndefined();
    await expect(attempt(digits)).rejects.toMatchObject({ code: "link_code_expired" });
    clock.t += 10 * min;
    check.prune();
    expect(db.prepare("SELECT * FROM link_activity").all()).toHaveLength(0);
  });

  it("limits attempts, applies expiry and never proceeds if a private code cannot be delivered", async () => {
    const { issue, db, now, clock } = setup();
    const check = new LinkCheck(db, { ...cfg, bindWalletAccounts: 1 }, now);
    const a = issue("discord:10").payload;
    const b = issue("discord:11").payload;
    const dm = async () => true;
    await check.confirm(a, "a", ADDR_BOB, undefined, dm);
    await expect(check.confirm(b, "b", ADDR_BOB, undefined, async () => false)).rejects.toMatchObject({ code: "link_code_unreachable" });
    const attempt = (code?: string) => check.confirm(b, "b", ADDR_BOB, code, dm);
    await expect(attempt()).rejects.toMatchObject({ code: "link_code_wait" });
    clock.t += min;
    await expect(attempt()).rejects.toMatchObject({ code: "link_code_required" });
    for (let i = 1; i <= 5; i++) await expect(attempt("bad")).rejects.toMatchObject({ code: i === 5 ? "link_code_expired" : "link_code_wrong" });
    clock.t += 3 * min;
    await expect(attempt("123456")).rejects.toMatchObject({ code: "link_code_expired" });
  });
});

describe("isolated signing and budget", () => {
  it("never sends without successful site verification and keeps the original link usable", async () => {
    const { issue, guard, core, db, tx, now } = setup();
    guard.turnstile = true;
    guard.service = new LocalAttester(db, { ...cfg, turnstile: widget }, tx, async () => 10_000_000n, now);
    const body = { token: issue(input.handle).token, address: input.address };
    await expect(core.link(body, "client")).rejects.toMatchObject({ code: "turnstile_required" });
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ success: false }));
    await expect(core.link({ ...body, proof: "a" }, "client")).rejects.toMatchObject({ code: "turnstile_invalid" });
    expect(tx.calls).toHaveLength(0);
    request.mockResolvedValueOnce(Response.json({ success: true, hostname: "api.example", action: "flick_link" }));
    await expect(core.link({ ...body, proof: "b" }, "client")).resolves.toMatchObject({ delivered: 0 });
    expect(tx.calls.filter(c => c.kind === "send")).toHaveLength(1);
  });

  it("blocks a rapid drain across restarts, resumes after cooldown and respects the reserve", async () => {
    const { signer, service, setBalance, clock, tx } = setup();
    await signer.status();
    clock.t += min;
    setBalance(8_000_000n);
    await expect(signer.bind(input)).rejects.toMatchObject({ code: "link_paused" });
    clock.t += 11 * min;
    expect((await service().status()).state).toBe("rapid_drop");
    expect(tx.calls).toHaveLength(0);
    clock.t += 4 * min;
    await expect(signer.bind(input)).resolves.toHaveProperty("txHash");
    setBalance(999_999n);
    expect((await signer.status()).state).toBe("low_balance");
    clock.t += 20 * min;
    await expect(signer.bind(input)).rejects.toMatchObject({ code: "link_paused" });
    setBalance(10_000_000n);
    expect((await signer.status()).state).toBe("ready");
  });

  it("keeps same-address retries working even during a pause and blocks unknown balances", async () => {
    const { core, issue, chain, guard, db, tx } = setup();
    guard.service = new LocalAttester(db, cfg, tx, async () => { throw new Error(); });
    const body = { token: issue(input.handle).token, address: input.address };
    await expect(core.link(body, "client")).rejects.toMatchObject({ code: "link_paused" });
    chain.bindings.set(input.handle, input.address);
    await expect(core.link(body, "client")).resolves.toMatchObject({ alreadyLinked: true });
    expect(tx.calls).toHaveLength(0);
  });

  it("sends one operator alert per transition with retries, without user data", async () => {
    const { db, signer, now, setBalance, clock } = setup();
    const dm = vi.fn(async (_text: string) => true).mockResolvedValueOnce(false);
    const monitor = new LinkMonitor(db, signer, silentLogger, dm, "dev", now);
    await monitor.poll();
    expect(dm).not.toHaveBeenCalled();
    setBalance(7_000_000n);
    await monitor.poll();
    await monitor.poll();
    expect(dm).toHaveBeenCalledTimes(1);
    clock.t += min;
    await monitor.poll();
    expect(dm).toHaveBeenCalledTimes(2);
    expect(dm.mock.calls[1]![0]).toContain("rapid balance drop");
    clock.t += 15 * min;
    await monitor.poll();
    expect(dm).toHaveBeenCalledTimes(3);
    expect(dm.mock.calls[2]![0]).toContain("resumed");
  });

  it("distinguishes an unreachable signer from an unknown balance without forwarding errors or addresses", async () => {
    const { db, now, signer, setBalance } = setup();
    const dm = vi.fn(async (_text: string) => true);
    const monitor = new LinkMonitor(db, signer, silentLogger, dm, "onyx-1", now);
    vi.spyOn(signer, "status").mockRejectedValueOnce(new Error("private diagnostic"));
    await monitor.poll();
    const outage = dm.mock.calls[0]![0];
    expect(outage).toContain("New account linking paused");
    expect(outage).toMatch(/Flick · onyx-1 · \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC/);
    expect(outage).toContain("couldn’t get a status response");
    expect(outage).toContain("Attester balance unavailable");
    expect(outage).toContain("Check the signer container");
    expect(outage).not.toContain("private diagnostic");
    await monitor.poll();
    expect(dm.mock.calls[1]![0]).toContain("Attester balance · 10 GNOT");
    expect(dm.mock.calls[1]![0]).toContain("No action needed");
    vi.mocked(signer.status).mockResolvedValueOnce({ state: "unavailable", address: ADDR_BOB, balance: null });
    await monitor.poll();
    expect(dm.mock.calls[2]![0]).toContain("wallet setup and RPC");
    setBalance(123_456n);
    await monitor.poll();
    expect(dm.mock.calls[3]![0]).toContain("below the reserve");
    expect(dm.mock.calls[3]![0]).toContain("0.123456 GNOT");
    vi.mocked(signer.status).mockResolvedValueOnce({ state: "not_configured", address: null, balance: null });
    await monitor.poll();
    expect(dm.mock.calls[4]![0]).toContain("Turnstile");
    for (const [message] of dm.mock.calls) {
      expect(message).not.toContain(ADDR_BOB);
      expect(message).not.toContain(input.handle);
      expect(message.length).toBeLessThan(500);
    }
  });

  it("enforces one operation on a fixed network with no concurrent spends", async () => {
    const { signer, tx, setBalance } = setup();
    tx.onSend = () => setBalance(7_000_000n);
    const results = await Promise.allSettled([signer.bind(input), signer.bind(input)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results[1]).toMatchObject({ status: "rejected", reason: { code: "link_paused" } });
    const app = signerApp(setup().signer, "dev/realm");
    const headers = { "x-flick-network": "dev/realm" };
    expect((await app.inject({url: "/status"})).statusCode).toBe(503);
    expect((await app.inject({url: "/status", headers})).json().state).toBe("ready");
    expect((await app.inject({method:"POST", url:"/bind", headers, payload: input})).statusCode).toBe(200);
    expect(tx.calls.every(c => c.func === "Bind" && c.role === "attester")).toBe(true);
    await app.close();
  });

  it("limits traffic notifications independently from budget alarms", async () => {
    const { db, signer, clock, now } = setup();
    const dm = vi.fn(async (_text: string) => true);
    const monitor = new LinkMonitor(db, signer, silentLogger, dm, "dev", now);
    monitor.trafficNotice();
    monitor.trafficNotice();
    expect(dm).toHaveBeenCalledTimes(1);
    expect(dm.mock.calls[0]![0]).toContain("Extra verification requested");
    expect(dm.mock.calls[0]![0]).toContain("does not pause linking");
    clock.t += 10 * min;
    monitor.trafficNotice();
    expect(dm).toHaveBeenCalledTimes(2);
  });

  it("requires the administrator to be separate from online keys", async () => {
    const { chain } = setup();
    const client = { isolatedAddress: async () => (await chain.config()).admin };
    await expect(checkOnlineKey(client, chain, "attester")).rejects.toThrow(/administrator/);
  });
});
