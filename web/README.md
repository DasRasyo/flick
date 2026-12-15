# Flick web app

Static single-page app for Flick: send GNOT by link, request GNOT, confirm bot sends, link a chat
account to a receiving address, and manage your Flicks. Built with TypeScript and Vite. Wallet pages run local scripts. New chat links use [Turnstile in a separate API frame](../docs/operations.md).

The table shows local and Onyx paths. On mainnet, use `/mainnet/c`, `/mainnet/pay`,
`/mainnet/confirm` and `/mainnet/link`. The app and both bots add that prefix when
creating links. Navigation paths such as `/mine` stay the same.
See [network migration](../docs/operations.md#switching-the-original-site-to-mainnet).

| Route | What it does |
| --- | --- |
| `/` | Landing page with live realm stats (`Stats()`) |
| `/send` | Lock GNOT behind a one-time link (Adena `CreateLink`; the relay fee rises above the minimum while gas is expensive) → link, copy, QR, share |
| `/c#<id>.<secret>` | Claim a link: paste a `g1` address or connect Adena; the claim is signed in the browser and relayed for free (if the relay is down: submit `ClaimLink` yourself with Adena) |
| `/request` | Make a `/pay?...` request link + QR (no transaction) and watch it get paid |
| `/pay?to=&amount=&ref=&note=` | Pay an open request with `Pay` or a fixed request with `PayIfUnchanged`, then check the receipt and `PayStatus` |
| `/confirm#i=<intent>` | Confirm a Discord/Telegram bot send (`SendToHandle`) |
| `/link#t=<token>` | Set the receiving address of a chat account (explicit consent, `POST /api/link`); legacy `?t=` still accepted; the token is removed from the address bar once read |
| `/link#rebind=<handle>` | Change the receiving address: the currently bound wallet calls `Rebind(handle, newAddr)` with Adena |
| `/mine` | “My Flicks”: open Flicks of an address (cancel with Adena) + links saved in this browser |

The interface is in English. Displayed amounts use English number formatting (`1,234.5`).
Notes keep their original language.

## Run

```sh
npm install
npm run dev        # http://127.0.0.1:5173 (uses public/config.json; other config/port: FLICK_CONFIG=/abs/config.json npm run dev -- --port 5200 --strictPort)
npm test           # Vitest unit tests
npm run build      # CSP sync + type-check + production build + dist safety check → dist/
npm run preview    # serve dist/ on http://127.0.0.1:4173
npm run e2e        # mocked browser E2E (claim/reload/self-submit, send, mine/cancel, confirm, pay incl. paid/partial/min top-up, link, landing, phone variants, dark mode, English on non-English browsers); needs `npm run dev` running
CHROME_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node e2e/real.e2e.cjs  # full stack on gnodev + server (:8787): send → claim, pay, cancel, with the page's real per-call gas
```

The E2E script (`e2e/mocked.e2e.cjs`, Playwright) intercepts chain RPC and server calls and replaces
Adena with the dev-only test wallet hook, so it needs no funds and never writes to a chain. Both E2E
scripts use playwright-core, which downloads no browser: set `CHROME_PATH` to a local Chrome. They
read URLs from `public/config.json`; when the dev server runs with `FLICK_CONFIG` or other ports, set
`FLICK_URL`, `FLICK_RPC` and (mocked) `FLICK_SERVER` to match.

Requires Node 22 (as CI; 20.19+ works). For local work run the dev chain (`scripts/dev-chain.sh`, chain id `dev`,
RPC `http://127.0.0.1:26657`) and the server (`server/`, `http://127.0.0.1:8787`).

## Configure (`public/config.json`)

The config is fetched at runtime from `/config.json`. Fields:

| Field | Meaning |
| --- | --- |
| `network` | `dev` \| `onyx` \| `mainnet` (badge + defaults) |
| `chainId` | Chain id Adena must be on; also part of the claim message |
| `chainName` | Optional; name used when asking Adena to add the network |
| `rpcUrl` | Public RPC offered to Adena when adding a network. Used for direct reads when the proxy is off |
| `realmPath` | e.g. `gno.land/r/<deployer>/flick` |
| `serverUrl` | Flick server (relay + bot API) |
| `gnowebUrl` | gnoweb base URL for "view on chain" links |
| `rpcProxy` | Set to `true` for chain reads and receipt lookups through the [server provider list](../docs/operations.md#switching-rpc-providers-on-the-server) |
| `gasWanted`, `gasFeeUgnot` | Optional; defaults `60000000` and `60000`. Flick's own calls use fixed per-call limits (`src/lib/gas.ts`: CreateLink, Pay, PayIfUnchanged, Cancel, Rebind 25M; ClaimLink 30M; SendToHandle 40M); `gasWanted` covers any other call. The fee attached is `ceil(gas × price / gas unit)` from the chain’s `auth/gasprice` (e.g. `{"gas":"1000","price":"1ugnot"}` → 0.025 GNOT for CreateLink), shown exactly on /send and /confirm (tm2 deducts the whole attached fee). When that query fails the fallback is `gasFeeUgnot` scaled to the call. A fee above **1 GNOT**, or a gas price above **15 ugnot per 1000 gas** (like the server's `MAX_GAS_PRICE_UGNOT_PER_1000`), is refused (protects against a hostile RPC or proxy reporting a huge gas price) |
| `explorerTxUrl` | Optional tx link template containing `{hash}` |
| `discordInviteUrl` | Optional https link that adds the bot to a Discord server (shows “Add Flick to your Discord server” on the landing page and footer) |
| `telegramBotUrl` | Optional https link to the Telegram bot, e.g. `https://t.me/FlickBot`; the group button uses `${telegramBotUrl}?startgroup=flick` |

### One config file per network (`FLICK_CONFIG`)

Keep one file per network next to the dev config and pick it at build time:

```sh
cp public/config.onyx.example.json public/config.onyx.json        # fill in <deployer g1 address>, <onyx api domain>
cp public/config.mainnet.example.json public/config.mainnet.json  # same for mainnet
FLICK_CONFIG=public/config.onyx.json npm run build      # Onyx site in dist/
FLICK_CONFIG=public/config.mainnet.json npm run build   # mainnet site in dist/
FLICK_CONFIG=public/config.onyx.json npm run dev        # dev server serves that file as /config.json
```

With `FLICK_CONFIG` set, the build validates the file (required fields, https outside dev, and it
**refuses leftover `<…>` placeholders**), generates the CSP `<meta>`, `public/_headers` and the
(CSP-less) headers of `vercel.json` from it, copies it to `dist/config.json` and does not ship the other `config.*.json` files
(`scripts/use-config.mjs`); `check-dist` verifies that `dist/config.json`'s RPC and server origins are in
the CSP. Without it, `public/config.json` is used. On Netlify/Pages set `FLICK_CONFIG` as a build
environment variable (one project per network, see [decision 19](../docs/decisions.md)); on Vercel build locally (see Deploy).

Examples (JSON has no comments, so they live here):

```jsonc
// Local gnodev
{
  "network": "dev", "chainId": "dev", "rpcUrl": "http://127.0.0.1:26657",
  "realmPath": "gno.land/r/test/flick",
  "serverUrl": "http://127.0.0.1:8787", "gnowebUrl": "http://127.0.0.1:8888", "rpcProxy": false
}

// Onyx testnet (its RPC sends Access-Control-Allow-Origin: *, so direct reads work)
{
  "network": "onyx", "chainId": "onyx-1", "chainName": "Onyx testnet",
  "rpcUrl": "https://rpc.onyx-1.gno.aviaone.com:443",
  "realmPath": "gno.land/r/<deployer g1 address>/flick",
  "serverUrl": "https://api.<your-domain>", "gnowebUrl": "https://onyx.testnets.gno.land", "rpcProxy": true
}

// Mainnet (RPC sends Access-Control-Allow-Origin: *)
{
  "network": "mainnet", "chainId": "gnoland-1", "chainName": "Mainnet",
  "rpcUrl": "https://rpc.gno.land:443",
  "realmPath": "gno.land/r/<deployer g1 address>/flick",
  "serverUrl": "https://api.<your-domain>", "gnowebUrl": "https://gno.land", "rpcProxy": false
}
```

The server must allow CORS from the web origin for `/relay/claim`, `/api/*`.

### Content-Security-Policy

`connect-src` is derived from `rpcUrl` and `serverUrl` of the build's config (`public/config.json` or
`FLICK_CONFIG`, plus any origins in the `FLICK_CONNECT_SRC` env var, space-separated). `npm run build`:

