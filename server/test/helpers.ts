import { BotCore } from "../src/bot/core.js";
import { BotStore } from "../src/bot/store.js";
import { BindTokens } from "../src/util/bindtoken.js";
import { FakeChain, FakeEvents, FakeTx } from "./fakes.js";

export const WEB = "https://flick.example";
export const SECRET = "s".repeat(40);

/** A BotCore over fakes, an in-memory store and a controllable clock. */
export function makeCore(opts: { chainId?: string; tokens?: boolean; events?: boolean; linkDeliveryWaitMs?: number; realmPath?: string } = {}) {
  const chain = new FakeChain();
  const tx = new FakeTx();
  const store = new BotStore(":memory:");
  const tokens = opts.tokens === false ? null : new BindTokens(SECRET, 600);
  const clock = { t: 1_800_000_000_000 };
  const events = opts.events === false ? null : new FakeEvents();
  const core = new BotCore(store, chain, tx, tokens, {
    chainId: opts.chainId ?? "dev",
    webUrl: WEB,
    intentTtlSec: 900,
    bindTokenTtlSec: 600,
    events,
    linkDeliveryWaitMs: opts.linkDeliveryWaitMs,
    realmPath: opts.realmPath,
    now: () => clock.t,
  });
  return { chain, tx, store, tokens, core, clock, events };
}

export const alice = { id: "111", name: "Alice" };
export const bob = { id: "222", name: "Bob" };
