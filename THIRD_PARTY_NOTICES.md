# Third-party credits

**[Built on Gno.land](https://gno.land/)**

Flick uses the following open source projects. Each component retains its own license and copyright notices. The [Apache-2.0 license](LICENSE) covers Flick’s original repository code.

## Gno.land

Flick uses [Gno v1.8.0](https://github.com/gnolang/gno/tree/fc79041f4cd1a7b3ed4b316dc5ac14162eb78730) by NewTendermint, LLC and contributors. The server builds `gnokey` from that revision. We use `gno` and `gnodev` for local tests and development.

- The realm uses [avl/v0](https://github.com/gnolang/gno/tree/v1.8.0/examples/gno.land/p/nt/avl/v0) for indexed storage and [markdown/sanitize/v0](https://github.com/gnolang/gno/tree/v1.8.0/examples/gno.land/p/nt/markdown/sanitize/v0) for rendering.
- [Section 5 of the network terms](https://github.com/gnolang/gno/blob/v1.8.0/TERMS.md) makes code published for execution on the network available under the GNO Network General Public License, version 6 or later. See the [license and Strong Attribution terms](https://github.com/gnolang/gno/blob/v1.8.0/LICENSE.md) and [tm2’s separate license](https://github.com/gnolang/gno/blob/v1.8.0/tm2/LICENSE).
- If you deploy, operate, distribute or promote Flick, preserve the visible, active **[Built on Gno.land](https://gno.land/)** credit and pass this requirement on to downstream operators. Follow the licensor’s current attribution policy.
- The [server notices](server/THIRD_PARTY_NOTICES.txt) include the Gno license, package-specific notices, the Go runtime license and the Go modules used by the Linux amd64 `gnokey` build with CGO disabled. The signature fixture generator uses the same Gno checkout. Its [indirect modules](tools/testsigs/go.mod) are covered by this inventory.

## Application libraries

The [web notices](web/public/THIRD_PARTY_NOTICES.txt) and [server notices](server/THIRD_PARTY_NOTICES.txt) give exact package versions, links, copyright notices and license texts for direct and transitive production dependencies.

| Project | Role in Flick | License |
| --- | --- | --- |
| [@noble/ed25519](https://github.com/paulmillr/noble-ed25519) and [@noble/hashes](https://github.com/paulmillr/noble-hashes) | Link signatures and hashing | MIT |
| [@scure/base](https://github.com/paulmillr/scure-base) | Address and data encoding | MIT |
| [qrcode](https://github.com/soldair/node-qrcode) | QR codes for sharing links | MIT |
| [discord.js](https://github.com/discordjs/discord.js) | Discord commands and messages | Apache-2.0 |
| [grammY](https://github.com/grammyjs/grammY) | Telegram commands and messages | MIT |
| [Fastify](https://github.com/fastify/fastify), [CORS](https://github.com/fastify/fastify-cors), [Helmet](https://github.com/fastify/fastify-helmet) and [Rate Limit](https://github.com/fastify/fastify-rate-limit) | HTTP API and middleware | MIT |
| [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) | Local storage using [SQLite](https://sqlite.org/copyright.html) | MIT |

Four npm releases declare MIT without shipping a standalone license. Their entries include MIT terms and credits from [Sapphire Utilities](https://github.com/sapphiredev/utilities/blob/main/LICENSE.md) (async-queue and snowflake), [abstract-logging](https://github.com/jsumners/abstract-logging#license) and [tr46](https://github.com/jsdom/tr46/blob/main/LICENSE.md).

The pinned [StrobeGo module](https://github.com/mimoo/StrobeGo/tree/f8f6d4d2b643) predates its top-level license file. The four non-test source files in its `strobe` package match the [upstream tree](https://github.com/mimoo/StrobeGo/tree/9a04d6ca976b8d7659e0f776076213df696dca4a/strobe) published with [Apache-2.0](https://github.com/mimoo/StrobeGo/blob/9a04d6ca976b8d7659e0f776076213df696dca4a/LICENSE). The Keccak files retain the Go authors’ notices.

## Tools and integrations

- [Node.js](https://nodejs.org/), [Go](https://go.dev/), [TypeScript](https://github.com/microsoft/TypeScript), [Vite](https://vite.dev/), [Vitest](https://vitest.dev/) and [Playwright](https://playwright.dev/) support the build and tests. The [development inventory](docs/development-dependencies.md) includes the locked npm tools, their dependencies and platform-specific optional packages.
- Flick connects to [Adena](https://adena.app/), [Discord](https://discord.com/developers/docs/intro), [Telegram](https://core.telegram.org/bots/api) and [Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/). These integrations are independent of Flick. Their names and marks belong to their owners.

## Packaging and updates

Keep the notices with the artifacts. The web build serves `/THIRD_PARTY_NOTICES.txt`. The server image includes `/app/THIRD_PARTY_NOTICES.txt`. Platform packages supplied by the base image have their own notices. Before redistributing an image or executable, review its full contents and provide any required corresponding source and build instructions.

After changing a lockfile or the Gno pin, install both dependency trees with `npm ci`. Use a clean Gno checkout matching [the Dockerfile](server/Dockerfile) and a populated Go module cache. Run these commands from the repository root.

```sh
export GNOROOT="$HOME/gno-v1.8.0"
(cd "$GNOROOT" && go mod download)
node scripts/third-party.mjs
node scripts/third-party.mjs --check
```

The generator reads local files. Review any new licenses, missing notices or source credits before shipping. The check compares generated files with the checked-in copies.
