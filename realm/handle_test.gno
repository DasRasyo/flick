package flick

import (
	"strings"
	"testing"
)

const intentA = "0123456789abcdef0123456789abcdef"

func TestDefaultSendAndPendingLimits(cur realm, t *testing.T) {
	reset()
	if !strings.Contains(Config(), `"maxAmount":500000000`) || !strings.Contains(Config(), `"maxPendingPerHandle":500000000`) {
		t.Fatalf("unexpected send limits: %s", Config())
	}
	h := "discord:980500"
	from, to := tAddr("limitfrom"), tAddr("limitto")
	testing.SetRealm(offer(from, ug(500*gnot+fee+1)))
	mustPanic(t, "amount above maximum", func() { SendToHandle(cross(cur), h, fee, 0, "", "") })
	testing.SetRealm(deposit(from, 500*gnot+fee))
	SendToHandle(cross(cur), h, fee, 0, "", "")
	testing.SetRealm(offer(tAddr("otherfrom"), ug(gnot/10+fee)))
	mustPanic(t, "too much GNOT waiting", func() { SendToHandle(cross(cur), h, fee, 0, "", "") })
	checkBooks(t)
	start := bal(to)
	testing.SetRealm(as(tAddr("bot")))
	Bind(cross(cur), h, to)
	eq(t, "full pending amount delivered", bal(to)-start, 500*gnot)
	checkBooks(t)
}

func TestDefaultBindingDailyCap(cur realm, t *testing.T) {
	reset()
	if limits.BindingDailyCap != 1_000*gnot || !strings.Contains(Config(), `"bindingDailyCap":1000000000`) {
		t.Fatalf("unexpected binding limit: %s", Config())
	}
	handle := "telegram:981000"
	from, to := tAddr("dailyfrom"), tAddr("dailyto")
	testing.SetRealm(as(tAddr("bot")))
	Bind(cross(cur), handle, to)
	skip(1)
	start := bal(to)
	for i := 0; i < 2; i++ {
		testing.SetRealm(deposit(from, 500*gnot+fee))
		eq(t, "direct payment", SendToHandle(cross(cur), handle, fee, 0, "", ""), 0)
	}
	eq(t, "received at the cap", bal(to)-start, 1_000*gnot)
	testing.SetRealm(deposit(from, gnot+fee))
	if SendToHandle(cross(cur), handle, fee, 0, "", "") == 0 {
		t.Fatal("payment above the cap must wait")
	}
	testing.SetRealm(as(tAddr("relayer")))
	mustPanic(t, "daily bind cap reached", func() { ClaimPending(cross(cur), handle, 1) })
	eq(t, "separate global window", currentBindWindowUsed(), 0)
	checkBooks(t)
	skip(24 * hour)
	testing.SetRealm(as(tAddr("relayer")))
	eq(t, "released in next window", int64(ClaimPending(cross(cur), handle, 1)), 1)
	eq(t, "received after reset", bal(to)-start, 1_001*gnot)
	checkBooks(t)
}

