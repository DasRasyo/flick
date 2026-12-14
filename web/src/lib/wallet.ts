// Adena wallet integration (https://docs.adena.app). The site never creates
// or stores user keys: it asks Adena to connect, read the account and sign
// /vm.m_call messages that the user approves in the Adena pop-up.

import type { FlickConfig } from './config';
import { currentGasFee, gasFeeOk, gasWantedFor } from './gas';
import { chainErrorMessage, isInsufficientFunds } from './txresult';
import { coinsString, ugnotFromCoins } from './ugnot';

export interface AdenaResponse<T = unknown> {
  code: number;
  status: 'success' | 'failure' | string;
  type: string;
  message?: string;
  data?: T;
}

export interface AdenaLike {
  AddEstablish(name: string, chainIds?: string | string[]): Promise<AdenaResponse>;
  GetAccount(): Promise<AdenaResponse<{ address: string; coins: string; chainId: string; status?: string; publicKey?: { "@type"?: string; value?: string } }>>;
  GetNetwork?(): Promise<AdenaResponse<{ chainId: string; rpcUrl?: string }>>;
  SwitchNetwork?(chainId: string): Promise<AdenaResponse>;
  AddNetwork?(n: { chainId: string; rpcUrl: string; chainName: string }): Promise<AdenaResponse>;
  DoContract(tx: unknown, options?: unknown): Promise<AdenaResponse<TxSuccess>>;
  On?(event: 'changedAccount' | 'changedNetwork', cb: (v: unknown) => void): void;
}

export interface TxSuccess {
  hash: string;
  height: string;
  deliverTx?: unknown;
  checkTx?: unknown;
}

// A provider may disappear after approval. Every caller verifies the
// outcome before showing success, even when the hash is unavailable.
export interface Submission {
  hash: string;
  deliverTx?: unknown;
}

export type WalletErrorKind =
  | 'notInstalled'
  | 'locked'
  | 'rejected'
  | 'wrongNetwork'
  | 'unknownNetwork'
  | 'insufficientFunds'
  | 'pendingPopup'
  | 'noAccount'
  | 'notConnected'
  | 'txFailed'
  | 'feeTooHigh'
  /** The Adena account is not the one the page was using: nothing was signed. */
  | 'accountChanged'
  | 'reviewChanged'
  | 'unexpected';

export class WalletError extends Error {
  constructor(
    readonly kind: WalletErrorKind,
    readonly detail = '',
  ) {
    super(detail || kind);
    this.name = 'WalletError';
  }
}

declare global {
  interface Window {
    adena?: AdenaLike;
    /** Dev-only E2E hook; ignored (and stripped) in production builds. */
    __FLICK_TEST_WALLET__?: AdenaLike;
  }
}

/** Returns the wallet provider, or null if Adena is not installed. */
export function provider(): AdenaLike | null {
  if (import.meta.env.DEV) {
    const test = window.__FLICK_TEST_WALLET__;
    if (test) return test;
  }
  return window.adena ?? null;
}

