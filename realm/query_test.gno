package flick

import (
	"strings"
	"testing"
)

func TestQueriesAndRender(cur realm, t *testing.T) {
	reset()
	alice := tAddr("alice")
	memo := `say "hi" \ [x](javascript:alert(1)) <b>`
	testing.SetRealm(deposit(alice, 1_500_000+fee))
	id := CreateLink(cross(cur), testPubKeys["14"], fee, 0, memo)

	j := EnvelopeOf(id)
	if !strings.Contains(j, `"memo":"say \"hi\" \\ [x](javascript:alert(1)) <b>"`) {
		t.Fatalf("json escaping: %s", j)
	}
	if !strings.Contains(EnvelopesBy(alice), `"id":`+itoa(id)) {
		t.Fatalf("EnvelopesBy: %s", EnvelopesBy(alice))
	}
	if EnvelopesBy(tAddr("nobody")) != "[]" {
		t.Fatalf("EnvelopesBy empty: %s", EnvelopesBy(tAddr("nobody")))
	}

	page := Render("e/" + itoa(id))
	if !strings.Contains(page, "1.5 GNOT") {
		t.Fatalf("render amount: %s", page)
	}
	if strings.Contains(page, "](javascript") || strings.Contains(page, "<b>") {
		t.Fatalf("memo not sanitized: %s", page)
	}
	for _, want := range []string{"- **Amount:** 1.5 GNOT\n", "- **For:** whoever holds the link\n", " UTC\n", "Got the link? Open it to collect"} {
		if !strings.Contains(page, want) {
			t.Fatalf("render detail lacks %q: %s", want, page)
		}
	}
	if strings.Contains(page, "| --- |") {
		t.Fatalf("render detail still uses a table: %s", page)
	}
	if Render("e/999999") != "# Flick #999999\n\nThere is no Flick #999999 yet.\n" {
		t.Fatalf("render future id: %s", Render("e/999999"))
	}
	if !strings.Contains(Render("e/abc"), "There is no such Flick.") {
		t.Fatalf("render bad id")
	}
	home := Render("")
	for _, want := range []string{"# Flick", "## Live numbers", " waited on-chain so far\n", "- Most that can wait for one chat account", "How it works", "Limits", "Amount per Flick: "} {
		if !strings.Contains(home, want) {
			t.Fatalf("home lacks %q", want)
		}
	}
	if !strings.Contains(Stats(), `"envelopes":`) {
		t.Fatalf("stats: %s", Stats())
	}
	msg := ClaimMessage(id, testPubKeys["14"], tAddr("bob"))
	if msg != "flick-claim:dev:"+testPath+":"+itoa(id)+":"+testPubKeys["14"]+":"+tAddr("bob").String() {
		t.Fatalf("claim message: %s", msg)
	}
	if gnotStr(1) != "0.000001 GNOT" || gnotStr(20_000) != "0.02 GNOT" || gnotStr(5*gnot) != "5 GNOT" {
		t.Fatalf("gnotStr: %s %s %s", gnotStr(1), gnotStr(20_000), gnotStr(5*gnot))
	}
	if !strings.Contains(OpenEnvelopes(id-1, 1), `"id":`+itoa(id)+`,`) || strings.Contains(OpenEnvelopes(id, 50), `"id":`+itoa(id)+`,`) {
		t.Fatalf("OpenEnvelopes: %s", OpenEnvelopes(id-1, 1))
	}
	skip(initialLimits.DefaultExpiryHours * hour)
	expired := Render("e/" + itoa(id))
	if !strings.Contains(expired, "can still be claimed") || !strings.Contains(expired, "Refund") {
		t.Fatalf("missing refund window: %s", expired)
	}
	testing.SetRealm(as(alice))
	Cancel(cross(cur), id)
	checkBooks(t)
	closed := "# Flick #" + itoa(id) + "\n\nFlick #" + itoa(id) + " is no longer waiting: it was delivered, cancelled, or returned to the sender. " +
		"Every step stays in the chain’s transaction history.\n"
	if Render("e/"+itoa(id)) != closed {
		t.Fatalf("render closed: %s", Render("e/"+itoa(id)))
	}
}