func TestHandleSendBindDirect(cur realm, t *testing.T) {
	reset()
	alice, bot, sam := tAddr("alice"), tAddr("bot"), tAddr("sam")
	h := "discord:1001"

	// Unbound handle: the GNOT waits.
	testing.SetRealm(deposit(alice, 5*gnot+fee))
	id := SendToHandle(cross(cur), h, fee, 0, intentA, "for you")
	if id == 0 {
		t.Fatalf("expected an envelope")
	}
	if !strings.Contains(IntentStatus(alice, intentA), `"envelope":`+itoa(id)) {
		t.Fatalf("intent: %s", IntentStatus(alice, intentA))
	}
	if PendingOf(h) != `{"count":1,"total":5000000,"ids":[`+itoa(id)+`]}` {
		t.Fatalf("pending: %s", PendingOf(h))
	}
	checkBooks(t)
	page := Render("e/" + itoa(id))
	for _, want := range []string{"- **For:** a Discord user (ID 1001)\n", "- **Note:** for you\n", "Waiting for this Discord user. If it’s you"} {
		if !strings.Contains(page, want) {
			t.Fatalf("render handle lacks %q: %s", want, page)
		}
	}
	mustPanic(t, "no such link envelope", func() {
		ClaimLink(cross(cur), id, sam, strings.Repeat("00", 64))
	})

	// The intent id cannot be reused.
	testing.SetRealm(offer(alice, ug(gnot+fee)))
	mustPanic(t, "intent id already used", func() { SendToHandle(cross(cur), h, fee, 0, intentA, "") })
	mustPanic(t, "bad intent id", func() { SendToHandle(cross(cur), h, fee, 0, "xyz", "") })
	mustPanic(t, "bad intent id", func() { SendToHandle(cross(cur), h, fee, 0, strings.ToUpper(intentA), "") })

	// Only an attester may bind.
	testing.SetRealm(as(tAddr("mallory")))
	mustPanic(t, "only an active attester", func() { Bind(cross(cur), h, tAddr("mallory")) })

	// The attester binds: pending is paid, the fee covers the attester's gas.
	sam0, bot0 := bal(sam), bal(bot)
	testing.SetRealm(as(bot))
	Bind(cross(cur), h, sam)
	eq(t, "pending payment received", bal(sam)-sam0, 5*gnot)
	eq(t, "bot fee", bal(bot)-bot0, fee)
	if AddressOf(h) != sam.String() {
		t.Fatalf("binding: %s", AddressOf(h))
	}
	if PendingOf(h) != `{"count":0,"total":0,"ids":[]}` {
		t.Fatalf("pending after bind: %s", PendingOf(h))
	}
	checkBooks(t)

	// A binding can never be overwritten by an attester.
	testing.SetRealm(as(bot))
	mustPanic(t, "already bound", func() { Bind(cross(cur), h, tAddr("mallory")) })

	// Bound handle: delivered at once, relay fee returned to the sender.
	sam0 = bal(sam)
	alice0 := bal(alice)
	testing.SetRealm(deposit(alice, 2*gnot+fee))
	id = SendToHandle(cross(cur), h, fee, 0, "", "")
	eq(t, "direct id", id, 0)
	eq(t, "direct payment received", bal(sam)-sam0, 2*gnot)
	eq(t, "fee back to alice", bal(alice)-alice0, fee)
	checkBooks(t)

	// A bound handle accepts fee 0.
	testing.SetRealm(deposit(alice, gnot))
	SendToHandle(cross(cur), h, 0, 0, "", "")
	checkBooks(t)
}

func TestHandleBatches(cur realm, t *testing.T) {
	reset()
	alice, bot, relayer, zed := tAddr("alice"), tAddr("bot"), tAddr("relayer"), tAddr("zed")
	h := "telegram:2002"
	small := gnot / 10

	for i := 0; i < 25; i++ {
		testing.SetRealm(deposit(alice, small+fee))
		SendToHandle(cross(cur), h, fee, 0, "", "")
	}
	checkBooks(t)

	testing.SetRealm(as(tAddr("anyone")))
	mustPanic(t, "not bound", func() { ClaimPending(cross(cur), h, 5) })

	zed0 := bal(zed)
	testing.SetRealm(as(bot))
	Bind(cross(cur), h, zed)
	eq(t, "first batch", bal(zed)-zed0, 5*small)
	if !strings.HasPrefix(PendingOf(h), `{"count":20,`) {
		t.Fatalf("pending: %s", PendingOf(h))
	}
	checkBooks(t)

	testing.SetRealm(as(relayer))
	mustPanic(t, "max must be between", func() { ClaimPending(cross(cur), h, 0) })
	mustPanic(t, "max must be between", func() { ClaimPending(cross(cur), h, 21) })
	rel0 := bal(relayer)
	eq(t, "claimed", int64(ClaimPending(cross(cur), h, 3)), 3)
	eq(t, "claimed", int64(ClaimPending(cross(cur), h, 20)), 17)
	eq(t, "zed total", bal(zed)-zed0, 25*small)
	eq(t, "relayer fees", bal(relayer)-rel0, 20*fee)
	mustPanic(t, "nothing waiting", func() { ClaimPending(cross(cur), h, 20) })
	checkBooks(t)
}

