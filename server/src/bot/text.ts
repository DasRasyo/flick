// Shared rendering of claim outcomes and other multi-part bot texts (plain
// text). Platform markup (mentions, escaping, links) is applied
// by each adapter.

import type { RealmStats } from "../chain/types.js";
import type { ClaimOutcome } from "./core.js";
import { gnot, shortAddress } from "./core.js";
import { t } from "./i18n.js";
import type { BotPlatform } from "./store.js";

export const BRAND = "Flick";
export { gnot, shortAddress };

const PLATFORM_NAME: Record<BotPlatform, string> = { discord: "Discord", telegram: "Telegram" };

export function consentText(platform: BotPlatform, minutes: number): string {
  return t("consent", { platform: PLATFORM_NAME[platform], minutes });
}

export function pendingLine(count: number, total: number): string {
  if (count === 0) return t("pending.none");
  return count === 1 ? t("pending.one", { amount: gnot(total) }) : t("pending.many", { amount: gnot(total), count });
}

/** Plain-text reply for a claim outcome (bind/rebind URLs are shown as buttons by the adapters). */
export function claimText(o: ClaimOutcome, platform: BotPlatform): string {
  switch (o.kind) {
    case "unknown":
      return t("claim.unknown");
    case "not_yours":
      return t("claim.notYours");
    case "delivering":
      return (o.amount === null ? t("claim.deliveringBatch") : t("claim.delivering", { amount: gnot(o.amount) })) + (o.probation ? "\n\n" + t("claim.probation") : "");
    case "capped":
      return t("claim.capped");
    case "nothing_waiting":
      return t("claim.nothingWaiting", { address: shortAddress(o.address) });
    case "busy":
      return t("claim.busy");
    case "relay_busy":
      return t("claim.relayBusy");
    case "fee_too_low":
      return t("claim.feeTooLow");
    case "unfunded":
      return t("claim.unfunded");
    case "rate_limited":
      return t("err.tooMany");
    case "already_bound":
      // The change-address page is the button next to this text.
      return t("link.alreadyBound", { address: shortAddress(o.address) });
    case "bind":
      // "Nothing is waiting" would read like an error before the setup steps: only say what waits.
      return (
        (o.pending.count > 0 ? `${pendingLine(o.pending.count, o.pending.total)}\n\n` : "") +
        `${t("claim.bindIntro")}\n\n` +
        consentText(platform, o.expiresInMin)
      );
    case "error":
      return t(o.key);
  }
}

export function statsText(s: RealmStats, url: string): string {
  const line = t("stats.text", {
    envelopes: s.envelopes,
    delivered: gnot(s.delivered),
    deliveries: s.deliveries,
    open: s.open,
    senders: s.senders,
    handles: s.handles,
  });
  return url ? `${line}\n${t("stats.link", { url })}` : line;
}
