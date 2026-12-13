// Read-only capture of a single team demo. Never accept a private claim URL.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readConfig } from './csp.mjs';

export async function captureClaim(cfg, height, hash, recipient, rpc = cfg.rpcUrl) {
  if (!Number.isSafeInteger(height) || height < 1 || !/^g1[a-z0-9]{38}$/.test(recipient)) throw Error('Expected block height and recipient');
  const digest = /^[\da-f]{64}$/i.test(hash) ? Buffer.from(hash, 'hex') : Buffer.from(hash, 'base64');
  if (digest.length !== 32 || (hash.length !== 64 && digest.toString('base64') !== hash)) throw Error('Expected transaction hash');
  async function query(method) {
    const response = await fetch(rpc, {method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0', id:1, method, params:{height:String(height)}}),
      signal:AbortSignal.timeout(20000)});
    if (!response.ok) throw Error('RPC HTTP ' + response.status);
    const {result} = await response.json();
    if (!result) throw Error(method + ' unavailable');
    return result;
  }
  const [{block}, results] = await Promise.all([query('block'), query('block_results')]);
  if (block?.header?.chain_id !== cfg.chainId || Number(block.header.height) !== height || Number(results.height) !== height)
    throw Error('Unexpected chain or block');
  const txs = block.data.txs;
  const index = txs.findIndex(tx => createHash('sha256').update(Buffer.from(tx, 'base64')).digest().equals(digest));
  const outcomes = results.results?.deliver_tx;
  if (index < 0 || outcomes?.length !== txs.length) throw Error('Transaction missing from block');
  const base = outcomes[index]?.ResponseBase;
  const matches = base?.Events?.filter(e => e.type === 'Claimed' && e.pkg_path === cfg.realmPath);
  if (base?.Error !== null || matches?.length !== 1) throw Error('Expected a successful Flick claim');
  const {id, amount, to, relayer, handle} = Object.fromEntries(matches[0].attrs.map(a => [a.key, a.value]));
  if (handle !== undefined || !/^[1-9]\d*$/.test(amount) || !/^[1-9]\d*$/.test(id) ||
      to !== recipient || !/^g1[a-z0-9]{38}$/.test(relayer) || to === relayer)
    throw Error('Expected a relayed link claim for this recipient');
  return {chainId: cfg.chainId, realmPath: cfg.realmPath, height, hash:digest.toString('hex').toUpperCase(), id, amount, to, relayer};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [height, hash, recipient] = process.argv.slice(2);
  const demoClaim = await captureClaim(readConfig(), Number(height), hash, recipient, process.env.FLICK_RPC);
  console.log(JSON.stringify({demoClaim}, null, 2));
}
