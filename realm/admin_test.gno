package flick

import (
	"strings"
	"testing"
)

func TestPauseKeepsExitsOpen(cur realm, t *testing.T) {
	reset()
	alice, bot := tAddr("alice"), tAddr("bot")
	pk := testPubKeys["5"]

	lastID = 139
	testing.SetRealm(deposit(alice, gnot+fee))
	CreateLink(cross(cur), pk, fee, 0, "")
	testing.SetRealm(deposit(alice, gnot+fee))
	cid := CreateLink(cross(cur), testPubKeys["12"], fee, 1, "")
	testing.SetRealm(deposit(alice, gnot+fee))
	SendToHandle(cross(cur), "discord:8008", fee, 0, "", "")

	testing.SetRealm(deposit(alice, gnot+fee))
	cancelID := CreateLink(cross(cur), testPubKeys["10"], fee, 0, "")

	testing.SetRealm(as(alice))
	mustPanic(t, "only the admin", func() { SetPaused(cross(cur), true) })
	testing.SetRealm(as(tAddr("admin")))
	SetPaused(cross(cur), true)
	if !strings.Contains(Config(), `"paused":true`) {
		t.Fatalf("config: %s", Config())
	}

	testing.SetRealm(offer(alice, ug(gnot+fee)))
	mustPanic(t, "paused", func() { CreateLink(cross(cur), testPubKeys["13"], fee, 0, "") })
	mustPanic(t, "paused", func() { SendToHandle(cross(cur), "discord:8008", fee, 0, "", "") })
	mustPanic(t, "paused", func() { Pay(cross(cur), tAddr("bob"), "r1") })

	// Every way out still works.
	testing.SetRealm(as(alice))
	beforeCancel := bal(alice)
	Cancel(cross(cur), cancelID)
	eq(t, "cancel while paused", bal(alice)-beforeCancel, gnot+fee)
	checkBooks(t)
	testing.SetRealm(as(tAddr("relayer")))
	ClaimLink(cross(cur), 140, tAddr("bob"), sigFor(t, "5", 140, "bob"))
	testing.SetRealm(as(bot))
	Bind(cross(cur), "discord:8008", tAddr("ayse8"))
	skip(2 * hour)
	testing.SetRealm(as(tAddr("keeper")))
	Refund(cross(cur), cid)
	checkBooks(t)

	testing.SetRealm(as(tAddr("admin")))
	SetPaused(cross(cur), false)
	testing.SetRealm(deposit(alice, gnot+fee))
	id := CreateLink(cross(cur), testPubKeys["13"], fee, 0, "")
	testing.SetRealm(as(alice))
	Cancel(cross(cur), id)
	checkBooks(t)
}

func TestDefaultAttesterWindow(cur realm, t *testing.T) {
	reset()
	if limits.BindsPerDay != 500 || !strings.Contains(Config(), `"bindsPerDay":500`) {
		t.Fatalf("unexpected default: %s", Config())
	}
	bot := tAddr("bot")
	testing.SetRealm(as(bot))
	// Seed the first 499 successful links in this attester's current window.
	attesterBinds.set(bot.String(), itoa(now())+"|499")
	Bind(cross(cur), "discord:880500", tAddr("user500"))
	mustPanic(t, "daily bind limit", func() {
		Bind(cross(cur), "telegram:880501", tAddr("user501"))
	})
	if _, bound := getBinding("telegram:880501"); bound {
		t.Fatal("link created despite exhausted quota")
	}
	skip(24 * hour)
	testing.SetRealm(as(bot))
	Bind(cross(cur), "telegram:880501", tAddr("user501"))
	checkBooks(t)
}

