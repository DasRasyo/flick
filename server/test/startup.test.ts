import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { KeyLookupError } from "../src/chain/gnokey.js";
import type { Role } from "../src/chain/types.js";
import { checkChainId, checkSigning, FundsMonitor, isExecutableFile, isSigningFailure, StartupChecks } from "../src/health.js";
import { silentLogger } from "../src/log.js";
import type { Logger } from "../src/log.js";
import { Relayer } from "../src/relayer.js";
import { claimMessage } from "../src/util/claim.js";
import { ADDR_BOB, ADDR_RELAYER, envelope, FakeChain, FakeTx } from "./fakes.js";

const REALM = "gno.land/r/test/flick";
const WRONG_PW = "unable to sign transaction: unable to sign transaction bytes, invalid account password";

describe("startup checks", () => {
  it("GNOKEY_PATH must be an executable file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flick-gnokey-"));
    const exe = path.join(dir, "gnokey");
    const plain = path.join(dir, "plain");
    fs.writeFileSync(exe, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(plain, "", { mode: 0o644 });
    expect(isExecutableFile(exe)).toBe(true);
    expect(isExecutableFile(plain)).toBe(false);
    expect(isExecutableFile(dir)).toBe(false);
    expect(isExecutableFile(path.join(dir, "missing"))).toBe(false);
    fs.rmSync(dir, { recursive: true });
  });

  it("recognizes gnokey's wrong-password output", () => {
    expect(isSigningFailure(WRONG_PW)).toBe(true);
    expect(isSigningFailure("no such link envelope")).toBe(false);
    expect(isSigningFailure("unable to call RPC method abci_query")).toBe(false);
  });

  it("signing check: realm refusal = ok, wrong password = failed, chain down = unknown", async () => {
    const tx = new FakeTx();
    tx.simulateError = () => "no such link envelope (already claimed, cancelled or refunded?)";
    expect(await checkSigning(tx, "relayer", ADDR_RELAYER)).toEqual({ status: "ok" });
    expect(tx.calls[0]).toMatchObject({ role: "relayer", func: "ClaimLink", args: ["0", ADDR_RELAYER, "00"], kind: "simulate" });
    // Only a dry run: nothing is ever broadcast.
    expect(tx.sends()).toHaveLength(0);

    const bad = new FakeTx();
    bad.simulateTransient = () => WRONG_PW;
    const r = await checkSigning(bad, "attester", ADDR_RELAYER);
    expect(r.status).toBe("failed");
    expect(r.reason).toMatch(/invalid account password/);

    const down = new FakeTx();
    down.simulateTransient = () => "unable to call RPC method abci_query, connection refused";
    expect((await checkSigning(down, "relayer", ADDR_RELAYER)).status).toBe("unknown");

    const hung = new FakeTx();
    hung.wait = () => new Promise(() => undefined);
    expect((await checkSigning(hung, "relayer", ADDR_RELAYER, 20)).status).toBe("unknown");
  });
});