func TestHandleCaps(cur realm, t *testing.T) {
	reset()
	alice, bot := tAddr("alice"), tAddr("bot")

	// At most 100 envelopes may wait for one handle.
	h := "discord:3003"
	b0, b1 := tAddr("bulk0"), tAddr("bulk1")
	for i := 0; i < maxPendingCount/2; i++ {
		testing.SetRealm(deposit(b0, gnot/10+fee))
		SendToHandle(cross(cur), h, fee, 0, "", "")
		testing.SetRealm(deposit(b1, gnot/10+fee))
		SendToHandle(cross(cur), h, fee, 0, "", "")
	}
	testing.SetRealm(offer(alice, ug(gnot/10+fee)))
	mustPanic(t, "too many envelopes", func() { SendToHandle(cross(cur), h, fee, 0, "", "") })
	checkBooks(t)

	// At most 100 open envelopes per sender.
	for i := 0; i < maxOpenPerSender/2; i++ {
		testing.SetRealm(deposit(b0, gnot/10+fee))
		SendToHandle(cross(cur), "discord:3010", fee, 0, "", "")
	}
	testing.SetRealm(offer(b0, ug(gnot/10+fee)))
	mustPanic(t, "too many open envelopes", func() { CreateLink(cross(cur), testPubKeys["6"], fee, 0, "") })
	testing.SetRealm(as(tAddr("bot")))
	Bind(cross(cur), "discord:3010", tAddr("h10owner"))
	ClaimPending(cross(cur), "discord:3010", 20)
	ClaimPending(cross(cur), "discord:3010", 20)
	ClaimPending(cross(cur), "discord:3010", 20)
	testing.SetRealm(deposit(b0, gnot/10+fee))
	id := CreateLink(cross(cur), testPubKeys["6"], fee, 0, "")
	testing.SetRealm(as(b0))
	Cancel(cross(cur), id)
	checkBooks(t)

	// Total waiting per handle is capped.
	testing.SetRealm(as(tAddr("admin")))
	SetLimit(cross(cur), "max_pending_per_handle", 3*gnot)
	h2 := "discord:3004"
	testing.SetRealm(deposit(alice, 2*gnot+fee))
	SendToHandle(cross(cur), h2, fee, 0, "", "")
	testing.SetRealm(offer(alice, ug(gnot+fee+1)))
	mustPanic(t, "too much GNOT waiting", func() { SendToHandle(cross(cur), h2, fee, 0, "", "") })
	testing.SetRealm(deposit(alice, gnot+fee))
	SendToHandle(cross(cur), h2, fee, 0, "", "")
	checkBooks(t)

	// Recently linked handles: payouts count toward the daily bind cap.
	testing.SetRealm(as(tAddr("admin")))
	SetLimit(cross(cur), "max_amount", 2*gnot)
	SetLimit(cross(cur), "bind_daily_cap", 4*gnot)
	bindWindowStart -= 25 * 3600 // fresh window
	testing.SetRealm(as(bot))
	Bind(cross(cur), h2, tAddr("h2owner")) // pays 3 GNOT, window 3/4
	if PendingOf(h2) != `{"count":0,"total":0,"ids":[]}` {
		t.Fatalf("h2 not paid: %s", PendingOf(h2))
	}
	h3 := "discord:3005"
	testing.SetRealm(deposit(alice, 2*gnot+fee))
	SendToHandle(cross(cur), h3, fee, 0, "", "")
	testing.SetRealm(as(bot))
	Bind(cross(cur), h3, tAddr("h3owner")) // bound, but 2 GNOT would exceed the window: stays pending
	if AddressOf(h3) != tAddr("h3owner").String() || !strings.HasPrefix(PendingOf(h3), `{"count":1,`) {
		t.Fatalf("h3: %s %s", AddressOf(h3), PendingOf(h3))
	}
	testing.SetRealm(as(tAddr("relayer")))
	mustPanic(t, "daily bind cap reached", func() { ClaimPending(cross(cur), h3, 20) })

	// A stolen attester key could pre-link an empty handle; sends to it then
	// count toward that binding's own daily cap and wait once it is used up.
	testing.SetRealm(as(tAddr("admin")))
	SetLimit(cross(cur), "max_amount", gnot)
	SetLimit(cross(cur), "binding_daily_cap", gnot)
	testing.SetRealm(as(bot))
	Bind(cross(cur), "discord:3006", tAddr("h6owner"))
	testing.SetRealm(deposit(alice, 8*gnot/10+fee))
	if id := SendToHandle(cross(cur), "discord:3006", fee, 0, "", ""); id != 0 {
		t.Fatalf("send within the cap must be direct")
	}
	testing.SetRealm(deposit(alice, gnot/2+fee))
	if id := SendToHandle(cross(cur), "discord:3006", fee, 0, "", ""); id == 0 {
		t.Fatalf("send to a new binding over the cap must wait")
	}
	testing.SetRealm(deposit(alice, 2*gnot/10+fee))
	if id := SendToHandle(cross(cur), "discord:3006", fee, 0, "", ""); id != 0 {
		t.Fatalf("a smaller send that still fits must be direct")
	}
	// Sending to your own fresh binding never touches the global window.
	used := currentBindWindowUsed()
	testing.SetRealm(deposit(tAddr("h6owner"), gnot/10+fee))
	SendToHandle(cross(cur), "discord:3006", fee, 0, "", "")
	if currentBindWindowUsed() != used {
		t.Fatalf("post-bind sends must not use the global window")
	}
	checkBooks(t)

	// Next window: the waiting GNOT can be delivered.
	skip(24*hour + 1)
	testing.SetRealm(as(tAddr("relayer")))
	eq(t, "h3 delivered", int64(ClaimPending(cross(cur), h3, 20)), 1)
	eq(t, "h6 delivered", int64(ClaimPending(cross(cur), "discord:3006", 20)), 2)

	// The cap only counts what is actually paid: parking a large amount on a
	// handle, binding it and cancelling does not burn the window.
	h7 := "discord:3007"
	bindWindowStart -= 25 * 3600 // fresh window
	testing.SetRealm(deposit(alice, gnot/2+fee))
	SendToHandle(cross(cur), h7, fee, 0, "", "")
	testing.SetRealm(as(tAddr("admin")))
	SetLimit(cross(cur), "max_pending_per_handle", 200*gnot)
	SetLimit(cross(cur), "binding_daily_cap", 50*gnot)
	SetLimit(cross(cur), "max_amount", 4*gnot)
	testing.SetRealm(deposit(alice, 4*gnot+fee))
	big := SendToHandle(cross(cur), h7, fee, 0, "", "")
	testing.SetRealm(as(bot))
	Bind(cross(cur), h7, tAddr("h7owner")) // pays only the 0.5 GNOT envelope
	testing.SetRealm(as(alice))
	Cancel(cross(cur), big)
	if currentBindWindowUsed() != gnot/2 {
		t.Fatalf("window used: %d", currentBindWindowUsed())
	}

	// After probation, a binding is no longer capped.
	skip(7*24*hour + 1)
	testing.SetRealm(deposit(alice, 3*gnot))
	if id := SendToHandle(cross(cur), h3, 0, 0, "", ""); id != 0 {
		t.Fatalf("old binding must receive directly")
	}
	checkBooks(t)

	// Clean up the 100 small envelopes so later tests start lighter.
	reset()
	testing.SetRealm(as(bot))
	Bind(cross(cur), h, tAddr("h1owner"))
	for i := 0; i < 5; i++ {
		ClaimPending(cross(cur), h, 20)
	}
	checkBooks(t)
}