func TestAdminLimits(cur realm, t *testing.T) {
	reset()
	testing.SetRealm(as(tAddr("mallory")))
	mustPanic(t, "only the admin", func() { SetLimit(cross(cur), "min_fee", 0) })
	mustPanic(t, "only the admin", func() { AddAttester(cross(cur), tAddr("mallory")) })
	mustPanic(t, "only the admin", func() { TransferAdmin(cross(cur), tAddr("mallory")) })

	testing.SetRealm(as(tAddr("admin")))
	mustPanic(t, "out of range", func() { SetLimit(cross(cur), "max_amount", 5_000*gnot+1) })
	mustPanic(t, "out of range", func() { SetLimit(cross(cur), "max_amount", gnot/10-1) })
	mustPanic(t, "out of range", func() { SetLimit(cross(cur), "min_amount", 0) })
	mustPanic(t, "out of range", func() { SetLimit(cross(cur), "min_amount", 500*gnot+1) })
	mustPanic(t, "out of range", func() { SetLimit(cross(cur), "min_fee", capMinFee+1) })
	mustPanic(t, "out of range", func() { SetLimit(cross(cur), "min_fee", -1) })
	mustPanic(t, "out of range", func() { SetLimit(cross(cur), "max_expiry_hours", capExpiryHours+1) })
	mustPanic(t, "out of range", func() { SetLimit(cross(cur), "max_expiry_hours", 24) }) // below default
	mustPanic(t, "out of range", func() { SetLimit(cross(cur), "default_expiry_hours", 0) })
	mustPanic(t, "out of range", func() { SetLimit(cross(cur), "max_pending_per_handle", 5_000*gnot+1) })
	mustPanic(t, "out of range", func() { SetLimit(cross(cur), "bind_daily_cap", capBindDaily+1) })
	mustPanic(t, "unknown limit", func() { SetLimit(cross(cur), "fee", 1) })

	mustPanic(t, "out of range", func() { SetLimit(cross(cur), "binding_daily_cap", 10_000*gnot+1) })
	SetLimit(cross(cur), "max_pending_per_handle", 2_000*gnot)
	eq(t, "raised pending limit", limits.MaxPendingPerHandle, 2_000*gnot)
	SetLimit(cross(cur), "max_pending_per_handle", 500*gnot)
	SetLimit(cross(cur), "max_amount", 50*gnot)
	SetLimit(cross(cur), "binding_daily_cap", 50*gnot)
	mustPanic(t, "must not exceed", func() { SetLimit(cross(cur), "max_amount", 60*gnot) })
	mustPanic(t, "at least max_amount", func() { SetLimit(cross(cur), "binding_daily_cap", 49*gnot) })
	mustPanic(t, "at least max_amount", func() { SetLimit(cross(cur), "bind_daily_cap", 49*gnot) })
	SetLimit(cross(cur), "binding_daily_cap", initialLimits.BindingDailyCap)
	SetLimit(cross(cur), "max_amount", initialLimits.MaxAmount)
	SetLimit(cross(cur), "min_fee", 30_000)
	if !strings.Contains(Config(), `"maxAmount":500000000`) || !strings.Contains(Config(), `"minFee":30000`) {
		t.Fatalf("config: %s", Config())
	}

	mustPanic(t, "https", func() { SetAppURL(cross(cur), "http://flick.example") })
	mustPanic(t, "unsupported", func() { SetAppURL(cross(cur), "https://x.example/a)b") })
	SetAppURL(cross(cur), "https://flick.example")
	if !strings.Contains(Render(""), "(https://flick.example)") {
		t.Fatalf("render lacks app url")
	}
}

