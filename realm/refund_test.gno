package flick

import (
	"strings"
	"testing"
)

func TestCancel(cur realm, t *testing.T) {
	reset()
	alice := tAddr("alice")
	testing.SetRealm(deposit(alice, 3*gnot+fee))
	id := CreateLink(cross(cur), testPubKeys["10"], fee, 0, "")

	testing.SetRealm(as(tAddr("mallory")))
	mustPanic(t, "only the sender", func() { Cancel(cross(cur), id) })

	a0 := bal(alice)
	testing.SetRealm(as(alice))
	Cancel(cross(cur), id)
	eq(t, "full refund", bal(alice)-a0, 3*gnot+fee)
	mustPanic(t, "no such envelope", func() { Cancel(cross(cur), id) })
	if EnvelopeOf(id) != "" || EnvelopesBy(alice) != "[]" {
		t.Fatalf("indexes not cleaned: %s", EnvelopesBy(alice))
	}
	checkBooks(t)

	// Cancelling one of several waiting handle envelopes keeps the list right.
	h := "discord:6006"
	var ids []int64
	for i := 0; i < 3; i++ {
		testing.SetRealm(deposit(alice, gnot+fee))
		ids = append(ids, SendToHandle(cross(cur), h, fee, 0, "", ""))
	}
	testing.SetRealm(as(alice))
	Cancel(cross(cur), ids[1])
	if PendingOf(h) != `{"count":2,"total":2000000,"ids":[`+itoa(ids[0])+`,`+itoa(ids[2])+`]}` {
		t.Fatalf("pending after cancel: %s", PendingOf(h))
	}
	checkBooks(t)
	Cancel(cross(cur), ids[0])
	Cancel(cross(cur), ids[2])
	if PendingOf(h) != `{"count":0,"total":0,"ids":[]}` {
		t.Fatalf("pending not cleared: %s", PendingOf(h))
	}
	checkBooks(t)
}

func TestRefund(cur realm, t *testing.T) {
	reset()
	alice, keeper := tAddr("alice"), tAddr("keeper")
	testing.SetRealm(deposit(alice, 2*gnot+fee))
	id := CreateLink(cross(cur), testPubKeys["11"], fee, 2, "")
	h := "telegram:7007"
	testing.SetRealm(deposit(alice, gnot+fee))
	hid := SendToHandle(cross(cur), h, fee, 1, "", "")

	testing.SetRealm(as(keeper))
	mustPanic(t, "not expired", func() { Refund(cross(cur), id) })
	skip(hour + 1)
	mustPanic(t, "not expired", func() { Refund(cross(cur), id) })
	if !strings.Contains(EnvelopeOf(hid), `"expired":true`) {
		t.Fatalf("expected expired: %s", EnvelopeOf(hid))
	}

	a0, k0 := bal(alice), bal(keeper)
	Refund(cross(cur), hid)
	eq(t, "sender refund", bal(alice)-a0, gnot)
	eq(t, "keeper fee", bal(keeper)-k0, fee)
	if PendingOf(h) != `{"count":0,"total":0,"ids":[]}` {
		t.Fatalf("pending not cleared: %s", PendingOf(h))
	}
	checkBooks(t)

	skip(hour)
	Refund(cross(cur), id)
	mustPanic(t, "no such envelope", func() { Refund(cross(cur), id) })
	checkBooks(t)
}

func TestRefundAndCancelAtExpiry(cur realm, t *testing.T) {
	reset()
	alice, keeper := tAddr("alice"), tAddr("keeper")
	start, a0, k0 := bal(self()), bal(alice), bal(keeper)
	testing.SetRealm(deposit(alice, gnot+fee))
	link := CreateLink(cross(cur), testPubKeys["10"], fee, 1, "")
	testing.SetRealm(deposit(alice, 2*gnot+fee))
	handle := SendToHandle(cross(cur), "telegram:7008", fee, 1, "", "")
	checkBooks(t)

	skip(hour - 1)
	testing.SetRealm(as(keeper))
	mustPanic(t, "not expired", func() { Refund(cross(cur), link) })
	skip(1)
	if !strings.Contains(EnvelopeOf(link), `"expired":true`) {
		t.Fatalf("expected expiry at the exact boundary")
	}
	Refund(cross(cur), link)
	checkBooks(t)
	testing.SetRealm(as(alice))
	Cancel(cross(cur), handle)
	mustPanic(t, "no such envelope", func() { Cancel(cross(cur), link) })
	testing.SetRealm(as(keeper))
	mustPanic(t, "no such envelope", func() { Refund(cross(cur), handle) })
	eq(t, "sender recovers both amounts and the cancelled fee", bal(alice)-a0, 3*gnot+fee)
	eq(t, "only one keeper fee", bal(keeper)-k0, fee)
	eq(t, "no amount left behind", bal(self()), start)
	checkBooks(t)
}