func TestHandleValidation(cur realm, t *testing.T) {
	reset()
	testing.SetRealm(offer(tAddr("alice"), ug(gnot+fee)))
	for _, h := range []string{"discord:abc", "foo:1", "discord:", "discord:01", "discord", "Discord:1", "discord:1:2", "x:" + strings.Repeat("1", 33)} {
		hh := h
		mustPanic(t, "bad handle", func() { SendToHandle(cross(cur), hh, fee, 0, "", "") })
	}
	testing.SetRealm(as(tAddr("bot")))
	mustPanic(t, "invalid recipient", func() { Bind(cross(cur), "discord:4004", address("nope")) })
	mustPanic(t, "recipient cannot be this realm", func() { Bind(cross(cur), "discord:4004", self()) })
}

func TestRebind(cur realm, t *testing.T) {
	reset()
	h := "discord:5005"
	old, nw := tAddr("oldwallet"), tAddr("newwallet")
	testing.SetRealm(as(tAddr("bot")))
	Bind(cross(cur), h, old)

	testing.SetRealm(as(tAddr("bot")))
	mustPanic(t, "only the bound address", func() { Rebind(cross(cur), h, tAddr("bot")) })
	testing.SetRealm(as(old))
	mustPanic(t, "already bound to this address", func() { Rebind(cross(cur), h, old) })
	Rebind(cross(cur), h, nw)
	if AddressOf(h) != nw.String() {
		t.Fatalf("rebind failed")
	}
	nw0 := bal(nw)
	testing.SetRealm(deposit(tAddr("alice"), gnot))
	SendToHandle(cross(cur), h, 0, 0, "", "")
	eq(t, "new wallet got", bal(nw)-nw0, gnot)
	testing.SetRealm(as(old))
	mustPanic(t, "only the bound address", func() { Rebind(cross(cur), h, old) })
	testing.SetRealm(as(tAddr("anyone")))
	mustPanic(t, "not bound", func() { Rebind(cross(cur), "discord:5006", old) })
	checkBooks(t)
}

