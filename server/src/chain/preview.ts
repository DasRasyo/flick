// Gno v1.8.0 .app/simulate, restricted to the public wallet calls in Flick.
// No key access, arbitrary paths, raw transaction input or broadcast methods.
import { createHash } from "node:crypto";
import { bech32 } from "@scure/base";
import { ApiError } from "../errors.js";
import { isEnvelopeId, isG1Address, isHandle, isIntentId, isLowerHex, memoProblem } from "../util/validate.js";
import type { RpcClient } from "./rpc.js";

const limits = { CreateLink: 25_000_000, SendToHandle: 40_000_000, Pay: 25_000_000, PayIfUnchanged: 25_000_000, Cancel: 25_000_000 };
type Call = { caller: string; publicKey?: string; func: keyof typeof limits; args: string[]; send: string };

function valid(c: Call): boolean {
  if (!c || !isG1Address(c.caller) || typeof c.send !== "string" || !/^(0|[1-9]\d{0,17})$/.test(c.send) ||
      !Array.isArray(c.args) || c.args.some(x => typeof x !== "string")) return false;
  if (c.publicKey !== undefined) {
    if (typeof c.publicKey !== "string" || !/^[A-Za-z0-9+/]{44}$/.test(c.publicKey)) return false;
    const key = Buffer.from(c.publicKey, "base64");
    if (key[0] !== 2 && key[0] !== 3) return false;
    const hash = createHash("ripemd160").update(createHash("sha256").update(key).digest()).digest();
    if (bech32.encode("g", bech32.toWords(hash)) !== c.caller) return false;
  }
  const a = c.args;
  if (c.func === "Cancel") return c.send === "0" && a.length === 1 && isEnvelopeId(a[0]);
  if (c.send === "0") return false;
  switch (c.func) {
    case "CreateLink":
      return a.length === 4 && isLowerHex(a[0], 32) && /^\d{1,10}$/.test(a[1]!) && /^\d{1,6}$/.test(a[2]!) && !memoProblem(a[3]!);
    case "SendToHandle":
      return a.length === 5 && isHandle(a[0]) && /^\d{1,10}$/.test(a[1]!) && a[2] === "0" && isIntentId(a[3]) && !memoProblem(a[4]!);
    case "Pay":
    case "PayIfUnchanged":
      return isG1Address(a[0]) && /^[A-Za-z0-9_-]{1,64}$/.test(a[1] ?? "") &&
        (c.func === "Pay" ? a.length === 2 : a.length === 3 && /^\d{1,19}$/.test(a[2]!));
    default: return false;
  }
}

// Minimal Amino wire format for std.Tx, vm.MsgCall and abci.ResponseDeliverTx.
// Golden vectors in preview.test.ts come from Go amino.Marshal.
function uint(n: number) {
  const bytes = [];
  while (n >= 128) {
    bytes.push(128 + n % 128);
    n = Math.floor(n / 128);
  }
  return Buffer.from([...bytes, n]);
}
function field(id: number, value: string | Buffer) {
  const bytes = Buffer.from(value);
  return Buffer.concat([uint(8 * id + 2), uint(bytes.length), bytes]);
}
export function unsignedCall(path: string, c: Call, fee: bigint): Buffer {
  const msg = Buffer.concat([field(1, c.caller), ...(c.send === "0" ? [] : [field(2, c.send + "ugnot")]),
    field(4, path), field(5, c.func), ...c.args.map(arg => field(6, arg))]);
  const payload = Buffer.concat([field(1, "/vm.m_call"), field(2, msg)]);
  const fees = Buffer.concat([uint(8), uint(limits[c.func] * 2), field(2, fee + "ugnot")]);
  // A first-time sender may have no public key on chain. No signature is needed.
  const slot = c.publicKey ? field(1, Buffer.concat([
    field(1, "/tm.PubKeySecp256k1"), field(2, field(1, Buffer.from(c.publicKey, "base64"))),
  ])) : Buffer.alloc(0);
  return Buffer.concat([field(1, payload), field(2, fees), field(3, slot)]);
}

