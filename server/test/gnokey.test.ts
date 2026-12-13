import { describe, expect, it, vi } from "vitest";
import { ATTESTER_MAX_WAITING, feeAt, gasWantedFor, GnokeyClient, KeyLookupError, minGasWanted, parseGnokeyOutput, planGas, type ExecFn } from "../src/chain/gnokey.js";
import { DeadlineError, FeeCapError, GasPriceTooHighError, TxError } from "../src/chain/types.js";
import { RpcClient, type FetchLike } from "../src/chain/rpc.js";
import { BusyError } from "../src/util/queue.js";

const SIM_OK = `Enter password.
(6 int64)


OK!
GAS WANTED: 50000000
GAS USED:   11212228
HEIGHT:     0
STORAGE DELTA:  2444 bytes
STORAGE FEE:    244400ugnot
TOTAL TX COST:  244401ugnot
EVENTS:     []
INFO:       estimated gas usage: 11212228
TX HASH:    
`;

const SIM_FAIL = `Enter password.
GAS WANTED: 50000000
GAS USED:   6425638
HEIGHT:     0
EVENTS:     []
TX HASH:    
--= Error =--
Data: envelope has not expired yet
Msg Traces:
    0  github.com/gnolang/gno/tm2/pkg/errors/errors.go:103 - deliver transaction failed: log:msg:0,success:false,log:--= Error =--
Data: errors.FmtError{format:"envelope has not expired yet", args:[]interface {}(nil)}
Msg Traces:
    0  gno/tm2/pkg/errors/errors.go:103 - VM panic: envelope has not expired yet
Stacktrace:
panic: envelope has not expired yet
`;

const BROADCAST_OK = `Enter password.



OK!
GAS WANTED: 15000000
GAS USED:   9563384
HEIGHT:     27
STORAGE DELTA:  3276 bytes
STORAGE FEE:    327600ugnot
TOTAL TX COST:  342600ugnot
EVENTS:     []
INFO:       
TX HASH:    RBoFFFDvQVVIPDmyLvkj3g0Szdfj8zxXLFuvysGU1zs=
`;

describe("parseGnokeyOutput", () => {
  it("parses a successful simulation", () => {
    const p = parseGnokeyOutput(SIM_OK);
    expect(p).toMatchObject({ ok: true, gasUsed: 11212228, height: 0, txHash: null, returned: "(6 int64)", storageDelta: 2444, storageFee: 244400n, error: null });
  });
  it("parses a failed simulation and extracts the panic", () => {
    const p = parseGnokeyOutput(SIM_FAIL);
    expect(p.ok).toBe(false);
    expect(p.error).toBe("envelope has not expired yet");
  });
  it("parses a broadcast result", () => {
    const p = parseGnokeyOutput(BROADCAST_OK);
    expect(p).toMatchObject({ ok: true, height: 27, txHash: "RBoFFFDvQVVIPDmyLvkj3g0Szdfj8zxXLFuvysGU1zs=", gasUsed: 9563384 });
  });
  it("handles CLI errors", () => {
    const p = parseGnokeyOutput("Key nosuchkey not found\n");
    expect(p.ok).toBe(false);
    expect(p.error).toBe("Key nosuchkey not found");
  });
});

function client(exec: ExecFn, extra: Partial<ConstructorParameters<typeof GnokeyClient>[0]> = {}) {
  return new GnokeyClient(
    {
      gnokeyPath: "/bin/gnokey",
      home: "/keys",
      password: "pw",
      chainId: "dev",
      remote: "http://127.0.0.1:26657",
      realmPath: "gno.land/r/test/flick",
      keys: { relayer: "relayer", attester: "attester" },
      gasPrice: { amount: 1n, gas: 1000n },
      gasMultiplier: 1.25,
      simulateGasCap: 50_000_000,
      timeoutMs: 1000,
      ...extra,
    },
    null,
    exec,
  );
}