describe("background startup checks (chain id, keys, signing)", () => {
  const rpcOf = (network: () => Promise<string>) => ({ network });
  const mk = (tx: FakeTx, network: () => Promise<string>, extra: { roles?: Role[]; production?: boolean } = {}) =>
    new StartupChecks({
      tx,
      rpc: rpcOf(network),
      chainId: "test5",
      roles: extra.roles ?? ["relayer", "attester"],
      production: extra.production ?? true,
      keyName: (r) => r,
      log: silentLogger,
      timeoutMs: 50,
    });
  const okTx = () => new FakeTx(); // dry runs pass (a realm refusal would count as ok too)

  it("checkChainId: match ok, mismatch failed, unreachable or hung unknown", async () => {
    expect(await checkChainId(rpcOf(async () => "test5"), "test5")).toEqual({ status: "ok", network: "test5" });
    expect(await checkChainId(rpcOf(async () => "dev"), "test5")).toEqual({ status: "failed", network: "dev" });
    expect((await checkChainId(rpcOf(async () => Promise.reject(new Error("rpc unreachable"))), "test5")).status).toBe("unknown");
    expect((await checkChainId(rpcOf(() => new Promise(() => undefined)), "test5", 20)).status).toBe("unknown");
  });

  it("a wrong CHAIN_ID is fatal even though every dry run passes", async () => {
    const tx = okTx();
    const r = await mk(tx, async () => "dev").run();
    expect(r).toMatchObject({ fatal: expect.stringMatching(/CHAIN_ID/), fields: { chainId: "test5", network: "dev" } });
  });

  it("an unreachable node is retried, then passes", async () => {
    let up = false;
    const c = mk(okTx(), async () => (up ? "test5" : Promise.reject(new Error("rpc unreachable"))));
    expect(await c.run()).toEqual({ done: false });
    up = true;
    expect(await c.run()).toEqual({ done: true });
  });

  it("a failed keybase lookup is inconclusive (retried), never fatal; a missing key on a public chain is fatal", async () => {
    const tx = okTx();
    let lookup: () => Promise<string | null> = () => Promise.reject(new KeyLookupError("resource temporarily unavailable"));
    tx.address = () => lookup();
    const c = mk(tx, async () => "test5");
    expect(await c.run()).toEqual({ done: false });
    lookup = async () => null;
    expect(await c.run()).toMatchObject({ fatal: expect.stringMatching(/key not found/), fields: { role: "relayer" } });
    // Off public chains a missing key is only a warning.
    expect(await mk(tx, async () => "test5", { production: false }).run()).toEqual({ done: true });
    // A hung lookup is cut by the timeout.
    lookup = () => new Promise(() => undefined);
    expect(await mk(tx, async () => "test5").run()).toEqual({ done: false });
  });

  it("wrong password is fatal; conclusive checks are not repeated; unneeded roles are not checked", async () => {
    const bad = okTx();
    bad.simulateTransient = () => WRONG_PW;
    expect(await mk(bad, async () => "test5").run()).toMatchObject({ fatal: expect.stringMatching(/GNOKEY_PASSWORD/) });

    // The attester's account is not on chain yet (unknown): only it is retried.
    const tx = okTx();
    tx.simulateTransient = (_f, args) => (args[1] === ADDR_RELAYER ? null : "account not found");
    const c = mk(tx, async () => "test5");
    expect(await c.run()).toEqual({ done: false });
    expect(tx.calls.map((x) => x.role)).toEqual(["relayer", "attester"]);
    await c.run();
    expect(tx.calls.map((x) => x.role)).toEqual(["relayer", "attester", "attester"]);

    // Without a bot the attester is not needed: an unfunded attester never keeps the checks open.
    const solo = okTx();
    solo.simulateTransient = (_f, args) => (args[1] === ADDR_RELAYER ? null : "account not found");
    expect(await mk(solo, async () => "test5", { roles: ["relayer"] }).run()).toEqual({ done: true });
    expect(solo.calls.map((x) => x.role)).toEqual(["relayer"]);
  });

  it("FundsMonitor: a failed key lookup is unknown, a missing key low", async () => {
    const tx = new FakeTx();
    tx.address = async (role) => {
      if (role === "relayer") throw new KeyLookupError("gnokey list failed");
      return null;
    };
    const f = await new FundsMonitor(tx, async () => 10_000_000n, 1n).funds();
    expect(f.unknown).toEqual(["relayer"]);
    expect(f.low).toEqual(["attester"]);
  });
});

describe("Relayer logging", () => {
  const capture = () => {
    const lines: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
    const mk = (): Logger => ({
      debug: (msg, fields) => lines.push({ level: "debug", msg, fields }),
      info: (msg, fields) => lines.push({ level: "info", msg, fields }),
      warn: (msg, fields) => lines.push({ level: "warn", msg, fields }),
      error: (msg, fields) => lines.push({ level: "error", msg, fields }),
      child: () => mk(),
    });
    return { lines, log: mk() };
  };

  it("warns about claim tx failures that are not realm refusals (truncated), not about refusals", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubHex = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url").toString("hex");
    const chain = new FakeChain();
    chain.envelopes.set(9, envelope({ id: 9, key: pubHex }));
    const { lines, log } = capture();
    const tx = new FakeTx();
    const relayer = new Relayer(chain, tx, "dev", REALM, { log });
    const sig = sign(null, Buffer.from(claimMessage("dev", REALM, 9, pubHex, ADDR_BOB)), privateKey).toString("hex");

    tx.simulateTransient = () => WRONG_PW + " " + "x".repeat(500);
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ code: "chain_unavailable" });
    const warn = lines.find((l) => l.msg === "claim tx failed");
    expect(warn?.level).toBe("warn");
    expect(String(warn?.fields?.reason)).toMatch(/invalid account password/);
    expect(String(warn?.fields?.reason).length).toBeLessThanOrEqual(300);
    expect(JSON.stringify(warn)).not.toContain(sig);

    lines.length = 0;
    tx.simulateTransient = () => null;
    tx.simulateError = () => "no such link envelope";
    await expect(relayer.claim({ id: 9, to: ADDR_BOB, sig })).rejects.toMatchObject({ code: "claim_rejected" });
    expect(lines.find((l) => l.msg === "claim tx failed")).toBeUndefined();
  });
});

describe("errMsg redaction", () => {
  it("redacts a token before shortening, so no partial token survives", async () => {
    const { errMsg, tokenSecrets } = await import("../src/log.js");
    const token = "123456789:AAH-SECRETsecretSECRETsecret";
    for (let pad = 250; pad < 310; pad++) {
      const m = errMsg(new Error("x".repeat(pad) + `/bot${token}/getMe`), tokenSecrets(token));
      expect(m).not.toContain("AAH-SEC");
      expect(m).not.toContain("SECRETsecret");
    }
  });
});

