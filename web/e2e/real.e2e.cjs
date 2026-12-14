// Full-stack end-to-end test: real local chain (scripts/dev-chain.sh), real
// server (flick/server on :8787) and the web dev server (:5173). Adena is
// replaced by the DEV-only test wallet hook, whose DoContract signs and
// broadcasts the exact /vm.m_call with gnokey and the local dev keys.
//
// Usage (from flick/web):  CHROME_PATH=... node e2e/real.e2e.cjs
// Env: FLICK_URL (default http://127.0.0.1:5173), FLICK_RPC (default: rpcUrl of public/config.json),
// GNOKEY_HOME (default ../.devkeys)

const { chromium } = require('playwright-core');
const { execFileSync } = require('child_process');
const path = require('path');

const BASE = process.env.FLICK_URL || 'http://127.0.0.1:5173';
// Chain RPC for gnokey (balances, queries, broadcasts): FLICK_RPC, else the site's config.json.
const RPC = process.env.FLICK_RPC || require('../public/config.json').rpcUrl || 'http://127.0.0.1:26657';
const KH = process.env.GNOKEY_HOME || path.resolve(__dirname, '../../.devkeys');
const GNOKEY = process.env.GNOKEY_PATH || path.join(process.env.HOME, 'go/bin/gnokey');
const config = require('../public/config.json');
const REALM = config.realmPath;
let failures = 0;
const gasUsed = [];
const ok = (c, msg) => { console.log((c ? 'PASS ' : 'FAIL ') + msg); if (!c) failures++; };

const keys = {};
for (const line of execFileSync(GNOKEY, ['list', '-home', KH]).toString().split('\n')) {
  const m = line.match(/^\d+\. (\S+) .*addr: (g1[0-9a-z]+)/);
  if (m) keys[m[2]] = m[1];
}
const addrOf = (name) => Object.keys(keys).find((a) => keys[a] === name);
const ALICE = addrOf('alice'), BOB = addrOf('bob');

function balance(a) {
  const out = execFileSync(GNOKEY, ['query', `bank/balances/${a}`, '-remote', RPC]).toString();
  const m = out.match(/"(\d+)ugnot"/);
  return m ? BigInt(m[1]) : 0n;
}

function qeval(expr) {
  return execFileSync(GNOKEY, ['query', 'vm/qeval', '-data', `${REALM}.${expr}`, '-remote', RPC]).toString();
}

// Signs and broadcasts one /vm.m_call like Adena would, returning an Adena-shaped response.
function gnokeyCall(tx) {
  const m = tx.messages[0].value;
  const key = keys[m.caller];
  if (!key) return { code: 4000, status: 'failure', type: 'TRANSACTION_FAILED', data: { log: 'unknown caller' } };
  const args = ['maketx', 'call', '-pkgpath', m.pkg_path, '-func', m.func];
  for (const a of m.args) args.push('-args', a);
  if (m.send) args.push('-send', m.send);
  // Use exactly the gas the page asked for, so the per-call limits are tested on a real chain.
  gasUsed.push({ func: m.func, gasWanted: tx.gasWanted, gasFee: tx.gasFee });
  args.push('-gas-fee', `${tx.gasFee}ugnot`, '-gas-wanted', String(tx.gasWanted), '-broadcast', '-chainid', 'dev', '-remote', RPC, '-home', KH, '-insecure-password-stdin', key);
  try {
    const out = execFileSync(GNOKEY, args, { input: 'devpassword\n' }).toString();
    const hash = (out.match(/TX HASH:\s+(\S+)/) || [])[1];
    const height = (out.match(/HEIGHT:\s+(\d+)/) || [])[1];
    const data = (out.match(/^OK!\n|DATA:\s+(.*)$/m) || [])[1];
    return { code: 0, status: 'success', type: 'TRANSACTION_SUCCESS', data: { hash, height, deliverTx: data ? { ResponseBase: { Data: Buffer.from(data).toString('base64'), Events: [] } } : undefined } };
  } catch (e) {
    const log = (e.stdout || '').toString() + (e.stderr || '').toString();
    return { code: 4001, status: 'failure', type: 'TRANSACTION_FAILED', data: { log } };
  }
}