/** Adena injects itself shortly after page load; wait briefly for it. */
export async function waitForProvider(ms = 1500): Promise<AdenaLike | null> {
  const start = Date.now();
  for (;;) {
    const p = provider();
    if (p || Date.now() - start >= ms) return p;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Maps an Adena failure response to a WalletError. */
export function toWalletError(res: AdenaResponse | undefined): WalletError {
  if (!res) return new WalletError('unexpected', 'no response from wallet');
  switch (res.type) {
    case 'WALLET_LOCKED':
      return new WalletError('locked');
    case 'TRANSACTION_REJECTED':
    case 'SIGN_REJECTED':
    case 'CONNECTION_REJECTED':
    case 'SWITCH_NETWORK_REJECTED':
    case 'ADD_NETWORK_REJECTED':
      return new WalletError('rejected');
    case 'UNRESOLVED_TRANSACTION_EXISTS':
      return new WalletError('pendingPopup');
    case 'NO_ACCOUNT':
      return new WalletError('noAccount');
    case 'NOT_CONNECTED':
      return new WalletError('notConnected');
    case 'UNADDED_NETWORK':
      return new WalletError('unknownNetwork');
    case 'TRANSACTION_FAILED': {
      if (isInsufficientFunds(res.data) || isInsufficientFunds(res.message)) return new WalletError('insufficientFunds');
      // A transport failure can also arrive as TRANSACTION_FAILED. Only
      // a definite rejection should reopen a form after wallet approval.
      const detail = chainErrorMessage(res.data) || chainErrorMessage(res.message);
      if (!detail || /timed?\s*out|timeout|failed to fetch|network error|connection (?:reset|lost|closed)|socket hang up|unavailable|econnreset|etimedout/i.test(detail)) {
        return new WalletError('unexpected', detail);
      }
      return new WalletError('txFailed', detail);
    }
    default:
      return new WalletError('unexpected', res.message || res.type || 'unknown wallet error');
  }
}

function ok(res: AdenaResponse | undefined): boolean {
  return !!res && (res.status === 'success' || res.code === 0);
}

export interface Account {
  publicKey?: string;
  address: string;
  balance: bigint;
  chainId: string;
}

export class Wallet {
  /** Called when Adena's account differs from the one a call was made for (the page then re-reads it). */
  onAccountMismatch: (() => void) | null = null;

  constructor(private readonly cfg: FlickConfig, private readonly connectedAccount: () => string | null) {}

  private async p(): Promise<AdenaLike> {
    const p = await waitForProvider();
    if (!p) throw new WalletError('notInstalled');
    return p;
  }

  async installed(): Promise<boolean> {
    return (await waitForProvider()) !== null;
  }

  /** Connects the site (AddEstablish) and returns the account. */
  async connect(): Promise<Account> {
    const p = await this.p();
    const res = await p.AddEstablish('Flick');
    if (!ok(res) && res?.type !== 'ALREADY_CONNECTED') throw toWalletError(res);
    return this.account();
  }

  async account(): Promise<Account> {
    const p = await this.p();
    const res = await p.GetAccount();
    if (!ok(res) || !res.data) throw toWalletError(res);
    let chainId = res.data.chainId;
    if (p.GetNetwork) {
      try {
        const n = await p.GetNetwork();
        if (ok(n) && n.data?.chainId) chainId = n.data.chainId;
      } catch {
        /* older Adena: use the account's chain id */
      }
    }
    const account: Account = { address: res.data.address, balance: ugnotFromCoins(res.data.coins), chainId };
    const key = res.data.publicKey;
    if (key?.['@type'] === '/tm.PubKeySecp256k1' && typeof key.value === 'string' &&
        /^[A-Za-z0-9+/]{44}$/.test(key.value) && [2, 3].includes(atob(key.value).charCodeAt(0))) {
      account.publicKey = key.value;
    }
    return account;
  }

  /** Asks Adena to switch to the configured chain, adding it first if needed. */
  async switchNetwork(): Promise<void> {
    const p = await this.p();
    if (!p.SwitchNetwork) throw new WalletError('wrongNetwork');
    let res = await p.SwitchNetwork(this.cfg.chainId);
    if (ok(res) || res?.type === 'REDUNDANT_CHANGE_REQUEST') return;
    if (res?.type === 'UNADDED_NETWORK' && p.AddNetwork) {
      const add = await p.AddNetwork({ chainId: this.cfg.chainId, rpcUrl: this.cfg.rpcUrl, chainName: this.cfg.chainName });
      if (!ok(add) && add?.type !== 'NETWORK_ALREADY_EXISTS') throw toWalletError(add);
      res = await p.SwitchNetwork(this.cfg.chainId);
      if (ok(res) || res?.type === 'REDUNDANT_CHANGE_REQUEST') return;
    }
    throw toWalletError(res);
  }

  /** Opens Adena. Known failures throw. A lost reply returns an empty hash for read-only recovery. */
  async call(caller: string, func: string, args: string[], sendUgnot = 0n, signal?: AbortSignal,
    beforeSign?: (networkFee: bigint) => boolean): Promise<Submission> {
    signal?.throwIfAborted();
    const p = await this.p();
    const gasWanted = gasWantedFor(this.cfg, func);
    const fee = await currentGasFee(this.cfg, func);
    // A hostile RPC/proxy could report a huge gas price: never attach more than
    // MAX_GAS_FEE, nor more than MAX_GAS_PRICE_UGNOT_PER_1000 per 1000 gas.
    if (!gasFeeOk(fee, gasWanted)) throw new WalletError('feeTooHigh', fee.toString()); // detail = fee in ugnot
    signal?.throwIfAborted();
    const acct = await this.account();
    if (acct.chainId !== this.cfg.chainId) throw new WalletError('wrongNetwork', acct.chainId);
    // A user can disconnect or edit a form while the provider is reading
    // the account. Make the last check synchronous with opening the popup.
    signal?.throwIfAborted();
    const connected = this.connectedAccount();
    if (!connected) throw new WalletError('notConnected');
    if (acct.address !== caller || connected !== caller) {
      this.onAccountMismatch?.();
      throw new WalletError('accountChanged', acct.address);
    }
    if (acct.balance < sendUgnot + fee) throw new WalletError('insufficientFunds');
    if (beforeSign && !beforeSign(fee)) throw new WalletError('reviewChanged');
    let res: AdenaResponse<TxSuccess>;
    try {
      res = await p.DoContract({
        messages: [
          {
            type: '/vm.m_call',
            value: {
              caller,
              send: coinsString(sendUgnot),
              pkg_path: this.cfg.realmPath,
              func,
              args,
            },
          },
        ],
        gasFee: Number(fee),
        gasWanted,
        memo: '',
      });
    } catch {
      return { hash: '' };
    }
    if (!ok(res)) {
      const err = toWalletError(res);
      if (err.kind !== 'unexpected') throw err;
      return { hash: '' };
    }
    return {
      hash: typeof res.data?.hash === 'string' ? res.data.hash.trim() : '',
      deliverTx: res.data?.deliverTx,
    };
  }

  onChange(cb: () => void): void {
    const p = provider();
    if (!p?.On) return;
    try {
      p.On('changedAccount', () => cb());
      p.On('changedNetwork', () => cb());
    } catch {
      /* ignore */
    }
  }
}
