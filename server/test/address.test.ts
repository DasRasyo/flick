import { describe, expect, it } from "vitest";
import { realmAddress } from "../src/chain/address.js";
import { isG1Address } from "../src/util/validate.js";

describe("realmAddress (gno DerivePkgCryptoAddr)", () => {
  it("matches the address the local chain uses for the dev realm", () => {
    // Verified on gnodev: bank/balances of this address = sum of open envelopes.
    expect(realmAddress("gno.land/r/g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5/flick")).toBe("g1v2f0jme9x7dv4a98v2jjvewuwxejm682lzs3qa");
  });
  it("is a valid g1 address and depends on the path", () => {
    const a = realmAddress("gno.land/r/test/flick");
    expect(isG1Address(a)).toBe(true);
    expect(realmAddress("gno.land/r/test/flick2")).not.toBe(a);
  });
});
