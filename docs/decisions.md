# Flick design decisions

These decisions describe the current release. The [API](api.md) lists the public calls, and the [security model](security.md) explains the trust assumptions.

## Claims and accounting

1. **Claim signatures** cover chain ID, realm path, envelope ID, one-time public key and destination. A signed claim only applies to that envelope and address.
2. **Single-use links.** After verifying the signature, [`ClaimLink`](../realm/link.gno) removes the envelope before transferring the funds. A second claim for the same ID finds no open envelope.
3. **Initial administration** belongs to the address that deploys the package. Each network maintains its own state.
4. **Admin rotation** needs a proposal and acceptance by the new admin. The admin cannot withdraw user deposits.
5. **Payment requests** accumulate by recipient and reference. The reference identifies a request and permits multiple contributions. Before opening the wallet the page checks the total again. For fixed amounts the realm checks the reviewed total again at execution. A stale approval cannot forward the same remaining balance twice.
6. **Delivery accounting** charges daily limits only for amounts paid. The same limits apply during initial binding and later batches.
7. **Compact storage** uses bucketed records to reduce the deposit per envelope. See the [local measurements](api.md).
8. **Link format** is `/c#<id>.<secret>`. The ID locates the envelope. The secret stays in the browser and anyone with the complete link can claim it.
9. **Open envelopes** are limited to 100 per sender so the sender’s list stays bounded.
10. **Keeper access** uses `OpenEnvelopes(afterID, max)` so independent services can page through waiting envelopes and process refunds.
11. **Deployment measurements** on gnodev v1.8.0 were 116,305 bytes and 11.7305 GNOT including the script’s gas fee. Keep the original source comments in every deployment so reviewers can read them on gnoweb. Exclude test files from the package. Repeat the simulation before deployment because network settings and package size affect the result.
12. **Record retention** uses incremental cleanup on writes. Intents are kept for at least a day and payment records for at least 90 days after their last update.

## Identity and interface

13. **Attesters** cannot be the admin. Register one primary and one independent offline backup per network. Use a manual handover. During the first 72 hours a newly added attester activates immediately. Later additions wait two days. The admin can remove an attester and revoke its bindings younger than seven days.
14. **Statistics** count active senders. Keeping a permanent set of all historical senders would increase storage and operating costs.
15. **Terminology** uses “Flick” in the product and “envelope” in the realm. A chat binding is a receiving address.
16. **English only.** The website, bot commands, help, replies and notifications use English. Messages, display names and notes retain their original language.
17. **Claim reloads** use session storage in the recipient’s tab so refreshing before a claim preserves access. Successful claims clear that copy.
18. **Binding links** carry a short-lived token in the URL fragment. The app removes it from the address bar after reading it and sends it to the linking API on confirmation.
19. **Separate networks** use separate web builds, servers, keybases, databases and bots. The network label and chain ID must match. Public configurations must specify the deployed realm.
20. **Payout batches** pay at most five envelopes during Bind. The relay tries ClaimPending in groups of five, two and one when a simulation runs out of gas.
21. **Amount choices.** For entries such as `1.000` and `1,000`, ask the user to choose the decimal or whole-number reading before creating a send or request. Enforce the applicable limits. A selected three-decimal amount such as 2.125 is serialized as `2.1250`. Fixed payment URLs must already have an unambiguous amount.
22. **Local development** uses `gno.land/r/test/flick` on chain ID `dev`. The full-stack tests create a temporary workspace and their own accounts.
23. **Transfer limits.** The per-Flick amount and the total waiting per handle across all senders each default to 500 GNOT and can be raised to 5,000 GNOT. The daily limit on new sends per binding and the separate shared daily limit on amounts waiting before linking each default to 1,000 GNOT and can be raised to 10,000 GNOT. See decision 26 for the time windows and the [runbook](RUNBOOK.md#adjusting-transfer-limits-after-deployment) for the order of changes.
24. **Amount display.** Use decimal points. The web uses comma grouping for display, and bot amounts omit grouping. Input accepts unambiguous decimal commas.
25. **Gas prices.** The server and web app use a fixed ceiling of 15 ugnot per 1,000 gas. At the ceiling a link creation costs 0.375 GNOT in network fees and a chat send costs 0.6 GNOT. The web app also caps each network fee at 1 GNOT. See [gas.ts](../web/src/lib/gas.ts).

## Operations and trade-offs

26. **Probation** lasts seven days from the original binding. During its first two days, amounts already waiting when the binding was made count toward the global cap. Later they share the per-binding cap with new sends. The last envelope ID at binding distinguishes old and new sends even within the same block. Rebinding preserves that boundary and the original start time.
27. **Relay fees.** Flick charges no platform commission. The default minimum relay fee is 0.03 GNOT. It pays whoever submits the claim, delivery or expiry refund. A direct chat delivery or sender cancellation returns the relay fee to the sender. The admin may adjust the minimum for new envelopes. See decision 33 for link pricing.
28. **Attester limits** default to 500 new bindings per attester per fixed 24-hour window. The window begins with the first successful binding. Discord and Telegram share this count when using the same attester. Raising the limit increases both onboarding capacity and exposure to incorrect bindings.
29. **API errors** include a stable code and, when available, a reason so clients can explain a rejection in English.
30. **Storage buckets** stay allocated after the last record is removed. The first use of each of the 64 binding buckets adds a one-time cost. [Track operating costs](operations.md#tracking-operating-costs-on-onyx) across multiple bindings to account for both new and reused buckets.
31. **Payout order** examines up to 20 envelopes. A large payment can keep its place while later, smaller payments fit the remaining daily limit.
32. **Relay checks** require readable candidate envelopes and a fresh list of IDs when leaving the queue. The relay matches receipts to envelope amounts. After a lost reply, only matching Claimed events count as evidence of delivery.
33. **Link fees** use the higher of the realm minimum and 1.5 times the estimated claim gas cost, up to 1 GNOT. Future price increases can still make a claim unprofitable.
34. **Mobile flows** support pasted receiving addresses. A user who needs Adena gets desktop setup instructions and can ask the bot for a fresh binding link there.
35. **Announcements.** Discord and Telegram use English in all groups, including the Claim button. Existing user and server language preferences have no effect.
36. **Fixed windows** restart at the first use after 24 hours. Two windows can contribute to the same rolling day. Lowering the limits may delay payouts to recent bindings. An unclaimed envelope becomes refundable at expiry.

## Account protection

37. **Verification** runs only for new social links. The wallet page uses the isolated API frame. A private code is reserved for bursts involving distinct accounts.
38. **Key separation** keeps the administrator offline. The relay and attester run in separate services on public networks. The signer owns the budget pause and the Turnstile secret.
39. **Release review** uses internal automated checks and a manual [operator checklist](operations.md), including privileged-account MFA and emergency rotation. No external audit has been commissioned.