func TestRaisedTransferLimits(cur realm, t *testing.T) {
	reset()
	testing.SetRealm(as(tAddr("admin")))
	const amount = 5_000 * gnot
	// Both daily limits must fit a single payment, including one sent before linking.
	SetLimit(cross(cur), "binding_daily_cap", 10_000*gnot)
	mustPanic(t, "must not exceed", func() { SetLimit(cross(cur), "max_amount", amount) })
	SetLimit(cross(cur), "bind_daily_cap", amount)
	SetLimit(cross(cur), "max_pending_per_handle", amount)
	SetLimit(cross(cur), "max_amount", amount)
	cfg := Config()
	for _, field := range []string{`"maxAmount":5000000000,`, `"maxPendingPerHandle":5000000000,`, `"bindingDailyCap":10000000000,`} {
		if !strings.Contains(cfg, field) {
			t.Fatalf("missing %s in %s", field, cfg)
		}
	}

	h := "telegram:985000"
	from, to := tAddr("raisedfrom"), tAddr("raisedto")
	start := bal(to)
	testing.SetRealm(deposit(from, amount+fee))
	SendToHandle(cross(cur), h, fee, 0, "", "")
	testing.SetRealm(offer(from, ug(gnot+fee)))
	mustPanic(t, "too much GNOT waiting", func() { SendToHandle(cross(cur), h, fee, 0, "", "") })
	testing.SetRealm(as(tAddr("bot")))
	Bind(cross(cur), h, to)
	eq(t, "delivered on linking", bal(to)-start, amount)
	eq(t, "shared window", currentBindWindowUsed(), amount)
	skip(1)
	testing.SetRealm(offer(from, ug(amount+fee+1)))
	mustPanic(t, "amount above maximum", func() { SendToHandle(cross(cur), h, fee, 0, "", "") })
	for i := 0; i < 2; i++ {
		testing.SetRealm(deposit(from, amount+fee))
		eq(t, "direct at raised limit", SendToHandle(cross(cur), h, fee, 0, "", ""), 0)
	}
	testing.SetRealm(deposit(from, gnot+fee))
	id := SendToHandle(cross(cur), h, fee, 0, "", "")
	if id == 0 {
		t.Fatal("payment above the raised daily cap must wait")
	}
	eq(t, "received after linking", bal(to)-start-amount, 10_000*gnot)
	checkBooks(t)
	testing.SetRealm(as(from))
	Cancel(cross(cur), id)
	checkBooks(t)
}

func TestBackupAttesterTiming(cur realm, t *testing.T) {
	reset()
	deployedAt = now()
	primary, backup, next := tAddr("firstsigner"), tAddr("sparesigner"), tAddr("newspare")
	testing.SetRealm(as(tAddr("admin")))
	AddAttester(cross(cur), primary)
	skip(72*hour - 1)
	testing.SetRealm(as(tAddr("admin")))
	eq(t, "backup one block before cutoff", AddAttester(cross(cur), backup), now())
	skip(1)
	testing.SetRealm(as(tAddr("admin")))
	eq(t, "at cutoff", AddAttester(cross(cur), next), now()+48*3600)
	RemoveAttester(cross(cur), primary)
	if IsAttester(primary) || !IsAttester(backup) || IsAttester(next) {
		t.Fatalf("wrong active signers at handover: %s", Attesters())
	}
	testing.SetRealm(as(backup))
	Bind(cross(cur), "telegram:720048", tAddr("handover"))
	skip(48*hour - 1)
	if IsAttester(next) {
		t.Fatal("replacement active too early")
	}
	skip(1)
	if !IsAttester(next) || !IsAttester(backup) {
		t.Fatal("replacement and backup should both be active")
	}
	checkBooks(t)
}

