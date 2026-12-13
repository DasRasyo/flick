// With both apps installed, run from server using node --import tsx ../scripts/test-requests.mjs.
// Exercise the actual /request producer and /pay consumer together, with in-memory chat bindings.
import assert from 'node:assert/strict';
import { parsePayParams } from '../web/src/pages/pay.ts';
import { formatGnotInput } from '../server/src/util/amount.ts';
import { makeCore } from '../server/test/helpers.ts';
import { ADDR_BOB } from '../server/test/fakes.ts';

const env = makeCore();
let checked = 0;
try {
  for (let value = 100000n; value <= 3000000n; value += 500n) {
    const platform = checked % 2 ? 'telegram' : 'discord';
    const id = String(1000 + checked);
    env.chain.bindings.set(`${platform}:${id}`, ADDR_BOB);
    const note = `taco & tea + 🧑‍🍳 #${checked}`;
    const link = await env.core.requestLink(platform, id, formatGnotInput(value), note);
    assert.ok(link.ok, `${platform} request for ${value} ugnot failed`);
    const pay = parsePayParams(new URL(link.url).searchParams);
    assert.ok(pay);
    assert.equal(pay.amount, value);
    assert.equal(pay.note, note);
    assert.equal(pay.to, ADDR_BOB);
    assert.match(pay.ref, /^[A-Za-z0-9_-]{12}$/);
    checked++;
  }
  console.log(`Payment request checks passed for ${checked} links.`);
} finally {
  env.store.close();
}