function fields(b: Buffer) {
  let pos = 0;
  const read = () => {
    let v = 0n;
    for (let shift = 0n; shift < 70n && pos < b.length; shift += 7n) {
      const byte = b[pos++]!;
      v |= BigInt(byte & 127) << shift;
      if (byte < 128) return v;
    }
    throw Error("invalid varint");
  };
  const bytes = new Map<number, Buffer[]>();
  const ints = new Map<number, bigint>();
  while (pos < b.length) {
    const tag = Number(read());
    const id = Math.floor(tag / 8);
    if (!Number.isSafeInteger(tag) || !id) throw Error("invalid tag");
    if (tag % 8 === 0) ints.set(id, read());
    else if (tag % 8 === 2) {
      const length = Number(read());
      const end = pos + length;
      if (end > b.length) throw Error("invalid length");
      const values = bytes.get(id) ?? [];
      values.push(b.subarray(pos, end));
      bytes.set(id, values);
      pos = end;
    } else throw Error("unexpected type");
  }
  return { bytes, ints, first: (n: number) => bytes.get(n)?.[0] };
}

export function decodeSimulation(b: Buffer) {
  const result = fields(b);
  const gas = result.ints.get(3);
  if (!gas || gas % 2n || gas > 80_000_000n) throw Error("missing gas");
  const base = fields(result.first(1) ?? Buffer.alloc(0));
  if (base.first(1)) throw Error("call failed");
  let deposit = 0n, refund = 0n;
  for (const raw of base.bytes.get(3) ?? []) {
    const event = fields(raw);
    const name = event.first(1)?.toString();
    if (!name) throw Error("invalid event");
    if (name !== "/tm.StorageDepositEvent" && name !== "/tm.StorageUnlockEvent") continue;
    const data = fields(event.first(2) ?? Buffer.alloc(0));
    const amount = /^(\d+)ugnot$/.exec(data.first(2)?.toString() ?? "");
    if (!amount) throw Error("invalid deposit");
    if (name === "/tm.StorageDepositEvent") deposit += BigInt(amount[1]!);
    else if (!data.ints.get(4)) refund += BigInt(amount[1]!);
  }
  return { gas: gas / 2n, deposit, refund };
}

export async function estimate(rpc: Pick<RpcClient, "network" | "abciQuery">, chainId: string, realm: string, body: unknown) {
  const c = body as Call;
  if (!valid(c)) throw new ApiError(400, "bad_preview", "Invalid payment preview.");
  try {
    const [network, price] = await Promise.all([rpc.network(), rpc.abciQuery("auth/gasprice", "")]);
    if (network !== chainId || price.error || !price.data) throw Error();
    const rate = JSON.parse(price.data.toString());
    const coin = /^([1-9]\d{0,17})ugnot$/.exec(rate.price);
    if (!coin || !/^[1-9]\d{0,17}$/.test(rate.gas)) throw Error();
    const unit = BigInt(rate.gas);
    const cost = (g: bigint) => (g * BigInt(coin[1]!) + unit - 1n) / unit;
    const max = BigInt(limits[c.func]);
    const sim = await rpc.abciQuery(".app/simulate", unsignedCall(realm, c, cost(max)));
    const value = (sim.raw as { result?: { response?: { Value?: string } } })?.result?.response?.Value;
    if (sim.error || !value || value.length > 131072) throw Error();
    const { gas, deposit, refund } = decodeSimulation(Buffer.from(value, "base64"));
    if (gas > max) throw Error();
    const fee = cost((gas * 11n + 9n) / 10n);
    return { chainId, realm, fee: String(fee), deposit: String(deposit), refund: String(refund) };
  } catch {
    throw new ApiError(503, "preview_unavailable", "Live preview unavailable.");
  }
}
