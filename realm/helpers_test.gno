package flick

import (
	"chain"
	"chain/banker"
	"chain/runtime"
	"fmt"
	"strings"
	"testing"
)

const testPath = "gno.land/r/test/flick"

// tAddr returns a stable, valid test address for a name. tools/testsigs
// derives the same addresses when it signs claim messages.
func tAddr(name string) address {
	return chain.PackageAddress("gno.land/r/test/" + name)
}

func self() address { return chain.PackageAddress(testPath) }

func bal(a address) int64 {
	return banker.NewReadonlyBanker().GetCoin(a, denom)
}

// testing.SetRealm only takes effect when called directly in the test
// function, so these helpers prepare coins and return the realm to set:
//	testing.SetRealm(as(a))

// as makes the next call a direct user call from a, attaching nothing.
func as(a address) runtime.Realm {
	testing.SetOriginSend(nil)
	return testing.NewUserRealm(a)
}

// deposit makes the next call a direct user call from a that attaches amt
// ugnot, and credits the realm as the chain would. Use only for calls that
// are expected to succeed (a failed tx would revert the transfer).
func deposit(a address, amt int64) runtime.Realm {
	testing.IssueCoins(self(), chain.Coins{{denom, amt}})
	testing.SetOriginSend(chain.Coins{{denom, amt}})
	return testing.NewUserRealm(a)
}

// offer is deposit without crediting the realm: for calls expected to fail.
func offer(a address, coins chain.Coins) runtime.Realm {
	testing.SetOriginSend(coins)
	return testing.NewUserRealm(a)
}

func ug(amt int64) chain.Coins { return chain.Coins{{denom, amt}} }

func mustPanic(t *testing.T, want string, fn func()) {
	t.Helper()
	r := revive(fn)
	if r == nil {
		t.Fatalf("expected panic containing %q, got none", want)
	}
	if got := fmt.Sprint(r); !strings.Contains(got, want) {
		t.Fatalf("expected panic containing %q, got %q", want, got)
	}
}

func eq(t *testing.T, what string, got, want int64) {
	t.Helper()
	if got != want {
		t.Fatalf("%s: got %d, want %d", what, got, want)
	}
}

func sigFor(t *testing.T, key string, id int64, to string) string {
	t.Helper()
	s, ok := testSigs[key+"/"+itoa(id)+"/"+to]
	if !ok {
		t.Fatalf("missing test signature %s %d %s: add it to tools/testsigs/needed.txt", key, id, to)
	}
	return s
}

// checkBooks asserts the realm holds exactly what its open envelopes owe and
// that every index agrees with the envelopes.
func checkBooks(t *testing.T) {
	t.Helper()
	var owed int64
	open := 0
	envelopes.each(0, func(env *Envelope) bool {
		owed += env.Amount + env.Fee
		open++
		ids, ok := senders.get(env.Sender.String())
		if !ok || !containsID(decodeIDs(ids), env.ID) {
			t.Fatalf("envelope %d missing from its sender's list", env.ID)
		}
		if env.Kind == kindHandle {
			pl := getPending(env.Key)
			if pl == nil || !containsID(pl.IDs, env.ID) {
				t.Fatalf("handle envelope %d missing from pending list", env.ID)
			}
		}
		return false
	})
	eq(t, "realm balance vs open envelopes", bal(self()), owed)
	eq(t, "envelope count", int64(envelopes.size()), int64(open))

	// Every pending list must match its envelopes.
	eachEntry(&pending.s, func(handle, v string) {
		pl := decodePending(v)
		var total int64
		for _, id := range pl.IDs {
			env := getEnvelope(id)
			if env == nil || env.Key != handle || env.Kind != kindHandle {
				t.Fatalf("pending list of %s points to a bad envelope %d", handle, id)
			}
			total += env.Amount
		}
		if len(pl.IDs) == 0 {
			t.Fatalf("empty pending list kept for %s", handle)
		}
		eq(t, "pending total of "+handle, pl.Total, total)
	})
	// Every sender list must point to that sender's open envelopes.
	eachEntry(&senders.s, func(sender, v string) {
		for _, id := range decodeIDs(v) {
			env := getEnvelope(id)
			if env == nil || env.Sender.String() != sender {
				t.Fatalf("sender list of %s points to a bad envelope %d", sender, id)
			}
		}
	})
}

func eachEntry(s *store, fn func(k, v string)) {
	s.buckets.Iterate("", "", func(_ string, b any) bool {
		for k, v := range b.(*bucket).m {
			fn(k, v)
		}
		return false
	})
}

func containsID(ids []int64, id int64) bool {
	for _, x := range ids {
		if x == id {
			return true
		}
	}
	return false
}

// Capture deployed defaults before any admin test changes the limits.
var initialLimits = limits

// reset restores the deployed defaults except for the test relay fee.
func reset() {
	admin = tAddr("admin")
	paused = false
	limits = initialLimits
	limits.MinFee = fee
	attesters.Set(tAddr("bot").String(), int64(0))
	// Each test function starts its own clock, so windows from earlier tests
	// could otherwise look like they are in the future.
	bindWindowStart, bindWindowTotal = 0, 0
}

func setChainID(id string) {
	ctx := testing.GetContext()
	ctx.ChainID = id
	testing.SetContext(ctx)
}

const (
	fee     = gnot / 50  // 0.02 GNOT
	hour    = int64(720) // blocks per hour at 5s
	oneGNOT = gnot
)

// skip advances blocks (5s each). testing.SkipHeights clears the chain id,
// so it is restored afterwards.
func skip(blocks int64) {
	id := testing.GetContext().ChainID
	testing.SkipHeights(blocks)
	setChainID(id)
}