func TestAttestersAndAdminTransfer(cur realm, t *testing.T) {
	reset()
	deployedAt = now() // inside the bootstrap period: attesters are active at once
	newBot := tAddr("bot2")
	testing.SetRealm(as(newBot))
	mustPanic(t, "only an active attester", func() { Bind(cross(cur), "discord:9009", newBot) })

	testing.SetRealm(as(tAddr("admin")))
	mustPanic(t, "admin cannot be an attester", func() { AddAttester(cross(cur), tAddr("admin")) })
	AddAttester(cross(cur), newBot)
	mustPanic(t, "already an attester", func() { AddAttester(cross(cur), newBot) })
	if !IsAttester(newBot) || !strings.Contains(Attesters(), newBot.String()) {
		t.Fatalf("not attester: %s", Attesters())
	}
	testing.SetRealm(as(newBot))
	Bind(cross(cur), "discord:9009", tAddr("w9"))
	if !strings.Contains(BindingOf("discord:9009"), `"attester":"`+newBot.String()+`"`) {
		t.Fatalf("binding: %s", BindingOf("discord:9009"))
	}

	// A binding can only be revoked once its attester has been removed.
	testing.SetRealm(as(tAddr("admin")))
	mustPanic(t, "remove the attester", func() { RevokeBinding(cross(cur), "discord:9009") })
	RemoveAttester(cross(cur), newBot)
	mustPanic(t, "not an attester", func() { RemoveAttester(cross(cur), newBot) })
	RevokeBinding(cross(cur), "discord:9009")
	if AddressOf("discord:9009") != "" {
		t.Fatalf("binding not revoked")
	}
	mustPanic(t, "not bound", func() { RevokeBinding(cross(cur), "discord:9009") })
	testing.SetRealm(as(tAddr("mallory")))
	mustPanic(t, "only the admin", func() { RevokeBinding(cross(cur), "discord:9009") })
	testing.SetRealm(as(newBot))
	mustPanic(t, "only an active attester", func() { Bind(cross(cur), "discord:9010", newBot) })

	// After the bootstrap period, a new attester waits 2 days.
	deployedAt = now() - 4*day
	testing.SetRealm(as(tAddr("admin")))
	AddAttester(cross(cur), tAddr("bot3"))
	if IsAttester(tAddr("bot3")) {
		t.Fatalf("attester must not be active yet")
	}
	testing.SetRealm(as(tAddr("bot3")))
	mustPanic(t, "only an active attester", func() { Bind(cross(cur), "discord:9011", tAddr("w11")) })
	skip(2*24*hour + 1)
	testing.SetRealm(as(tAddr("bot3")))
	Bind(cross(cur), "discord:9011", tAddr("w11"))
	// Old bindings cannot be revoked even if their attester is removed.
	skip(7*24*hour + 1)
	testing.SetRealm(as(tAddr("admin")))
	RemoveAttester(cross(cur), tAddr("bot3"))
	mustPanic(t, "older than 7 days", func() { RevokeBinding(cross(cur), "discord:9011") })

	// Admin transfer takes two steps, and the proposed admin can't be made an attester.
	TransferAdmin(cross(cur), tAddr("admin2"))
	mustPanic(t, "admin cannot be an attester", func() { AddAttester(cross(cur), tAddr("admin2")) })
	SetPaused(cross(cur), false) // still admin until accepted
	testing.SetRealm(as(tAddr("mallory")))
	mustPanic(t, "only the proposed admin", func() { AcceptAdmin(cross(cur)) })
	testing.SetRealm(as(tAddr("admin2")))
	AcceptAdmin(cross(cur))
	testing.SetRealm(as(tAddr("admin")))
	mustPanic(t, "only the admin", func() { SetPaused(cross(cur), true) })
	testing.SetRealm(as(tAddr("admin2")))
	SetPaused(cross(cur), false)
	deployedAt = now()
}

func TestIntentSquatting(cur realm, t *testing.T) {
	reset()
	alice, mallory := tAddr("alice"), tAddr("mallory")
	const iid = "fedcba9876543210fedcba9876543210"
	// Mallory saw the intent id and uses it first: Alice is not blocked, and
	// the bot reading Alice's intent sees only Alice's send.
	testing.SetRealm(deposit(mallory, gnot/10+fee))
	mid := SendToHandle(cross(cur), "discord:777", fee, 0, iid, "")
	testing.SetRealm(deposit(alice, 3*gnot+fee))
	aid := SendToHandle(cross(cur), "discord:777", fee, 0, iid, "")
	if !strings.Contains(IntentStatus(alice, iid), `"amount":3000000`) || !strings.Contains(IntentStatus(mallory, iid), `"amount":100000`) {
		t.Fatalf("intents: %s / %s", IntentStatus(alice, iid), IntentStatus(mallory, iid))
	}
	testing.SetRealm(as(mallory))
	Cancel(cross(cur), mid)
	testing.SetRealm(as(alice))
	Cancel(cross(cur), aid)
	checkBooks(t)
}

func TestIDLists(t *testing.T) {
	s := ""
	for i := int64(1); i <= 5; i++ {
		s = addID(s, i*11)
	}
	if s != "11,22,33,44,55" || countIDs(s) != 5 || countIDs("") != 0 {
		t.Fatalf("addID: %s", s)
	}
	for _, c := range []struct {
		id   int64
		want string
	}{{33, "11,22,44,55"}, {11, "22,44,55"}, {55, "22,44"}, {4, "22,44"}, {2, "22,44"}, {22, "44"}, {44, ""}} {
		s = removeID(s, c.id)
		if s != c.want {
			t.Fatalf("removeID %d: got %q want %q", c.id, s, c.want)
		}
	}
}

