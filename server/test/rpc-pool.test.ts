import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcClient, type FetchLike } from "../src/chain/rpc.js";
import { parseProviders, watchProviders } from "../src/chain/rpc-file.js";
import { GnokeyClient, type ExecFn } from "../src/chain/gnokey.js";
import { silentLogger } from "../src/log.js";

const a = "https://first.example";
const b = "https://second.example";
const c = "https://third.example";
const hash = Buffer.alloc(32, 1).toString("base64");
const realm = "gno.land/r/test/flick";
const chainId = "onyx-1";
function status(height = 50, age = 0, network = chainId, syncing = false) {
  return { result: { node_info: { network }, sync_info: {
    catching_up: syncing, latest_block_height: String(height), latest_block_time: new Date(Date.now() - age).toISOString(),
  } } };
}
const abci = { result: { response: { ResponseBase: { Error: null, Data: Buffer.from("ok").toString("base64") } } } };
function receipt(id = "7", h = hash) {
  return { result: { height: "51", hash: h, tx_result: { GasUsed: "500", ResponseBase: {
    Error: null, Events: [{ type: "Claimed", pkg_path: realm, attrs: [{ key: "id", value: id }, { key: "to", value: "bob" }] }],
  } } } };
}

function client(handler: (url: string, method: string, signal?: AbortSignal) => unknown) {
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const method = JSON.parse(init.body).method;
    calls.push(url + "/" + method);
    const body = await handler(url, method, init.signal);
    return { ok: body !== 503, status: body === 503 ? 503 : 200, json: async () => body };
  };
  return { rpc: new RpcClient(a, fetch), calls };
}
afterEach(() => vi.useRealTimers());

describe("RPC priority and health", () => {
  it("skips wrong chains, stale, future and syncing nodes, sharing status probes", async () => {
    const urls = [a,b,c,"https://sync.example","https://good.example"];
    const states = [status(50,0,"gnoland-1"), status(50,90_000), status(50,-90_000), status(50,0,chainId,true), status()];
    const { rpc, calls } = client((url,m) => m === "status" ? states[urls.indexOf(url)] : abci);
    await rpc.useProviders(chainId, urls);
    expect(await rpc.pool!.select()).toBe(urls[4]);
    expect(calls).toHaveLength(5);
    expect(await rpc.qeval(realm,"Config()")).toBe("ok");
    expect(calls.at(-1)).toBe(urls[4] + "/abci_query");
  });

  it("never substitutes a health snapshot for an explicit event scan height", async () => {
    let height = 50;
    const { rpc } = client(() => status(height));
    await rpc.useProviders(chainId,[a,b]);
    height++;
    expect(await rpc.call("status", {})).toMatchObject({result:{sync_info:{latest_block_height:"51"}}});
  });

  it("cools down a failed primary, shares retries and restores priority after 30 seconds", async () => {
    vi.useFakeTimers();
    let offline = true;
    const { rpc, calls } = client((url,m) => m === "status" ? status() : url === a && offline ? 503 : abci);
    await rpc.useProviders(chainId,[a,b]);
    await Promise.all([rpc.network(),rpc.qeval(realm,"Stats()"),rpc.qeval(realm,"Config()")]);
    expect(calls.filter(x => x === b + "/status")).toHaveLength(1);
    offline = false;
    expect(await rpc.pool!.select()).toBe(b);
    vi.advanceTimersByTime(30_001);
    expect(await rpc.pool!.select()).toBe(a);
  });

  it("aborts a hanging request and rejects a fallback below the last observed height", async () => {
    vi.useFakeTimers();
    const { rpc, calls } = client((url,m,signal) => {
      if (m === "status") return status(url === b ? 42 : 50);
      if (url === a) return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(Error("timeout"))));
      return abci;
    });
    await rpc.useProviders(chainId,[a,b,c]);
    const response = rpc.qeval(realm, "Stats()");
    await vi.advanceTimersByTimeAsync(3600);
    expect(await response).toBe("ok");
    expect(calls).not.toContain(b+"/abci_query");
    expect(calls.at(-1)).toBe(c+"/abci_query");
  });

  it("retains deterministic chain errors and never replays writes", async () => {
    const { rpc, calls } = client((_,m) => m === "status" ? status() :
      { result: { response: { ResponseBase: { Error: { value: "VM panic" } } } } });
    await rpc.useProviders(chainId,[a,b]);
    await expect(rpc.qeval(realm, "Stats()")).rejects.toThrow("VM panic");
    await expect(rpc.pool!.read("broadcast_tx_commit" as never, {})).rejects.toThrow();
    expect(calls).toEqual([a+"/status",a+"/abci_query"]);
  });

  it("recovers from malformed results and a missing tx index on a healthy node", async () => {
    const { rpc } = client((url,m) => m === "status" ? status() :
      url === a ? {} : url === b ? { error: { message: "not indexed" } } : receipt());
    await rpc.useProviders(chainId,[a,b,c]);
    expect((await rpc.receipt(hash)).height).toBe(51);
    expect(await rpc.pool!.select()).toBe(b);
  });

  it("fails closed with no live node, including during initial activation", async () => {
    const { rpc } = client(() => 503);
    await expect(rpc.useProviders(chainId,[a,b])).rejects.toThrow("synchronized");
  });

  it("loads the operator file at runtime and keeps the working pool across bad edits", async () => {
    const dir = mkdtempSync(join(tmpdir(),"flick-rpc-"));
    const file = join(dir,"onyx-1.txt");
    const { rpc } = client(url => url === b ? status(50,0,"wrong") : status());
    const warnings = vi.fn();
    const log = { ...silentLogger, warn: warnings };
    vi.useFakeTimers({ toFake: ["setInterval","clearInterval"] });
    const stop = await watchProviders(rpc,chainId,log,file);
    const replace = async (text: string) => {
      writeFileSync(file+".tmp",text);
      renameSync(file+".tmp",file);
      await vi.advanceTimersByTimeAsync(5000);
    };
    try {
      expect(rpc.pool).toBeUndefined();
      await replace(a);
      await vi.waitFor(() => expect(rpc.pool).toBeDefined());
      await replace("invalid");
      await vi.waitFor(() => expect(warnings).toHaveBeenCalled());
      expect(await rpc.pool!.select()).toBe(a);
      await replace(c+"\n"+a);
      await vi.waitFor(async () => expect(await rpc.pool!.select()).toBe(c));
      await replace(b);
      await vi.waitFor(() => expect(warnings).toHaveBeenCalledTimes(2));
      expect(await rpc.pool!.select()).toBe(c);
    } finally {
      stop();
      rmSync(dir,{recursive:true});
    }
  });
  it("supports additions beyond five, ignores comments and refuses ambiguous lists", () => {
    const urls = Array.from({length:7},(_,i) => "https://host"+i+".example");
    expect(parseProviders("# test\n"+urls.join("\r\n")+"\n")).toEqual(urls);
    for (const text of ["", "# empty", "http://x.example", "https://u:p@x.example", a+"?q=x", a+"\n"+a+":443/"]) {
      expect(() => parseProviders(text)).toThrow();
    }
  });
});