describe("GnokeyClient", () => {
  it("reads one matching Bound payout and ignores unrelated or inconsistent records", async () => {
    for (const [address, delivered, amount, valid] of [
      ["g1bob", "2", "400000", true], ["g1other", "2", "400000", false],
      ["g1bob", "0", "400000", false], ["g1bob", "1", "-1", false],
    ] as const) {
      const attrs = Object.entries({ handle: "discord:1", address, delivered, deliveredAmount: amount })
        .map(([key, value]) => ({ key, value }));
      const event = { pkg_path: "gno.land/r/test/flick", type: "Bound", attrs };
      const out = BROADCAST_OK.replace("[]", JSON.stringify([{ ...event, pkg_path: "other" }, event]));
      const exec: ExecFn = async (_, args) => ({ code: 0, stdout: args.includes("only") ? SIM_OK : out, stderr: "" });
      const receipt = await client(exec).send("attester", "Bind", ["discord:1", "g1bob"]);
      expect(receipt.bindPayout).toEqual(valid ? { count: 2, amount: 400000 } : undefined);
    }
  });

  it("simulates, then broadcasts with gas × 1.25 and ceil fee; password only on stdin", async () => {
    const calls: { args: string[]; stdin: string }[] = [];
    const exec: ExecFn = async (_f, args, stdin) => {
      calls.push({ args, stdin });
      return { code: 0, stdout: args.includes("only") ? SIM_OK : BROADCAST_OK, stderr: "" };
    };
    const r = await client(exec).send("relayer", "ClaimLink", ["5", "g1abc", "ff"]);
    expect(r.txHash).toBe("RBoFFFDvQVVIPDmyLvkj3g0Szdfj8zxXLFuvysGU1zs=");
    expect(r.height).toBe(27);
    expect(calls).toHaveLength(2);
    const [sim, bc] = calls as [(typeof calls)[0], (typeof calls)[0]];
    expect(sim.args).toEqual(expect.arrayContaining(["-simulate", "only", "-gas-wanted", "50000000", "-gas-fee", "50000ugnot"]));
    // 11212228 × 1.25 = 14015285 → fee ceil(14015.285) = 14016
    expect(bc.args).toEqual(expect.arrayContaining(["-gas-wanted", "14015285", "-gas-fee", "14016ugnot", "-broadcast"]));
    expect(bc.args.slice(0, 12)).toEqual([
      "maketx", "call", "-pkgpath", "gno.land/r/test/flick", "-func", "ClaimLink", "-args", "5", "-args", "g1abc", "-args", "ff",
    ]);
    expect(bc.args.at(-1)).toBe("relayer");
    expect(bc.args).toContain("-insecure-password-stdin");
    expect(bc.args.join(" ")).not.toContain("pw");
    expect(sim.stdin).toBe("pw\n");
    expect(r.fee).toBe(14016n);
  });

  it("never broadcasts when simulation fails", async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (_f, args) => {
      calls.push(args);
      return { code: 1, stdout: SIM_FAIL, stderr: "" };
    };
    const err = await client(exec).send("relayer", "Refund", ["1"]).catch((e) => e);
    expect(err).toBeInstanceOf(TxError);
    expect(err.stage).toBe("simulate");
    expect(err.chainMessage).toBe("envelope has not expired yet");
    expect(calls).toHaveLength(1);
  });

  it("never runs two gnokey processes at once (keybase lock)", async () => {
    let active = 0;
    let maxActive = 0;
    const exec: ExecFn = async (_f, args) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      if (args[0] === "list") return { code: 0, stdout: "", stderr: "" }; // empty keybase
      return { code: 0, stdout: args.includes("only") ? SIM_OK : BROADCAST_OK, stderr: "" };
    };
    const c = client(exec);
    await Promise.all([
      c.send("relayer", "A", []),
      c.send("attester", "B", []),
      c.send("relayer", "C", []),
      c.address("relayer"),
      c.address("attester"),
    ]);
    // gnokey locks the keybase: no two processes may ever overlap, across keys too.
    expect(maxActive).toBe(1);
  });

  it("a failed tx does not block the queue", async () => {
    let n = 0;
    const exec: ExecFn = async (_f, args) => {
      n++;
      if (n === 1) return { code: 1, stdout: SIM_FAIL, stderr: "" };
      return { code: 0, stdout: args.includes("only") ? SIM_OK : BROADCAST_OK, stderr: "" };
    };
    const c = client(exec);
    const [a, b] = await Promise.allSettled([c.send("relayer", "A", []), c.send("relayer", "B", [])]);
    expect(a.status).toBe("rejected");
    expect(b.status).toBe("fulfilled");
  });

  it("reports broadcast failures", async () => {
    const exec: ExecFn = async (_f, args) =>
      args.includes("only") ? { code: 0, stdout: SIM_OK, stderr: "" } : { code: 1, stdout: "", stderr: "--= Error =--\nData: insufficient funds\n" };
    const err = await client(exec).send("attester", "Bind", ["discord:1", "g1x"]).catch((e) => e);
    expect(err).toBeInstanceOf(TxError);
    expect(err.stage).toBe("broadcast");
    expect(err.chainMessage).toBe("insufficient funds");
  });

  it("finds key addresses in the keybase listing", async () => {
    const exec: ExecFn = async () => ({
      code: 0,
      stdout:
        "0. alice (local) - addr: g1q9t0mfd326xjwvwky6gu4u7vp23mswm6nnmjpd pub: gpub1x, path: <nil>\n3. relayer (local) - addr: g1uw6xu4vscpt0pknsk9p0pyrkqdzlazk5szktug pub: gpub1y, path: <nil>\n",
      stderr: "",
    });
    const c = client(exec);
    expect(await c.address("relayer")).toBe("g1uw6xu4vscpt0pknsk9p0pyrkqdzlazk5szktug");
    expect(await c.address("attester")).toBeNull();
  });

  it("tells a missing key from an unreadable keybase listing", async () => {
    const LIST = "3. relayer (local) - addr: g1uw6xu4vscpt0pknsk9p0pyrkqdzlazk5szktug pub: gpub1y, path: <nil>\n";
    // An empty keybase lists nothing: the key is missing (null).
    expect(await client(async () => ({ code: 0, stdout: "", stderr: "" })).address("relayer")).toBeNull();
    // gnokey failed (non-zero exit): unknown, never "missing".
    const failed = client(async () => ({ code: 1, stdout: "", stderr: "Error: something broke\n" }));
    await expect(failed.address("relayer")).rejects.toBeInstanceOf(KeyLookupError);
    // A wrong GNOKEY_PATH (e.g. /bin/echo) exits 0 with output that is no key listing.
    const echo = client(async (_f, args) => ({ code: 0, stdout: args.join(" ") + "\n", stderr: "" }));
    await expect(echo.address("relayer")).rejects.toThrow(/no key lines/);
    // Keybase locked by another gnokey: retried once.
    let n = 0;
    const locked = client(async () =>
      ++n === 1 ? { code: 1, stdout: "", stderr: "error initializing DB: resource temporarily unavailable\n" } : { code: 0, stdout: LIST, stderr: "" },
    );
    expect(await locked.address("relayer")).toBe("g1uw6xu4vscpt0pknsk9p0pyrkqdzlazk5szktug");
    expect(n).toBe(2);
    // Still locked after the retry: an error (cached 10 s), then fine once readable.
    let m = 0;
    let lock = true;
    const stuck = client(async () => {
      m++;
      return lock ? { code: 1, stdout: "", stderr: "resource temporarily unavailable" } : { code: 0, stdout: LIST, stderr: "" };
    });
    await expect(stuck.address("relayer")).rejects.toBeInstanceOf(KeyLookupError);
    await expect(stuck.address("attester")).rejects.toBeInstanceOf(KeyLookupError);
    expect(m).toBe(2);
    lock = false;
    (stuck as unknown as { listErr: unknown }).listErr = null; // as if 10 s had passed
    expect(await stuck.address("relayer")).toBe("g1uw6xu4vscpt0pknsk9p0pyrkqdzlazk5szktug");
    expect(await stuck.address("attester")).toBeNull();
  });

  it("a dry run can use a shorter exec timeout than TX_TIMEOUT_MS (never longer)", async () => {
    const timeouts: number[] = [];
    const c = client(async (_f, _a, _s, t) => {
      timeouts.push(t);
      return { code: 0, stdout: SIM_OK, stderr: "" };
    }, { timeoutMs: 60_000 });
    await c.simulate("relayer", "ClaimLink", [], { execTimeoutMs: 15_000 });
    await c.simulate("relayer", "ClaimLink", [], { execTimeoutMs: 90_000 });
    await c.simulate("relayer", "ClaimLink", []);
    expect(timeouts).toEqual([15_000, 60_000, 60_000]);
  });

  it("reads the node's chain id from RPC status", async () => {
    const mk = (body: unknown) => new RpcClient("http://rpc", async () => ({ ok: true, status: 200, json: async () => body }));
    expect(await mk({ result: { node_info: { network: "test5" } } }).network()).toBe("test5");
    await expect(mk({ result: {} }).network()).rejects.toThrow(/malformed/);
    await expect(mk({ error: { message: "nope" } }).network()).rejects.toThrow(/nope/);
  });

  it("runs Bind (attester) before queued relayer and background work", async () => {
    const order: string[] = [];
    let release!: () => void;
    const first = new Promise<void>((r) => (release = r));
    let n = 0;
    const exec: ExecFn = async (_f, args) => {
      if (n++ === 0) await first;
      if (args.includes("only")) order.push(args[args.indexOf("-func") + 1]!);
      return { code: 0, stdout: SIM_OK, stderr: "" };
    };
    const c = client(exec);
    const jobs = [
      c.simulate("relayer", "Busy", []),
      c.simulate("relayer", "Keeper", [], { background: true }),
      c.simulate("relayer", "Claim", []),
      c.simulate("attester", "Bind", []),
    ];
    await new Promise((r) => setTimeout(r, 5));
    release();
    await Promise.all(jobs);
    expect(order).toEqual(["Busy", "Bind", "Claim", "Keeper"]);
  });

  it("refuses relayer work with BusyError at 20 waiting jobs, never key lookups (Bind has its own cap)", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const exec: ExecFn = async () => {
      await hold;
      return { code: 0, stdout: SIM_OK, stderr: "" };
    };
    const c = client(exec);
    const jobs: Promise<unknown>[] = [c.simulate("relayer", "Running", [])];
    for (let i = 0; i < 20; i++) jobs.push(c.simulate("relayer", "W" + i, [], { background: i % 2 === 0 }));
    expect(c.queued).toBe(20);
    await expect(c.simulate("relayer", "Over", [])).rejects.toBeInstanceOf(BusyError);
    await expect(c.send("relayer", "Over", [])).rejects.toBeInstanceOf(BusyError);
    jobs.push(c.simulate("attester", "Bind", []));
    expect(c.queued).toBe(21);
    release();
    await Promise.all(jobs);
    expect(c.queued).toBe(0);
  });

  it(`refuses Bind (attester) with BusyError at ATTESTER_MAX_WAITING (${ATTESTER_MAX_WAITING}) waiting jobs`, async () => {
    expect(ATTESTER_MAX_WAITING).toBe(40);
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const exec: ExecFn = async () => {
      await hold;
      return { code: 0, stdout: SIM_OK, stderr: "" };
    };
    const c = client(exec);
    const jobs: Promise<unknown>[] = [c.simulate("relayer", "Running", [])];
    // Relayer work fills to its own cap (20); Binds still queue up to 40 waiting in total.
    for (let i = 0; i < 20; i++) jobs.push(c.simulate("relayer", "W" + i, []));
    for (let i = 0; i < 20; i++) jobs.push(c.simulate("attester", "Bind" + i, []));
    expect(c.queued).toBe(ATTESTER_MAX_WAITING);
    await expect(c.simulate("attester", "Bind41", [])).rejects.toBeInstanceOf(BusyError);
    await expect(c.send("attester", "Bind41", [])).rejects.toBeInstanceOf(BusyError);
    expect(c.queued).toBe(ATTESTER_MAX_WAITING);
    // Key lookups are never refused (this fake gnokey prints no key listing: a lookup error, not BusyError).
    jobs.push(c.address("attester").catch((e) => expect(e).toBeInstanceOf(KeyLookupError)));
    release();
    await Promise.all(jobs);
    expect(c.queued).toBe(0);
  });

  it("caches key lookups (hits for good, misses for 60 s)", async () => {
    let lists = 0;
    const exec: ExecFn = async () => {
      lists++;
      return { code: 0, stdout: "3. relayer (local) - addr: g1uw6xu4vscpt0pknsk9p0pyrkqdzlazk5szktug pub: gpub1y, path: <nil>\n", stderr: "" };
    };
    const c = client(exec);
    for (let i = 0; i < 5; i++) {
      await c.address("relayer");
      await c.address("attester");
    }
    expect(lists).toBe(2);
  });

  it("profitability uses simulated gas × 1.05, not the broadcast multiplier", async () => {
    const c = client(async () => ({ code: 0, stdout: "", stderr: "" }));
    expect(await c.minFeeForSimulated(10_000_000)).toBe(10_500n); // 1 ugnot / 1000 gas
    expect(await c.minFeeForSimulated(13_000_001)).toBe(13_651n); // ceil(13,650,002 gas) → ceil(/1000)
  });

  it("caps the attached gas fee at the relay fee (maxFee), never below simulated × 1.05", async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (_f, args) => {
      calls.push(args);
      return { code: 0, stdout: args.includes("only") ? SIM_OK : BROADCAST_OK, stderr: "" };
    };
    const c = client(exec, { gasMultiplier: 1.15 });
    const sim = { gasUsed: 20_000_000, returned: null };
    // 20M × 1.15 = 23M → 23,000 ugnot > 22,000: gas-wanted lowered to 22M.
    const r = await c.send("relayer", "ClaimLink", ["1", "g1x", "ff"], { simulated: sim, maxFee: 22_000n });
    expect(r).toMatchObject({ gasWanted: 22_000_000, fee: 22_000n });
    expect(calls.at(-1)).toEqual(expect.arrayContaining(["-gas-wanted", "22000000", "-gas-fee", "22000ugnot"]));
    // Enough fee: the usual multiplier.
    const r2 = await c.send("relayer", "ClaimLink", ["1", "g1x", "ff"], { simulated: sim, maxFee: 30_000n });
    expect(r2).toMatchObject({ gasWanted: 23_000_000, fee: 23_000n });
    // Below simulated × 1.05 (21,000): refused, nothing broadcast.
    const n = calls.length;
    await expect(c.send("relayer", "ClaimLink", ["1", "g1x", "ff"], { simulated: sim, maxFee: 20_999n })).rejects.toBeInstanceOf(FeeCapError);
    expect(calls).toHaveLength(n);
  });

  it("planGas: multiplier, cap, refusal and rounding", () => {
    const p = { amount: 1n, gas: 1000n };
    expect(planGas(13_000_000, p, 1.15)).toEqual({ gasWanted: 14_950_000n, fee: 14_950n });
    expect(planGas(13_000_000, p, 1.15, 30_000n)).toEqual({ gasWanted: 14_950_000n, fee: 14_950n });
    expect(planGas(13_000_000, p, 1.15, 14_000n)).toEqual({ gasWanted: 14_000_000n, fee: 14_000n });
    expect(planGas(13_000_000, p, 1.15, 13_650n)).toEqual({ gasWanted: 13_650_000n, fee: 13_650n }); // exactly × 1.05
    expect(planGas(13_000_000, p, 1.15, 13_649n)).toBeNull();
    // Fractional price: the fee stays ≤ maxFee after rounding up.
    const q = { amount: 3n, gas: 7n };
    const r = planGas(1000, q, 1.25, 460n)!; // 1250 gas → 536 > 460; floor(460×7/3) = 1073 ≥ 1050
    expect(r).toEqual({ gasWanted: 1073n, fee: 460n });
    expect(planGas(1000, q, 1.25, 449n)).toBeNull(); // 1047 < 1050
    expect(feeAt(0, p)).toBe(1n);
    expect(minGasWanted(101)).toBe(107n); // ceil(106.05)
    expect(gasWantedFor(100, 1.15)).toBe(115n);
  });

  it("computes fees exactly with fractional gas prices", async () => {
    const c = client(async () => ({ code: 0, stdout: "", stderr: "" }), { gasPrice: { amount: 3n, gas: 7n } });
    expect(await c.feeForGas(10)).toBe(5n); // ceil(30/7)
    expect(c.gasWantedFor(100)).toBe(125);
    expect(c.gasWantedFor(101)).toBe(127); // ceil(126.25)
  });

  it("marks realm refusals as VM panics, other failures not", async () => {
    const panic = await client(async () => ({ code: 1, stdout: SIM_FAIL, stderr: "" })).simulate("relayer", "Refund", ["1"]).catch((e) => e);
    expect(panic).toMatchObject({ stage: "simulate", vmPanic: true });
    const transport = await client(async () => ({
      code: 1,
      stdout: "",
      stderr: 'Error: unable to broadcast: post failed: Post "http://10.1.2.3:26657": dial tcp 10.1.2.3:26657: connect: connection refused',
    }))
      .simulate("relayer", "Refund", ["1"])
      .catch((e) => e);
    expect(transport).toMatchObject({ stage: "simulate", vmPanic: false });
    const timeout = await client(async () => ({ code: 1, stdout: "", stderr: "Command failed: killed (SIGTERM)" }))
      .simulate("relayer", "Refund", ["1"])
      .catch((e) => e);
    expect(timeout.vmPanic).toBe(false);
  });

  it("marks a broadcast without a clear answer as outcomeUnknown; a clear refusal not", async () => {
    const bc = (r: { code: number; stdout: string; stderr: string; timedOut?: boolean }) =>
      client(async (_f, args) => (args.includes("only") ? { code: 0, stdout: SIM_OK, stderr: "" } : r))
        .send("relayer", "ClaimLink", ["5", "g1abc", "ff"])
        .catch((e) => e);
    // Killed by the exec timeout: the message says nothing about a timeout.
    expect(await bc({ code: 1, stdout: "", stderr: "Command failed: /bin/gnokey maketx call", timedOut: true })).toMatchObject({
      stage: "broadcast",
      vmPanic: false,
      outcomeUnknown: true,
    });
    expect(await bc({ code: 1, stdout: "", stderr: "Error: broadcast tx: context deadline exceeded" })).toMatchObject({ outcomeUnknown: true });
    expect(await bc({ code: 1, stdout: "", stderr: "Error: post failed: read tcp: connection reset by peer" })).toMatchObject({ outcomeUnknown: true });
    for (const stderr of ["--= Error =--\nData: out of gas in location: ReadFlat\n", "Error: dial tcp 10.1.2.3:26657: connect: connection refused"]) {
      expect(await bc({ code: 1, stdout: "", stderr })).toMatchObject({ stage: "broadcast", outcomeUnknown: false });
    }
    expect(await bc({ code: 1, stdout: "VM panic: no such link envelope\n", stderr: "" })).toMatchObject({ vmPanic: true, outcomeUnknown: false });
  });

  it("drops a queued job whose signal was aborted before its turn (never runs late)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const runs: string[] = [];
    const c = client(async (_f, args) => {
      runs.push(args.includes("only") ? "sim" : "bc");
      if (runs.length === 1) await gate; // the first job holds the queue
      return { code: 0, stdout: args.includes("only") ? SIM_OK : BROADCAST_OK, stderr: "" };
    });
    const first = c.simulate("relayer", "Refund", ["1"]);
    const ctl = new AbortController();
    let started = 0;
    const queued = c.send("relayer", "ClaimLink", ["5", "g1abc", "ff"], { signal: ctl.signal, onStart: () => void started++ }).catch((e) => e);
    expect(c.queued).toBe(1);
    ctl.abort();
    expect(c.queued).toBe(0); // out of the queue at once (no longer counts against the cap), before the head job ended
    expect(await queued).toBeInstanceOf(DeadlineError);
    release();
    await first;
    expect(runs).toEqual(["sim"]);
    expect(started).toBe(0);
    // onStart fires when a job actually starts.
    await c.simulate("relayer", "Refund", ["1"], { onStart: () => void started++ });
    expect(started).toBe(1);
    // Already aborted: refused at once.
    await expect(c.simulate("relayer", "Refund", ["1"], { signal: ctl.signal })).rejects.toBeInstanceOf(DeadlineError);
  });

  it("rechecks the exact price used to plan Bind when the cache expires during simulation", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    try {
      let reads = 0;
      const rpc = new RpcClient("http://rpc", async () => {
        const price = ++reads === 1 ? "1ugnot" : "16ugnot";
        const Data = Buffer.from(JSON.stringify({ gas: "1000", price })).toString("base64");
        return { ok: true, status: 200, json: async () => ({ result: { response: { ResponseBase: { Data } } } }) };
      });
      const stages: string[] = [];
      const c = new GnokeyClient({
        gnokeyPath: "/bin/gnokey", home: "/keys", password: "pw", chainId: "dev", remote: "http://rpc",
        realmPath: "gno.land/r/test/flick", keys: { relayer: "relayer", attester: "attester" },
        gasPrice: { amount: 1n, gas: 1000n }, gasMultiplier: 1.15, simulateGasCap: 50_000_000, timeoutMs: 1000,
        maxGasPrice: { amount: 15n, gas: 1000n },
      }, rpc, async (_file, args) => {
        const dry = args.includes("only");
        stages.push(dry ? "simulation" : "broadcast");
        now.mockReturnValue(161_000);
        return { code: 0, stdout: dry ? SIM_OK : BROADCAST_OK, stderr: "" };
      });
      expect(await c.gasPriceTooHigh()).toBe(false);
      now.mockReturnValue(159_000);
      await expect(c.send("attester", "Bind", ["discord:1", "g1bob"])).rejects.toBeInstanceOf(GasPriceTooHighError);
      expect(reads).toBe(2);
      expect(stages).toEqual(["simulation"]);
    } finally {
      now.mockRestore();
    }
  });

  it("refuses to broadcast above MAX_GAS_PRICE_UGNOT_PER_1000 (no gnokey run at all)", async () => {
    let price = "16ugnot";
    const fakeFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        result: { response: { ResponseBase: { Data: Buffer.from(JSON.stringify({ gas: "1000", price })).toString("base64") } } },
      }),
    });
    const calls: string[][] = [];
    const exec: ExecFn = async (_f, args) => {
      calls.push(args);
      return { code: 0, stdout: args.includes("only") ? SIM_OK : BROADCAST_OK, stderr: "" };
    };
    const mk = () =>
      new GnokeyClient(
        {
          gnokeyPath: "/bin/gnokey", home: "/keys", password: "pw", chainId: "dev", remote: "http://127.0.0.1:26657",
          realmPath: "gno.land/r/test/flick", keys: { relayer: "relayer", attester: "attester" },
          gasPrice: { amount: 1n, gas: 1000n }, gasMultiplier: 1.25, simulateGasCap: 50_000_000, timeoutMs: 1000,
          maxGasPrice: { amount: 15n, gas: 1000n },
        },
        new RpcClient("http://rpc", fakeFetch),
        exec,
      );
    const high = mk();
    expect(await high.gasPriceTooHigh()).toBe(true);
    await expect(high.send("relayer", "ClaimLink", ["1", "g1x", "ff"])).rejects.toBeInstanceOf(GasPriceTooHighError);
    await expect(high.send("attester", "Bind", ["discord:1", "g1x"])).rejects.toBeInstanceOf(GasPriceTooHighError);
    expect(calls).toHaveLength(0);
    price = "15ugnot"; // exactly the maximum is fine
    const ok = mk();
    expect(await ok.gasPriceTooHigh()).toBe(false);
    await expect(ok.send("relayer", "ClaimLink", ["1", "g1x", "ff"])).resolves.toMatchObject({ height: 27 });
    // Without a maximum nothing is refused.
    price = "500ugnot";
    expect(await client(exec).gasPriceTooHigh()).toBe(false);
  });
});
