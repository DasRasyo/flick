# Verified assumptions

Facts the design depends on, and how each was checked (11-12 Dec 2026, local package simulation updated on 13 Dec 2026, toolchain v1.8.0).

| Assumption | Result | How |
| --- | --- | --- |
| GNOT transfers are allowed on mainnet | Yes: `bank:p:restricted_denoms = []` | `gnokey query params/bank:p:restricted_denoms -remote https://rpc.gno.land:443` |
| New code needs approval on mainnet and Onyx | Yes: `vm:p:code_submission_policy = "inert"` on both | params query |
| `init()` under the inert policy runs with the deployer as origin caller | Yes ("The origin caller is the package's creator, not the approver") | `gno.land/pkg/sdk/vm/keeper_inert.go` |
| Storage deposit is charged to the creator when the package is enabled | Yes | same file |
| Storage price | 100 ugnot/byte on mainnet | `params/vm:p:storage_price` |
| Package status query | `vm/qpkgmeta_json` → `absent` / `inert` / `live` | keeper handler + live query |
| Imported packages exist on both chains | `p/nt/avl/v0`, `p/nt/markdown/sanitize/v0` live on mainnet and Onyx | `vm/qpkgmeta_json` |
| Browser can call mainnet RPC directly | Yes: `Access-Control-Allow-Origin: *` | `curl -i` with an Origin header |
| Onyx RPC endpoint | `rpc.latest.testnets.gno.land` answers as `onyx-1` and sends `Access-Control-Allow-Origin: *`; `rpc.onyx.testnets.gno.land` returned errors | status/params queries, curl with Origin (intermittent 502s seen) |
| ed25519 verification available on-chain | `crypto/ed25519.Verify` (no Sign) | stdlib source |
| Deploy cost | 116,305 bytes of storage and 88,316,319 gas. Total of 11.7305 GNOT including the script's gas fee | simulated `addpkg` on gnodev |
| Mainnet gas price | 1 ugnot per 1000 gas (dynamic) | `gnokey query auth/gasprice` |
| Per-call costs | see `docs/api.md` → "Costs measured" | `scripts/measure.sh` |
| `testing.SetRealm` in tests | only effective when called directly in the test function | experiment |
| `testing.SkipHeights` | resets the chain id in the test context | experiment |
