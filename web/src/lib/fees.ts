// Fee estimates shared by /send and /confirm.

/**
 * Typical storage deposit of one waiting Flick (~300 bytes at 100 ugnot/byte,
 * see docs/api.md). While the contract is new, the first writes into each of
 * its 16 storage buckets cost ~3.4 KB once (~0.34 GNOT); the note says so. Charged when GNOT waits on chain: every link Flick, and a
 * bot send to someone without a receiving address. Shown with "≈".
 */
export const DEPOSIT_ESTIMATE = 30_000n;