1. `scripts/sync-csp.mjs` rewrites `public/_headers` (Netlify / Cloudflare Pages) from `scripts/csp.mjs`,
   and the `headers` of `vercel.json` **without** a `Content-Security-Policy` (Vercel reads `vercel.json`
   before the build runs, so a CSP there would be the previous build's — on Vercel the `<meta>` CSP applies);
2. Vite injects the same policy as a `<meta http-equiv="Content-Security-Policy">` into `index.html`;
3. `scripts/use-config.mjs` puts the chosen config at `dist/config.json`;
4. `scripts/check-dist.mjs` fails the build on inline scripts/styles, remote assets, a missing CSP, the
   dev-only test wallet hook, a `dist/config.json` whose origins the CSP does not allow, a `<meta>` CSP or
   `dist/_headers` CSP that is not exactly the one derived from `dist/config.json`, a CSP in `vercel.json`,
   or shipped `config.*.json` files.

**Change networks by rebuilding with another `FLICK_CONFIG`, not by editing `dist/config.json`** (or update the CSP in
`index.html` and `_headers` by hand), otherwise the browser blocks the new origins.

Policy: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:;
connect-src 'self' <rpc> <server>; frame-src <server>; object-src 'none'; base-uri 'none'; form-action 'none';
frame-ancestors 'none'` + `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `nosniff`,
`Permissions-Policy`, `COOP`.

## Deploy (static)

`dist/` is a plain static site with SPA fallback (all unknown paths → `index.html`).

- **Vercel**: build locally and upload the prebuilt output, one Vercel project per network — do **not**
  let Vercel build from git (it would build with the repo's dev `public/config.json`):
  `vercel link && vercel pull --yes --environment=production && FLICK_CONFIG=public/config.onyx.json vercel build --prod && vercel deploy --prebuilt --prod`.
  `vercel.json` sets the build, the SPA rewrite and the non-CSP security headers; the CSP comes from the
  `<meta>` tag in `index.html` (Vercel reads `vercel.json` before the build, so a per-network CSP header
  there would be stale).
- **Netlify**: build `npm run build`, publish `dist`; `public/_headers` and `public/_redirects` are copied.
- **Cloudflare Pages**: build `npm run build`, output `dist`; `_headers` is honored and Pages falls back to
  `index.html` for SPA routes (its loop-detection ignores the `/* /index.html 200` rule, which is fine).

Social previews: set `FLICK_PUBLIC_URL` at build time (e.g. `FLICK_PUBLIC_URL=https://flick.example npm run build`)
to make `og:url` and `og:image` absolute (some crawlers need that). Unset, they stay relative. The two
community links are plain navigations, so they need no CSP change.

## Security & privacy notes

- The site **never creates wallets, keys or seed phrases for users**. Recipients connect Adena or paste
  an existing `g1` address (claiming needs no signature from them).
- The only key generated is the sender's one-time ed25519 **link key** in `/send`. Its 32-byte seed lives
  in the link fragment (`#…`), which browsers never send to servers. `/c` reads it, removes it from the
  address bar with `history.replaceState`, keeps it in memory, signs the claim message locally and
  sends `{id, to, sig}` to the relay. To survive a reload, the secret is also kept in this tab’s
  `sessionStorage` (key `flick.claim.<id>`, removed after a successful claim or when the Flick is gone);
  never `localStorage`, never the network. The phone “Send this link to myself” button hands the full link
  only to the device’s own share sheet (or copies it). Before signing it cross-checks the message with the realm's
  `ClaimMessage()` so a misconfigured network can't burn a claim.
- Links the sender creates are stored in `localStorage` (this browser only) so they can be re-shared from
  `/mine`; the UI says so and offers "Forget". A saved link whose envelope is gone on chain and whose expiry has passed is forgotten automatically.
- The `/link` bind token lives in the URL fragment (`#t=`), so it never reaches a web server's logs; the
  page removes it from the address bar with `history.replaceState` as soon as it has read it.
- For `1,000` or `1.000` in an editable amount field, choose the decimal or thousands reading. Selecting an option fills the field. Wallet confirmation is a separate step. Fixed payment links require an unambiguous amount. Spaces and multiple separators inside a number still require correction.
- All chain/server/URL text is rendered with text nodes (`textContent`), never `innerHTML`.
- Money is `bigint` ugnot end to end; amounts are parsed from decimal strings without floats.
- **Dev-only E2E hook**: when `window.__FLICK_TEST_WALLET__` is set, it replaces `window.adena`, but only
  under `import.meta.env.DEV`; the code is removed from production builds and `check-dist` verifies it.

## Layout

```
src/main.ts            shell, router
src/env.ts             config + Adena singletons, shared wallet state
src/lib/               pure logic (unit-tested): ugnot, bech32, qeval, rpc, realm, linkkey,
                       txresult, wallet (Adena), server, store, util, config, gas, fees
src/ui/                DOM builder (no innerHTML) and components (picker, wallet panel, QR, status)
src/pages/             one module per route (lazy-loaded)
src/i18n/              English strings, interpolation and plurals
test/                  Vitest
scripts/               CSP sync, per-network config (FLICK_CONFIG) + dist check
public/config.*.example.json  Onyx / mainnet config templates
```
