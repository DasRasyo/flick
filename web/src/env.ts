// Process-wide singletons set once at boot.
import type { FlickConfig } from './lib/config';
import { Wallet, type Account } from './lib/wallet';

let _cfg: FlickConfig | null = null;
let _wallet: Wallet | null = null;

export function initEnv(cfg: FlickConfig): void {
  _cfg = cfg;
  _wallet = new Wallet(cfg, () => walletState.account?.address ?? null);
  _wallet.onChange(() => {
    if (walletState.account) void refreshAccount();
  });
  // A call found another Adena account than the page shows: show the real one.
  _wallet.onAccountMismatch = () => void refreshAccount();
}

export function cfg(): FlickConfig {
  if (!_cfg) throw new Error('config not loaded');
  return _cfg;
}

export function wallet(): Wallet {
  if (!_wallet) throw new Error('config not loaded');
  return _wallet;
}

/** Connected Adena account shared by all pages. */
export const walletState: { account: Account | null } = { account: null };
const listeners = new Set<() => void>();

export function onWalletChange(cb: () => void, signal?: AbortSignal): void {
  listeners.add(cb);
  signal?.addEventListener('abort', () => listeners.delete(cb));
}

function emit(): void {
  for (const l of [...listeners]) l();
}

let refreshVersion = 0;
export function setAccount(a: Account | null): void {
  refreshVersion++;
  walletState.account = a;
  emit();
}

/*
 * "Disconnect" is remembered for this tab (sessionStorage), so the silent
 * reconnect that pages do on load does not undo it on the next navigation.
 * Clicking Connect (or any action that connects) clears it.
 */
const DISCONNECTED_KEY = 'flick.disconnected';
let disconnectedInTab: boolean | null = null;

function session(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function userDisconnected(): boolean {
  if (disconnectedInTab !== null) return disconnectedInTab;
  try {
    return session()?.getItem(DISCONNECTED_KEY) === '1';
  } catch {
    return false;
  }
}

/** The user clicked "Disconnect": forget the account and skip silent reconnects in this tab. */
export function disconnectWallet(): void {
  disconnectedInTab = true;
  try {
    session()?.setItem(DISCONNECTED_KEY, '1');
  } catch {
    /* Memory still covers same-tab navigation. */
  }
  setAccount(null);
}

export async function connectWallet(): Promise<Account> {
  const a = await wallet().connect();
  disconnectedInTab = false;
  try {
    session()?.removeItem(DISCONNECTED_KEY);
  } catch {
    /* ignore */
  }
  setAccount(a);
  return a;
}

/** Picks up an existing Adena connection without a pop-up, unless the user disconnected in this tab. */
export async function silentRefresh(): Promise<Account | null> {
  if (userDisconnected()) return null;
  return refreshAccount();
}

export async function refreshAccount(): Promise<Account | null> {
  const version = ++refreshVersion;
  const a = await wallet().account().catch(() => null);
  // A newer wallet event or a deliberate disconnect wins over a slow read.
  if (version === refreshVersion) setAccount(a);
  return walletState.account;
}

export function onRightNetwork(): boolean {
  return !!walletState.account && walletState.account.chainId === cfg().chainId;
}