func TestBindAndSendInSameBlock(cur realm, t *testing.T) {
	reset()
	from, to := tAddr("samefrom"), tAddr("sameto")
	h := "telegram:981001"
	start := bal(to)
	testing.SetRealm(deposit(from, gnot+fee))
	SendToHandle(cross(cur), h, fee, 0, "", "")
	testing.SetRealm(as(tAddr("bot")))
	Bind(cross(cur), h, to)
	eq(t, "waiting before binding", currentBindWindowUsed(), gnot)
	for i := 0; i < 2; i++ {
		testing.SetRealm(deposit(from, 500*gnot+fee))
		eq(t, "delivered after binding", SendToHandle(cross(cur), h, fee, 0, "", ""), 0)
	}
	testing.SetRealm(deposit(from, gnot+fee))
	id := SendToHandle(cross(cur), h, fee, 0, "", "")
	if id == 0 {
		t.Fatal("over the daily limit, payment must wait")
	}
	testing.SetRealm(as(tAddr("relayer")))
	mustPanic(t, "daily bind cap reached", func() { ClaimPending(cross(cur), h, 1) })
	eq(t, "only pre-bind payments count globally", currentBindWindowUsed(), gnot)
	eq(t, "received today", bal(to)-start, 1_001*gnot)
	checkBooks(t)
	skip(24 * hour)
	testing.SetRealm(as(tAddr("relayer")))
	eq(t, "released tomorrow", int64(ClaimPending(cross(cur), h, 1)), 1)
	eq(t, "new global window untouched", currentBindWindowUsed(), 0)
	eq(t, "total delivered", bal(to)-start, 1_002*gnot)
	checkBooks(t)
}

// Verify the split across wallets independently of the queue's own totals.
func TestMixedHandleSettlement(cur realm, t *testing.T) {
	reset()
	limits.MinFee = initialLimits.MinFee
	f := limits.MinFee
	h := "discord:7719911"
	from, bot, relay := tAddr("mixedfrom"), tAddr("bot"), tAddr("mixedrelay")
	first, second := tAddr("mixedfirst"), tAddr("mixedsecond")
	sender0, bot0, relay0 := bal(from), bal(bot), bal(relay)
	first0, second0, escrow0 := bal(first), bal(second), bal(self())
	var ids [22]int64
	for i := int64(1); i <= 21; i++ {
		expiry := int64(24)
		if i == 2 || i == 12 || i == 20 {
			expiry = 1
		}
		testing.SetRealm(deposit(from, i*gnot+f))
		ids[i] = SendToHandle(cross(cur), h, f, expiry, "", "")
	}
	eq(t, "initial escrow", bal(self())-escrow0, 231*gnot+21*f)
	checkBooks(t)
	testing.SetRealm(as(from))
	for _, i := range []int{1, 11, 21} {
		Cancel(cross(cur), ids[i])
	}
	eq(t, "cancelled with fees", bal(from)-sender0, 33*gnot+3*f)
	checkBooks(t)
	skip(hour)
	testing.SetRealm(as(relay))
	for _, i := range []int{2, 12, 20} {
		Refund(cross(cur), ids[i])
	}
	eq(t, "returned principal and cancellation fees", bal(from)-sender0, 67*gnot+3*f)
	eq(t, "refund fees", bal(relay)-relay0, 3*f)
	checkBooks(t)
	testing.SetRealm(as(bot))
	Bind(cross(cur), h, first)
	eq(t, "bind delivers 3 through 7", bal(first)-first0, 25*gnot)
	eq(t, "binding fees", bal(bot)-bot0, 5*f)
	checkBooks(t)
	testing.SetRealm(as(first))
	Rebind(cross(cur), h, second)
	testing.SetRealm(as(relay))
	for i := 0; i < 2; i++ {
		eq(t, "batch size", int64(ClaimPending(cross(cur), h, 5)), 5)
		checkBooks(t)
	}
	eq(t, "old address unchanged", bal(first)-first0, 25*gnot)
	eq(t, "new address", bal(second)-second0, 139*gnot)
	eq(t, "refund and delivery fees", bal(relay)-relay0, 13*f)
	eq(t, "escrow settled", bal(self()), escrow0)
}
