// Run from server with: node --import tsx ../scripts/test-amounts.ts
import assert from "node:assert/strict";
import * as bot from "../server/src/util/amount.ts";
import * as web from "../web/src/lib/ugnot.ts";

let checked = 0;
function compare(input: string, expected?: bigint) {
  const a = bot.parseAmount(input);
  const b = web.parseGnot(input);
  assert.equal(a.ok, b.ok, input);
  assert.deepEqual(bot.amountChoices(input), web.amountChoices(input), input);
  if (a.ok && b.ok) assert.equal(a.ugnot, b.ugnot, input);
  if (expected !== undefined) assert.equal(a.ok && a.ugnot, expected, input);
  checked++;
}

// Include ambiguous groups, decimal commas, suffixes and rejected inputs.
for (const whole of ["", "0", "00", "5", "10", "57", "125", "1000", "123456789"]) {
  for (const separator of ["", ".", ",", " ", ".000,", "e"]) {
    for (const fraction of ["", "0", "1", "001", "230", "000000", "123456", "9999999"]) {
      for (const suffix of ["", " gnot", "GNOT", "  "]) {
        compare(whole + separator + fraction + suffix);
      }
    }
  }
}

// Round-trip deterministic ugnot amounts through both editable formats.
for (let i = 1n; i <= 10_000n; i++) {
  const value = (i * 81_037_110_971n) % 1_000_000_000_000_000n;
  compare(web.formatGnotInput(value), value);
  compare(bot.formatGnotInput(value), value);
}
console.log(`Amount parsing checks passed for ${checked} inputs.`);
