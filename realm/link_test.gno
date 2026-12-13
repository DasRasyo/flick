package flick

import (
	"chain"
	"strings"
	"testing"
)

func TestLinkHappyPath(cur realm, t *testing.T) {
	reset()
	sender, relayer, bob := tAddr("alice"), tAddr("relayer"), tAddr("bob")
	pk := testPubKeys["1"]

	lastID = 99
	testing.SetRealm(deposit(sender, oneGNOT+fee))
	id := CreateLink(cross(cur), pk, fee, 0, "happy birthday")
	eq(t, "id", id, 100)
	checkBooks(t)
	if !strings.Contains(EnvelopeOf(100), `"amount":1000000`) || !strings.Contains(EnvelopeOf(100), `"key":"`+pk+`"`) {
		t.Fatalf("EnvelopeOf: %s", EnvelopeOf(100))
	}

	// A relayer cannot redirect the envelope to someone else.
	testing.SetRealm(as(relayer))
	mustPanic(t, "invalid signature", func() {
		ClaimLink(cross(cur), 100, tAddr("thief"), sigFor(t, "1", 100, "bob"))
	})
	// A signature from another key does not work.
	mustPanic(t, "invalid signature", func() {
		ClaimLink(cross(cur), 100, bob, sigFor(t, "2", 100, "bob"))
	})
	mustPanic(t, "bad signature encoding", func() {
		ClaimLink(cross(cur), 100, bob, "zz")
	})
	mustPanic(t, "invalid recipient", func() {
		ClaimLink(cross(cur), 100, address("g1notanaddress"), sigFor(t, "1", 100, "bob"))
	})

	bob0, rel0 := bal(bob), bal(relayer)
	ClaimLink(cross(cur), 100, bob, sigFor(t, "1", 100, "bob"))
	eq(t, "bob received", bal(bob)-bob0, oneGNOT)
	eq(t, "relayer fee", bal(relayer)-rel0, fee)
	if EnvelopeOf(100) != "" {
		t.Fatalf("envelope not removed")
	}
	checkBooks(t)

	// Claiming again fails.
	mustPanic(t, "no such link envelope", func() {
		ClaimLink(cross(cur), 100, bob, sigFor(t, "1", 100, "bob"))
	})

	// Reusing the key later: the old signature cannot be replayed.
	lastID = 109
	testing.SetRealm(deposit(sender, oneGNOT+fee))
	id = CreateLink(cross(cur), pk, fee, 0, "")
	eq(t, "id", id, 110)
	testing.SetRealm(as(relayer))
	mustPanic(t, "invalid signature", func() {
		ClaimLink(cross(cur), 110, bob, sigFor(t, "1", 100, "bob"))
	})
	ClaimLink(cross(cur), 110, bob, sigFor(t, "1", 110, "bob"))
	checkBooks(t)
}

func TestLinkSameKeyTwice(cur realm, t *testing.T) {
	// Reusing a key is harmless: every signature is bound to one envelope id.
	reset()
	pk := testPubKeys["7"]
	testing.SetRealm(deposit(tAddr("alice"), oneGNOT+fee))
	id1 := CreateLink(cross(cur), pk, fee, 0, "")
	testing.SetRealm(deposit(tAddr("carol"), oneGNOT+fee))
	id2 := CreateLink(cross(cur), pk, fee, 0, "")
	if id1 == id2 {
		t.Fatalf("ids must differ")
	}
	testing.SetRealm(as(tAddr("alice")))
	Cancel(cross(cur), id1)
	testing.SetRealm(as(tAddr("carol")))
	Cancel(cross(cur), id2)
	checkBooks(t)
}

func TestLinkOtherChain(cur realm, t *testing.T) {
	reset()
	pk := testPubKeys["3"]
	lastID = 119
	testing.SetRealm(deposit(tAddr("alice"), oneGNOT+fee))
	CreateLink(cross(cur), pk, fee, 0, "")

	// The same signature is worthless on another chain (e.g. mainnet vs testnet).
	setChainID("gnoland-1")
	testing.SetRealm(as(tAddr("relayer")))
	mustPanic(t, "invalid signature", func() {
		ClaimLink(cross(cur), 120, tAddr("bob"), sigFor(t, "3", 120, "bob"))
	})
	setChainID("dev")
	testing.SetRealm(as(tAddr("relayer")))
	ClaimLink(cross(cur), 120, tAddr("bob"), sigFor(t, "3", 120, "bob"))
	checkBooks(t)
}

