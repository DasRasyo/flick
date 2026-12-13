package flick

import (
	"strings"
	"testing"
)

func TestPay(cur realm, t *testing.T) {
	reset()
	payer, recipient := tAddr("payer"), tAddr("recipient")
	realm0 := bal(self())
	before := bal(recipient)

	testing.SetRealm(deposit(payer, 3*gnot))
	Pay(cross(cur), recipient, "dinner-42")
	eq(t, "forwarded", bal(recipient)-before, 3*gnot)
	eq(t, "realm keeps nothing", bal(self()), realm0)
	if !strings.Contains(PayStatus(recipient, "dinner-42"), `"total":3000000,"count":1`) {
		t.Fatalf("status: %s", PayStatus(recipient, "dinner-42"))
	}

	// Paying the same reference to someone else does not touch the recipient's record.
	testing.SetRealm(deposit(payer, gnot))
	Pay(cross(cur), tAddr("other"), "dinner-42")
	testing.SetRealm(deposit(tAddr("payer2"), gnot))
	Pay(cross(cur), recipient, "dinner-42")
	if !strings.Contains(PayStatus(recipient, "dinner-42"), `"total":4000000,"count":2`) {
		t.Fatalf("status: %s", PayStatus(recipient, "dinner-42"))
	}
	if PayStatus(recipient, "unknown") != "" {
		t.Fatalf("expected empty status")
	}

	testing.SetRealm(offer(payer, ug(gnot)))
	mustPanic(t, "bad payment reference", func() { Pay(cross(cur), recipient, "") })
	mustPanic(t, "bad payment reference", func() { Pay(cross(cur), recipient, "a b") })
	mustPanic(t, "bad payment reference", func() { Pay(cross(cur), recipient, strings.Repeat("a", 65)) })
	mustPanic(t, "recipient cannot be this realm", func() { Pay(cross(cur), self(), "x") })
	mustPanic(t, "invalid recipient", func() { Pay(cross(cur), address("bad"), "x") })
	testing.SetRealm(offer(payer, nil))
	mustPanic(t, "attach ugnot", func() { Pay(cross(cur), recipient, "x") })
	checkBooks(t)
}

func TestPayIfUnchanged(cur realm, t *testing.T) {
	reset()
	first, second, recipient := tAddr("payer"), tAddr("payer2"), tAddr("recipient")
	before := bal(recipient)
	testing.SetRealm(deposit(first, gnot))
	PayIfUnchanged(cross(cur), recipient, "shared", 0)
	testing.SetRealm(offer(second, ug(gnot)))
	mustPanic(t, "payment total changed", func() {
		PayIfUnchanged(cross(cur), recipient, "shared", 0)
	})
	mustPanic(t, "invalid payment total", func() {
		PayIfUnchanged(cross(cur), recipient, "shared", -1)
	})
	eq(t, "one transfer after competing approvals", bal(recipient)-before, gnot)
	if !strings.Contains(PayStatus(recipient, "shared"), `"total":1000000,"count":1`) {
		t.Fatalf("stale approval modified the record")
	}
	testing.SetRealm(deposit(second, 2*gnot))
	PayIfUnchanged(cross(cur), recipient, "shared", gnot)
	eq(t, "updated total accepted", bal(recipient)-before, 3*gnot)
	checkBooks(t)
}

func TestSharedRequestReceipt(cur realm, t *testing.T) {
	reset()
	first, last, to := tAddr("payer"), tAddr("payer2"), tAddr("recipient")
	start, held := bal(to), bal(self())
	testing.SetRealm(deposit(first, gnot/2))
	Pay(cross(cur), to, "split-lunch")
	testing.SetRealm(deposit(last, 2*gnot))
	PayIfUnchanged(cross(cur), to, "split-lunch", gnot/2)
	status := PayStatus(to, "split-lunch")
	if !strings.Contains(status, `"total":2500000,"count":2,"lastPayer":"`+last.String()+`"`) {
		t.Fatalf("unexpected payment receipt: %s", status)
	}
	eq(t, "combined amount received", bal(to)-start, 5*gnot/2)
	eq(t, "no retained payment", bal(self()), held)
	checkBooks(t)
}

func TestPruning(cur realm, t *testing.T) {
	reset()
	payer := tAddr("pruner")
	// Fill one bucket's worth of payments, age them, and check that a later
	// write in any bucket removes stale records from its own bucket.
	for i := 0; i < 40; i++ {
		testing.SetRealm(deposit(payer, gnot/10))
		Pay(cross(cur), tAddr("payee"), "old-"+itoa(int64(i)))
	}
	skip(91 * 24 * hour)
	for i := 0; i < 40; i++ {
		testing.SetRealm(deposit(payer, gnot/10))
		Pay(cross(cur), tAddr("payee"), "new-"+itoa(int64(i)))
	}
	assertNoStaleInWritten(t, &payments.s, "new-", func(v string) bool {
		return now()-decodePayment(v).LastAt > paymentTTL
	})
	if PayStatus(tAddr("payee"), "new-1") == "" {
		t.Fatalf("fresh record missing")
	}

	// Intents older than a day are pruned the same way.
	testing.SetRealm(as(tAddr("bot")))
	Bind(cross(cur), "discord:42042", tAddr("w42"))
	for i := 0; i < 20; i++ {
		testing.SetRealm(deposit(payer, gnot/10))
		SendToHandle(cross(cur), "discord:42042", 0, 0, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"+hex2(i), "")
	}
	skip(25 * hour)
	for i := 0; i < 20; i++ {
		testing.SetRealm(deposit(payer, gnot/10))
		SendToHandle(cross(cur), "discord:42042", 0, 0, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"+hex2(i), "")
	}
	assertNoStaleInWritten(t, &intents.s, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", func(v string) bool {
		return now()-decodeIntent(v).At > intentTTL
	})
	if IntentStatus(payer, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb01") == "" {
		t.Fatalf("fresh intent missing")
	}

	testing.SetRealm(offer(payer, ug(gnot/10-1)))
	mustPanic(t, "amount below minimum", func() { Pay(cross(cur), tAddr("payee"), "tiny") })
	checkBooks(t)
}

func hex2(i int) string {
	const d = "0123456789abcdef"
	return string([]byte{d[i/16], d[i%16]})
}

// assertNoStaleInWritten checks that every bucket holding a key with the
// given prefix (a recent write) contains no stale entry.
func assertNoStaleInWritten(t *testing.T, st *store, prefix string, stale func(string) bool) {
	t.Helper()
	st.buckets.Iterate("", "", func(bk string, b any) bool {
		m := b.(*bucket).m
		written := false
		for k := range m {
			if strings.HasPrefix(k, prefix) || strings.Contains(k, "/"+prefix) {
				written = true
			}
		}
		if !written {
			return false
		}
		for k, v := range m {
			if stale(v) {
				t.Fatalf("stale entry %s left in written bucket %s", k, bk)
			}
		}
		return false
	})
}