const wallet = (addr) => `
  window.__FLICK_TEST_WALLET__ = {
    AddEstablish: async () => ({ code: 0, status: 'success', type: 'CONNECTION_SUCCESS' }),
    GetAccount: async () => ({ code: 0, status: 'success', type: 'GET_ACCOUNT', data: { address: '${addr}', coins: '1000000000ugnot', chainId: 'dev' } }),
    GetNetwork: async () => ({ code: 0, status: 'success', type: 'GET_NETWORK', data: { chainId: 'dev' } }),
    DoContract: async (tx) => window.__gnokeyCall(tx),
  };`;

async function walletContext(b, addr) {
  const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.exposeFunction('__gnokeyCall', gnokeyCall);
  await ctx.addInitScript(wallet(addr));
  // Exercise the same read route as the Onyx site, with the local API.
  await ctx.route('**/config.json', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), rpcProxy: true } });
  });
  return ctx;
}

(async () => {
  const b = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
  const newContext = b.newContext.bind(b);
  b.newContext = (o = {}) => newContext({ locale: 'en-US', ...o });
  const errors = [];

  // ---- send by link (alice) → claim by pasted address (new recipient, no extension)
  let link;
  {
    const ctx = await walletContext(b, ALICE);
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('text=Connected', { timeout: 15000 });
    ok((await p.textContent('.wallet-balance')).replace(/\s+/g, ' ').trim() === 'Balance 1000 GNOT', 'balance next to the amount input has no thousands separator');
    await p.fill('.input-amount', '1.5');
    await p.fill('textarea', 'Real e2e gift');
    await p.waitForSelector('.bd-total:has-text("GNOT")', { timeout: 15000 });
    await p.click('button:has-text("Create link")');
    await p.waitForSelector('text=Your Flick is ready', { timeout: 30000 });
    link = await p.inputValue('.link-input');
    ok(/\/c#\d+\.[0-9a-f]{64}$/.test(link), 'link created on chain: ' + link.replace(/\.[0-9a-f]{64}$/, '.<secret>'));
    const id = Number(link.match(/#(\d+)\./)[1]);
    ok(qeval(`EnvelopeOf(${id})`).includes('Real e2e gift'), 'envelope exists on chain');
    await ctx.close();
  }
  {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    // gnodev funds every account imported at genesis. Use a fresh disposable
    // local destination outside that set, as a browser without Adena would.
    const {bech32} = await import('@scure/base');
    const newcomer = bech32.encode('g', bech32.toWords(require('node:crypto').randomBytes(20)));
    const before = balance(newcomer);
    ok(before === 0n, 'new recipient starts with zero GNOT (' + before + ' ugnot)');
    await p.goto(link);
    await p.waitForSelector('.envelope', { timeout: 15000 });
    await p.click('text=Paste an address');
    await p.fill('input[placeholder="g1…"]', newcomer);
    await p.check('.confirm-addr input[type=checkbox]');
    const settled = p.waitForResponse(r => r.url().endsWith('/relay/claim') && r.request().method() === 'POST');
    await p.click('button:has-text("Claim 1.5 GNOT")');
    await p.waitForSelector('h1:text-is("1.5 GNOT is yours!")', { timeout: 30000 });
    const after = balance(newcomer);
    ok(after === 1500000n, 'new recipient received exactly 1.5 GNOT via the real relay (' + after + ' ugnot)');
    const {height, txHash} = await (await settled).json();
    const {captureClaim} = await import('../scripts/capture-claim.mjs');
    const demoClaim = await captureClaim(config, height, txHash, newcomer, RPC);
    ok(demoClaim.amount === '1500000' && demoClaim.id === link.split('#')[1].split('.')[0], 'receipt matches transaction and envelope');
    if (!failures && process.env.FLICK_DEV_RECEIPT) require('node:fs').writeFileSync(process.env.FLICK_DEV_RECEIPT,
      JSON.stringify({...demoClaim, startBalance: before.toString()}), {flag:'wx'});
    await p.goto(link);
    await p.waitForTimeout(1500);
    ok(!(await p.isVisible('button:has-text("Claim 1.5 GNOT")')), 'claimed link no longer claimable');
    await ctx.close();
  }

  // ---- request (bob, pasted) → pay (alice)
  {
    const ctx = await walletContext(b, ALICE);
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    const requester = await b.newContext();
    const q = await requester.newPage();
    q.on('pageerror', (e) => errors.push(e.message));
    await q.goto(`${BASE}/request`);
    await q.click('text=Paste an address');
    await q.fill('input[placeholder="g1…"]', BOB);
    await q.check('.confirm-addr input[type=checkbox]');
    await q.fill('.input-amount', '0.7');
    await q.click('button:has-text("Create request link")');
    const request = new URL(await q.inputValue('.link-input'));
    const ref = request.searchParams.get('ref');
    ok(ref && request.searchParams.get('to') === BOB, 'request created for Bob');
    const before = balance(BOB);
    await p.goto(request.href);
    await p.waitForSelector('button:has-text("Pay 0.7 GNOT")', { timeout: 15000 });
    await p.waitForSelector('.bd-total:has-text("GNOT")', { timeout: 15000 });
    await p.click('button:has-text("Pay 0.7 GNOT")');
    await p.waitForSelector('text=Paid ✓', { timeout: 30000 });
    await q.waitForSelector('h1:text-is("You got paid!")', { timeout: 15000 });
    ok(await q.isVisible('.status-success'), 'requester saw the live payment');
    await requester.close();
    ok(balance(BOB) - before === 700000n, 'pay forwarded 0.7 GNOT to bob');
    ok(qeval(`PayStatus("${BOB}", "${ref}")`).includes('700000'), 'PayStatus recorded');
    // A second wallet approved against the same initial total. Simulate
    // after the first payment has committed and verify the precise refusal.
    const attempt = require('child_process').spawnSync(GNOKEY, [
      'maketx', 'call', '-pkgpath', REALM, '-func', 'PayIfUnchanged', '-args', BOB, '-args', ref, '-args', '0',
      '-send', '700000ugnot', '-gas-fee', '25000ugnot', '-gas-wanted', '25000000', '-simulate', 'only',
      '-chainid', 'dev', '-remote', RPC, '-home', KH, '-insecure-password-stdin', 'test1',
    ], { input: 'devpassword\n', encoding: 'utf8' });
    ok(/payment total changed/.test(attempt.stdout + attempt.stderr), 'second wallet with stale total refused on chain');
    await ctx.close();
  }

  // ---- mine: create another link and cancel it from the list
  {
    const ctx = await walletContext(b, ALICE);
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('text=Connected', { timeout: 15000 });
    await p.fill('.input-amount', '0.3');
    await p.waitForSelector('.bd-total:has-text("GNOT")', { timeout: 15000 });
    await p.click('button:has-text("Create link")');
    await p.waitForSelector('text=Your Flick is ready', { timeout: 30000 });
    const l2 = await p.inputValue('.link-input');
    const id = Number(l2.match(/#(\d+)\./)[1]);
    await p.click('a.nav-link:has-text("My Flicks")');
    await p.waitForSelector('.env-list .env', { timeout: 15000 });
    const row = p.locator('.env-list .env', { hasText: '0.3' }).first();
    await row.locator('button:text-is("Cancel")').click();
    await row.locator('.cost-preview:has-text("Estimated using a live simulation")').waitFor({ timeout: 15000 });
    await row.locator('button:has-text("Yes, cancel and refund 0.33 GNOT")').click();
    await p.waitForSelector('text=Cancelled: 0.3 GNOT and the 0.03 GNOT relay fee are back in your wallet.', { timeout: 30000 });
    ok(qeval(`EnvelopeOf(${id})`).includes('("" string)'), 'envelope cancelled on chain');
    await ctx.close();
  }

  const want = { CreateLink: 25000000, PayIfUnchanged: 25000000, Cancel: 25000000 };
  ok(gasUsed.length >= 4 && gasUsed.every((g) => g.gasWanted === want[g.func] && g.gasFee === g.gasWanted / 1000), 'per-call gas accepted by the chain: ' + JSON.stringify(gasUsed));
  ok(errors.length === 0, 'no page errors ' + JSON.stringify(errors));
  await b.close();
  console.log(failures ? `${failures} FAILURES` : 'ALL REAL E2E PASSED');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