func TestLinkClaimAfterExpiryBeforeRefund(cur realm, t *testing.T) {
	reset()
	pk := testPubKeys["4"]
	lastID = 129
	testing.SetRealm(deposit(tAddr("alice"), oneGNOT+fee))
	CreateLink(cross(cur), pk, fee, 1, "")
	skip(2 * hour)
	testing.SetRealm(as(tAddr("relayer")))
	ClaimLink(cross(cur), 130, tAddr("bob"), sigFor(t, "4", 130, "bob"))
	checkBooks(t)
}

func TestLinkValidation(cur realm, t *testing.T) {
	reset()
	alice := tAddr("alice")
	pk := testPubKeys["8"]

	testing.SetRealm(offer(alice, ug(oneGNOT+fee)))
	mustPanic(t, "bad link public key", func() { CreateLink(cross(cur), "abcd", fee, 0, "") })
	mustPanic(t, "bad link public key", func() { CreateLink(cross(cur), strings.ToUpper(pk), fee, 0, "") })
	mustPanic(t, "relay fee below minimum", func() { CreateLink(cross(cur), pk, fee-1, 0, "") })
	mustPanic(t, "relay fee too high", func() { CreateLink(cross(cur), pk, capMinFee+1, 0, "") })
	mustPanic(t, "expiry must be between", func() { CreateLink(cross(cur), pk, fee, 721, "") })
	mustPanic(t, "expiry must be between", func() { CreateLink(cross(cur), pk, fee, -1, "") })
	mustPanic(t, "memo too long", func() { CreateLink(cross(cur), pk, fee, 0, strings.Repeat("a", 141)) })
	mustPanic(t, "control characters", func() { CreateLink(cross(cur), pk, fee, 0, "a\nb") })
	mustPanic(t, "control characters", func() { CreateLink(cross(cur), pk, fee, 0, "a\u0085b") })
	mustPanic(t, "bidirectional", func() { CreateLink(cross(cur), pk, fee, 0, "pay \u202egnot") })
	mustPanic(t, "bidirectional", func() { CreateLink(cross(cur), pk, fee, 0, "a\u200bb") })
	testing.SetRealm(deposit(alice, gnot/10+fee))
	zwj := CreateLink(cross(cur), pk, fee, 0, "thanks 👩‍💻 ❤️‍🔥")
	testing.SetRealm(as(alice))
	Cancel(cross(cur), zwj)
	testing.SetRealm(offer(alice, ug(oneGNOT+fee)))

	testing.SetRealm(offer(alice, ug(fee)))
	mustPanic(t, "attach more ugnot than the relay fee", func() { CreateLink(cross(cur), pk, fee, 0, "") })
	testing.SetRealm(offer(alice, ug(gnot/10+fee-1)))
	mustPanic(t, "amount below minimum", func() { CreateLink(cross(cur), pk, fee, 0, "") })
	testing.SetRealm(offer(alice, ug(500*gnot+fee+1)))
	mustPanic(t, "amount above maximum", func() { CreateLink(cross(cur), pk, fee, 0, "") })

	testing.SetRealm(offer(alice, nil))
	mustPanic(t, "attach ugnot", func() { CreateLink(cross(cur), pk, fee, 0, "") })
	testing.SetRealm(offer(alice, chain.Coins{{denom, oneGNOT + fee}, {"foo", 5}}))
	mustPanic(t, "only ugnot is accepted", func() { CreateLink(cross(cur), pk, fee, 0, "") })

	// A call routed through another realm may not attach coins.
	testing.SetRealm(testing.NewCodeRealm("gno.land/r/test/other"))
	testing.SetOriginSend(ug(oneGNOT + fee))
	mustPanic(t, "only direct user calls", func() { CreateLink(cross(cur), pk, fee, 0, "") })

	// Exactly the bounds work.
	testing.SetRealm(deposit(alice, gnot/10+fee))
	id1 := CreateLink(cross(cur), pk, fee, 720, "")
	testing.SetRealm(deposit(alice, 500*gnot+capMinFee))
	id2 := CreateLink(cross(cur), testPubKeys["9"], capMinFee, 1, "")
	checkBooks(t)
	testing.SetRealm(as(alice))
	Cancel(cross(cur), id1)
	Cancel(cross(cur), id2)
	checkBooks(t)
}
