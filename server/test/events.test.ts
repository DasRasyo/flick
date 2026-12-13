import { describe, expect, it } from "vitest";
import { FateScan, parseRealmEvents, RpcChainEvents, RpcUnsupportedError } from "../src/chain/events.js";
import { RpcClient, RpcError, type FetchLike } from "../src/chain/rpc.js";
import { FakeEvents } from "./fakes.js";

const REALM = "gno.land/r/test/flick";

// block_results of a Cancel on gnodev (gno v1.8.0), trimmed.
const CANCEL_BLOCK = {
  jsonrpc: "2.0",
  id: 1,
  result: {
    height: "73",
    results: {
      deliver_tx: [
        {
          ResponseBase: {
            Error: null,
            Data: "Cgo=",
            Events: [
              { "@type": "/bank.TransferEvent", from: "g13tdw5zq3w4d3e4hedqcukuqxmdf4a9787sluqm", to: "g1q9t0mfd326xjwvwky6gu4u7vp23mswm6nnmjpd", coins: "1020000ugnot" },
              {
                "@type": "/tm.Event",
                type: "Cancelled",
                attrs: [
                  { key: "id", value: "14" },
                  { key: "sender", value: "g1q9t0mfd326xjwvwky6gu4u7vp23mswm6nnmjpd" },
                ],
                pkg_path: REALM,
              },
              { "@type": "/tm.StorageUnlockEvent", bytes_delta: "-292", fee_refund: "29200ugnot", pkg_path: REALM, refund_withheld: false },
            ],
            Log: "msg:0,success:true,log:,events:[]",
            Info: "",
          },
          GasWanted: "30000000",
          GasUsed: "9760149",
        },
      ],
      end_block: { ResponseBase: { Error: null, Data: null, Events: null, Log: "", Info: "" } },
      begin_block: { ResponseBase: { Error: null, Data: null, Events: null, Log: "", Info: "" } },
    },
  },
};

describe("parseRealmEvents", () => {
  it("reads this realm's events from successful transactions only", () => {
    const txs = CANCEL_BLOCK.result.results.deliver_tx;
    expect(parseRealmEvents(txs, REALM)).toEqual([
      { type: "Cancelled", attrs: { id: "14", sender: "g1q9t0mfd326xjwvwky6gu4u7vp23mswm6nnmjpd" } },
    ]);
    expect(parseRealmEvents(txs, "gno.land/r/other/flick")).toEqual([]);
    const failed = [{ ResponseBase: { ...txs[0]!.ResponseBase, Error: { "@type": "/std.InternalError" } } }];
    expect(parseRealmEvents(failed, REALM)).toEqual([]);
    expect(parseRealmEvents([{}, { ResponseBase: { Error: null, Events: null } }], REALM)).toEqual([]);
  });
});