function signer(rpc: RpcClient, exec: ExecFn) {
  return new GnokeyClient({
    gnokeyPath:"gnokey", password:"", home:"", chainId, remote:a, realmPath:realm,
    keys:{relayer:"r",attester:"a"}, gasPrice:{amount:1n,gas:1000n}, gasMultiplier:1.15,
    simulateGasCap:1_000_000, timeoutMs:5000,
  }, rpc, exec);
}

describe("one broadcast per request", () => {
  it("switches on simulation transport errors, then broadcasts only once to the fallback", async () => {
    const { rpc } = client((_,m) => m === "status" ? status() : abci);
    await rpc.useProviders(chainId,[a,b]);
    const runs: string[] = [];
    const tx = signer(rpc, async (_,args) => {
      const url = args[args.indexOf("-remote")+1]!;
      runs.push(url+"/"+args[args.indexOf("-simulate")+1]);
      if (url === a) return {code:1,stdout:"",stderr:"Error: connection refused"};
      return {code:0,stdout:"OK!\nGAS USED: 500\nHEIGHT: 51\nTX HASH: "+hash,stderr:""};
    });
    expect((await tx.send("relayer","Refund",["7"])).height).toBe(51);
    expect(runs).toEqual([a+"/only",b+"/only",b+"/test"]);
  });
  it.each(["confirmed","unrelated","missing","mismatch","no hash"])("interrupted CLI reply, %s",async mode => {
    const { rpc, calls } = client((_,m) => {
      if (m === "status") return status();
      if (m !== "tx") return abci;
      if (mode === "missing") return {error:{message:"not found"}};
      return receipt(mode === "unrelated" ? "8" : "7",mode === "mismatch" ? "wrong" : hash);
    });
    await rpc.useProviders(chainId,[a,b]);
    const exec = vi.fn(async () => ({
      code:1, timedOut:true, stdout:mode === "no hash" ? "" : "TX HASH: "+hash, stderr:"timeout",
    }));
    const tx = signer(rpc,exec);
    const send = tx.send("relayer","ClaimLink",["7","bob","sig"],{simulated:{gasUsed:500,returned:null}});
    if (mode === "confirmed") await expect(send).resolves.toMatchObject({height:51,txHash:hash});
    else await expect(send).rejects.toMatchObject({outcomeUnknown:true});
    expect(exec).toHaveBeenCalledTimes(1);
    expect(calls.includes(b+"/tx")).toBe(mode !== "no hash");
  });
});
