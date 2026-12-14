import { describe, expect, it, vi } from "vitest";
import { decodeSimulation, estimate, unsignedCall } from "../src/chain/preview.js";
import { ADDR_ALICE, ADDR_BOB } from "./fakes.js";

const path = "gno.land/r/test/flick";
const tx = "CoABCgovdm0ubV9jYWxsEnIKKGcxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxbHV1eGUSDDEwMzAwMDB1Z25vdCIVZ25vLmxhbmQvci90ZXN0L2ZsaWNrKgpDcmVhdGVMaW5rMgNhYmMyBTMwMDAwMgMxNjgyBPCfjoISEQiA4esXEgoyNTAwMHVnbm90GgA=";
const deposit = "CkQaQgoXL3RtLlN0b3JhZ2VEZXBvc2l0RXZlbnQSJwisSxILNDgyMjAwdWdub3QaFWduby5sYW5kL3IvdGVzdC9mbGljaxj4hMsJ";
const refund = "CkMaQQoWL3RtLlN0b3JhZ2VVbmxvY2tFdmVudBInCPUoEgsyNjE5MDB1Z25vdBoVZ25vLmxhbmQvci90ZXN0L2ZsaWNrGMihtgk=";

function client() {
  return {
    network: async () => "dev",
    abciQuery: vi.fn(async (route: string, _data: string | Buffer) => ({
      error: null, data: Buffer.from('{"gas":"1000","price":"1ugnot"}'),
      raw: { result: { response: { Value: route === ".app/simulate" ? deposit : "" } } },
    })),
  };
}

describe("read-only transaction preview", () => {
  it("matches Gno v1.8.0 amino.Marshal byte for byte, including UTF-8 and an empty signature", () => {
    expect(unsignedCall(path, { caller: "g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqluuxe", send: "1030000",
      func: "CreateLink", args: ["abc", "30000", "168", "🎂"] }, 25000n).toString("base64")).toBe(tx);
  });

  it("uses the wallet public key for first-time senders and checks its address", async () => {
    const publicKey = "Anm+Zn753LusVaBilc6HCwcCm/zbLc4o2VnygVsW+BeY";
    const caller = "g1w508d6qejxtdg4y5r3zarvary0c5xw7kfptewu";
    expect(unsignedCall(path, { caller, publicKey, send: "1030000", func: "CreateLink",
      args: ["abc", "30000", "168", "🎂"] }, 25000n).toString("base64")).toBe(
      "CoABCgovdm0ubV9jYWxsEnIKKGcxdzUwOGQ2cWVqeHRkZzR5NXIzemFydmFyeTBjNXh3N2tmcHRld3USDDEwMzAwMDB1Z25vdCIVZ25vLmxhbmQvci90ZXN0L2ZsaWNrKgpDcmVhdGVMaW5rMgNhYmMyBTMwMDAwMgMxNjgyBPCfjoISEQiA4esXEgoyNTAwMHVnbm90GjwKOgoTL3RtLlB1YktleVNlY3AyNTZrMRIjCiECeb5mfvncu6xVoGKVzocLBwKb/NstzijZWfKBWxb4F5g=");
    const rpc = client();
    const body = { caller, publicKey, func: "Cancel", args: ["1"], send: "0" };
    await expect(estimate(rpc, "dev", path, { ...body, caller: ADDR_ALICE })).rejects.toThrow();
    expect(rpc.abciQuery).not.toHaveBeenCalled();
    await expect(estimate(rpc, "dev", path, body)).resolves.toMatchObject({ fee: "11058" });
  });

  it("separates deposits and refunds and rejects a truncated result or VM error", () => {
    expect(decodeSimulation(Buffer.from(deposit, "base64"))).toEqual({ gas: 10051900n, deposit: 482200n, refund: 0n });
    expect(decodeSimulation(Buffer.from(refund, "base64"))).toEqual({ gas: 9881700n, deposit: 0n, refund: 261900n });
    expect(() => decodeSimulation(Buffer.from(refund, "base64").subarray(0, 20))).toThrow();
    expect(() => decodeSimulation(Buffer.from([10, 2, 10, 0, 24, 2]))).toThrow();
  });

  it.each([
    ["CreateLink", ["a".repeat(64), "30000", "168", "🎂"]],
    ["Pay", [ADDR_BOB, "abc"]],
    ["PayIfUnchanged", [ADDR_BOB, "abc", "0"]],
    ["SendToHandle", ["telegram:42", "30000", "0", "a".repeat(32), ""]],
    ["Cancel", ["2"]],
  ])("estimates %s without a signing client", async (func, args) => {
    const rpc = client();
    const body = { func, args, send: func === "Cancel" ? "0" : "5030000", caller: ADDR_ALICE };
    expect(await estimate(rpc, "dev", path, body)).toEqual({ chainId: "dev", realm: path, fee: "11058", deposit: "482200", refund: "0" });
    expect(rpc.abciQuery.mock.calls.map(c => c[0])).toEqual(["auth/gasprice", ".app/simulate"]);
  });

  it("refuses unsupported calls and network mismatches", async () => {
    const rpc = client();
    const body = { caller: ADDR_ALICE, func: "Cancel", args: ["1"], send: "0" };
    for (const patch of [{ func: "Bind" }, { args: [] }, { caller: "unknown" }, { send: "1" }]) {
      await expect(estimate(rpc, "dev", path, { ...body, ...patch })).rejects.toThrow();
    }
    expect(rpc.abciQuery).not.toHaveBeenCalled();
    await expect(estimate(rpc, "other", path, body)).rejects.toThrow();
    expect(rpc.abciQuery).toHaveBeenCalledTimes(1);
  });
});
