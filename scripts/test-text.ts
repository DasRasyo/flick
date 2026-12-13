// Run from server with: node --import tsx ../scripts/test-text.ts
import assert from "node:assert/strict";
import * as bot from "../server/src/util/validate.ts";
import * as web from "../web/src/lib/util.ts";

let memos = 0;
function compareMemo(text: string) {
  assert.equal(web.memoOk(text), bot.memoProblem(text) === null, JSON.stringify(text));
  memos++;
}

// All individual UTF-16 units, including incomplete pairs, plus real
// sequences across the 140-byte boundary.
for (let code = 0; code <= 0xffff; code++) compareMemo("A" + String.fromCharCode(code) + "B");
for (const token of ["a", "é", "€", "🌍", "🧑‍🍳", "字", "ع"]) {
  for (let n = 0; n <= 144; n++) compareMemo(token.repeat(n));
}

let handles = 0;
for (const platform of ["discord", "telegram", "x", "chat"]) {
  for (let n = 0; n <= 34; n++) {
    for (const digit of ["0", "3"]) {
      const handle = platform + ":" + digit.repeat(n);
      assert.equal(web.isHandle(handle), bot.isHandle(handle), handle);
      handles++;
    }
  }
}
console.log(`Text checks passed for ${memos} memos and ${handles} handles.`);
