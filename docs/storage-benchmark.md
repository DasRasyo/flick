# Private link storage benchmark

**Flick used 94.1% less additional realm storage across 63 private links** in a local comparison on 14 December 2026. Both runs started on fresh gnodev v1.8.0 chains. The totals include every call that created a storage bucket.

[View all 63 paired measurements](storage-benchmark.csv) · [Storage implementation](../realm/store.gno) · [CreateLink](../realm/link.gno)

## Results

| Storage growth | Original implementation | Bucket implementation |
| --- | ---: | ---: |
| Total for 63 calls | 542,773 bytes | 31,867 bytes |
| Mean per call | 8,615.44 bytes | 505.83 bytes |
| Median per call | 8,663 bytes | 288 bytes |
| First call | 6,632 bytes | 4,663 bytes |

The original implementation stored individual records and indexes in AVL trees. The current implementation groups compact records into buckets and looks up each envelope by ID. The comparison covers both changes together.

The first call and calls 16, 32 and 48 opened new envelope buckets. Those four calls added 14,677 bytes in total. The other 59 calls added 17,190 bytes, averaging 291.36 bytes each. A new bucket can therefore cost considerably more than a typical write.

## Method

1. Load each version at `gno.land/r/test/flick` on its own fresh local chain with ID `dev`. Both runs used gnodev revision `fc79041f4cd1` and the same funded local test account.
2. Submit 63 consecutive `CreateLink` calls from that account. Each call sends 1,030,000 ugnot, including a 30,000 ugnot relay fee, with default expiry (`0`) and memo `hello`. Leave every link open.
3. Use a distinct Ed25519 public key for each link. For each decimal ID from 1 to 63, derive the test seed as the SHA-256 digest of the UTF-8 string `local-flick-bench-<id>`, replacing `<id>` with the unpadded number. These predictable fixtures are for local tests only.
4. Match the transaction messages across runs. Verify that every call succeeded and that its `Created` event contains the expected ID, sender, amount and fee. Check the CLI storage delta against the event byte count and the storage fee at 100 ugnot per byte.

## How to verify the result

Sum the two storage delta columns in the [CSV](storage-benchmark.csv). Compute the percentage from the totals so every byte has equal weight.

```text
Bytes saved = 542,773 − 31,867 = 510,906
Reduction   = 100 × 510,906 / 542,773 = 94.13%
```

The original source predates the public repository. Its local revision was `63274e7`. The CSV lets readers check the arithmetic, but reproducing the original run requires that historical source. The current run used [public revision df58e01](https://github.com/DasRasyo/flick/tree/df58e01568898ca04777f9be6463efe61e0ef53e/realm).

This benchmark measures incremental realm state for one sender and one memo length. Sender distribution, memo length and existing bucket occupancy can change the result. The percentage applies only to storage growth in this workload. Deployment costs, gas use and total transaction fees are separate metrics.