func TestStoreCleanupAndBindLimits(cur realm, t *testing.T) {
	reset()
	alice, bot := tAddr("alice"), tAddr("bot")

	// Sender entries disappear when a sender has nothing open, so stores
	// don't grow with history.
	testing.SetRealm(deposit(tAddr("oneoff"), gnot/10+fee))
	id := CreateLink(cross(cur), testPubKeys["13"], fee, 0, "")
	if !senders.has(tAddr("oneoff").String()) {
		t.Fatalf("sender entry missing")
	}
	testing.SetRealm(as(tAddr("oneoff")))
	Cancel(cross(cur), id)
	if senders.has(tAddr("oneoff").String()) {
		t.Fatalf("empty sender entry kept")
	}

	// An attester can only make a limited number of bindings per day.
	testing.SetRealm(as(tAddr("admin")))
	SetLimit(cross(cur), "binds_per_day", 2)
	attesterBinds.remove(bot.String())
	testing.SetRealm(as(bot))
	Bind(cross(cur), "discord:880001", tAddr("w1"))
	Bind(cross(cur), "discord:880002", tAddr("w2"))
	mustPanic(t, "daily bind limit", func() { Bind(cross(cur), "discord:880003", tAddr("w3")) })
	skip(24*hour + 1)
	testing.SetRealm(as(bot))
	Bind(cross(cur), "discord:880003", tAddr("w3"))

	// GNOT that waited before a binding only competes for the global cap in
	// the binding's first 2 days; after that the per-binding cap applies.
	reset()
	testing.SetRealm(as(tAddr("admin")))
	SetLimit(cross(cur), "max_amount", 2*gnot)
	SetLimit(cross(cur), "bind_daily_cap", 2*gnot)
	bindWindowStart = now()
	bindWindowTotal = 2 * gnot // someone already used today's global window
	h := "discord:880010"
	testing.SetRealm(deposit(alice, 2*gnot+fee))
	SendToHandle(cross(cur), h, fee, 0, "", "")
	testing.SetRealm(as(bot))
	Bind(cross(cur), h, tAddr("w10"))
	if !strings.HasPrefix(PendingOf(h), `{"count":1,`) {
		t.Fatalf("should wait while the global window is full: %s", PendingOf(h))
	}
	skip(2*24*hour + 1)
	bindWindowStart = now()
	bindWindowTotal = 2 * gnot // still full: doesn't matter after 2 days
	testing.SetRealm(as(tAddr("relayer")))
	eq(t, "delivered under the per-binding cap", int64(ClaimPending(cross(cur), h, 5)), 1)
	checkBooks(t)

	// An envelope that doesn't fit today's cap doesn't block smaller ones
	// behind it, and keeps its place.
	reset()
	testing.SetRealm(as(tAddr("admin")))
	SetLimit(cross(cur), "max_amount", 2*gnot)
	SetLimit(cross(cur), "bind_daily_cap", 2*gnot)
	q := "discord:880020"
	var ids []int64
	for _, amt := range []int64{15 * gnot / 10, gnot, 3 * gnot / 10} {
		testing.SetRealm(deposit(alice, amt+fee))
		ids = append(ids, SendToHandle(cross(cur), q, fee, 0, "", ""))
	}
	testing.SetRealm(as(bot))
	Bind(cross(cur), q, tAddr("w20"))
	if PendingOf(q) != `{"count":1,"total":1000000,"ids":[`+itoa(ids[1])+`]}` {
		t.Fatalf("queue after bind: %s", PendingOf(q))
	}
	checkBooks(t)
	testing.SetRealm(as(alice))
	Cancel(cross(cur), ids[1])
	checkBooks(t)
}

func TestBindingBuckets(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 2000; i++ {
		bk := bindings.bucketOf("discord:" + itoa(int64(1000+i)))
		seen[bk] = true
	}
	if len(seen) != 64 {
		t.Fatalf("bindings should spread over 64 buckets, got %d", len(seen))
	}
	if len(senders.bucketOf("g1x")) != 1 {
		t.Fatalf("default stores keep 16 one-hex-digit buckets")
	}
}
