# Run your own relay (or claim without any server)

Flick's realm does not depend on our server. Claims, deliveries and refunds are open to everyone, and whoever submits them earns the relay fee.

## Without any server: gnokey only

You have a link `https://<app>/c#<id>.<seedHex>` and want the GNOT at `g1you…`:

```bash
REALM=gno.land/r/<DEPLOYER>/flick
# 1. The exact message to sign (from the realm itself)
gnokey query vm/qeval -remote https://rpc.gno.land:443 -data "$REALM.ClaimMessage(<id>, \"<pubKeyHex>\", \"g1you…\")"
# 2. Sign it with the link seed (any ed25519 tool; in this repo: tools/devsign)
(cd tools/devsign && go run . sign <seedHex> gnoland-1 $REALM <id> g1you…)
# 3. Submit it (you pay the gas, you also earn the relay fee)
gnokey maketx call -pkgpath $REALM -func ClaimLink -args <id> -args g1you… -args <sigHex> \
  -gas-fee 30000ugnot -gas-wanted 25000000 -chainid gnoland-1 -remote https://rpc.gno.land:443 -broadcast <your key>
```

For Onyx use `-remote https://rpc.latest.testnets.gno.land:443` and chain id `onyx-1` (in the `devsign sign` arguments and `-chainid`); on a local gnodev `http://127.0.0.1:26657` and `dev`. Step 1 is only a check: devsign builds the same message itself. gnokey is in `~/go/bin` after `make install` in the gno repo.

`<pubKeyHex>` is `(cd tools/devsign && go run . pub <seedHex>)` (also shown by `EnvelopeOf(<id>)` as `key`).

Other open calls:
- `Refund(id)` after an envelope expired: returns it to the sender, the fee goes to you.
- `ClaimPending(handle, 5)` for a handle that is linked: delivers up to 5 waiting Flicks to the linked address. Use `-gas-wanted 60000000 -gas-fee 60000ugnot` with `max` ≤ 5: measured worst case 49.1M gas when many waiting envelopes have to be skipped for the daily caps (25.7M when all fit; see [`api.md`](api.md#worst-case-100-waiting-envelopes)). Each delivered Flick pays you its relay fee.

## The full server

See [`server/README.md`](../server/README.md#running-your-own-relayer): leave the bot tokens empty, fund a `relayer` key with a little GNOT for gas, point `REALM_PATH`, `RPC_URL` and `CHAIN_ID` at the deployment and start it. The web app can use any relay URL (`serverUrl` in `web/public/config.json`).