describe("RpcChainEvents", () => {
  const rpcWith = (answer: (method: string, params: Record<string, unknown>) => unknown) => {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const f: FetchLike = async (_url, init) => {
      const b = JSON.parse(init.body) as { method: string; params: Record<string, unknown> };
      calls.push(b);
      return { ok: true, status: 200, json: async () => answer(b.method, b.params) };
    };
    return { ev: new RpcChainEvents(new RpcClient("http://rpc", f), REALM), calls };
  };

  it("uses status, blockchain and block_results", async () => {
    const { ev, calls } = rpcWith((method) => {
      if (method === "status") return { result: { sync_info: { latest_block_height: "74" } } };
      if (method === "blockchain") {
        return {
          result: {
            last_height: "74",
            block_metas: [73, 72, 71, 70].map((h) => ({ header: { height: String(h), num_txs: h % 2 ? "1" : "0" } })),
          },
        };
      }
      return CANCEL_BLOCK;
    });
    expect(await ev.latestHeight()).toBe(74);
    expect(await ev.heightsWithTxs(70, 73)).toEqual([71, 73]);
    expect(await ev.realmEvents(73)).toEqual([{ type: "Cancelled", attrs: expect.objectContaining({ id: "14" }) }]);
    expect(calls.map((c) => [c.method, c.params])).toEqual([
      ["status", {}],
      ["blockchain", { minHeight: "70", maxHeight: "73" }],
      ["block_results", { height: "73" }],
    ]);
  });

  it("retries an incomplete range instead of advancing past an unobserved block", async () => {
    const meta = (height: number) => ({ header: { height, num_txs: "0" } });
    for (const block_metas of [[meta(71)], [meta(71), meta(71)], [meta(71), { header: { height: 72 } }]]) {
      const { ev } = rpcWith(() => ({ result: { block_metas } }));
      await expect(ev.heightsWithTxs(71, 72)).rejects.toBeInstanceOf(RpcError);
    }
  });

  it("does not treat missing transaction data or the wrong block as a clean scan", async () => {
    for (const result of [{}, { height: "73", results: {} }, { ...CANCEL_BLOCK.result, height: "72" }]) {
      const { ev } = rpcWith(() => ({ result }));
      await expect(ev.realmEvents(73)).rejects.toBeInstanceOf(RpcError);
    }
  });

  it("JSON-RPC errors (route missing, pruned) are 'unsupported'; transport errors are not", async () => {
    const { ev } = rpcWith(() => ({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } }));
    await expect(ev.realmEvents(5)).rejects.toBeInstanceOf(RpcUnsupportedError);
    const down = new RpcChainEvents(
      new RpcClient("http://rpc", async () => {
        throw new Error("ECONNREFUSED");
      }),
      REALM,
    );
    await expect(down.latestHeight()).rejects.toBeInstanceOf(RpcError);
  });
});

describe("FateScan", () => {
  it("finds the settling event, skipping blocks without transactions", async () => {
    const ev = new FakeEvents();
    ev.emit(55, "Claimed", 7);
    ev.emit(60, "Paid", 0);
    ev.emit(61, "Refunded", 8);
    const scan = new FateScan(ev, 100);
    expect(await scan.find(8, 50, 70)).toEqual({ kind: "found", fate: "refunded", height: 61 });
    expect(await scan.find(7, 50, 70)).toEqual({ kind: "found", fate: "claimed", height: 55 });
    expect(await scan.find(9, 50, 70)).toEqual({ kind: "none", to: 70 });
    // Shared cache: windows 41-60 and 61-70, three blocks with transactions.
    expect(new Set(ev.calls).size).toBe(ev.calls.length);
    expect(ev.calls.filter((c) => c.startsWith("block_results"))).toHaveLength(3);
  });

  it("uses a cached block for another envelope even after spending the RPC budget", async () => {
    const ev = new FakeEvents();
    ev.emit(11, "Claimed", 7);
    const scan = new FateScan(ev, 2);
    await scan.find(8, 10, 12);
    expect(await scan.find(7, 10, 12)).toEqual({ kind: "found", fate: "claimed", height: 11 });
    expect(scan.calls).toBe(2);
  });

  it("stops at the budget and reports how far it got", async () => {
    const ev = new FakeEvents();
    for (let h = 11; h <= 30; h++) ev.emit(h, "Paid", 0);
    ev.emit(31, "Cancelled", 3);
    const scan = new FateScan(ev, 5);
    const r = await scan.find(3, 10, 40);
    expect(r).toEqual({ kind: "partial", scannedTo: 14 }); // 1 window + blocks 11-14
    expect(scan.calls).toBe(5);
  });

  it("an event before the scan start is ignored (it was still open then)", async () => {
    const ev = new FakeEvents();
    ev.emit(5, "Claimed", 3);
    expect(await new FateScan(ev, 50).find(3, 5, 20)).toEqual({ kind: "none", to: 20 });
  });

  it("unsupported RPC and network errors", async () => {
    const ev = new FakeEvents();
    ev.unsupported = true;
    expect(await new FateScan(ev, 50).find(3, 5, 20)).toEqual({ kind: "unsupported" });
    ev.unsupported = false;
    ev.down = true;
    await expect(new FateScan(ev, 50).find(3, 5, 20)).rejects.toBeInstanceOf(RpcError);
  });
});
