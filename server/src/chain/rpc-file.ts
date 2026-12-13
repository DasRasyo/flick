import { readFile } from "node:fs/promises";
import type { Logger } from "../log.js";
import type { RpcClient } from "./rpc.js";

export function parseProviders(text: string): string[] {
  const urls = text.split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith("#")).map(s => {
    if (!/^https:\/\//i.test(s) || /[\s?#]/.test(s)) throw Error("Expected one HTTPS URL per line");
    const u = new URL(s);
    if (u.username || u.password) throw Error("No credentials in RPC URLs");
    return (u.origin + u.pathname).replace(/\/+$/, "");
  });
  if (!urls.length || new Set(urls).size !== urls.length) throw Error("Empty or duplicate RPC list");
  return urls;
}

// Mount a directory, not a single file. Editors that replace a file by rename
// must be visible to both processes. Never log operator-supplied file contents.
export async function watchProviders(rpc: RpcClient, chainId: string, log: Logger, file = `rpc/${chainId}.txt`) {
  let current: string | undefined;
  let warned = false;
  let busy = false;
  const refresh = async (initial: boolean) => {
    if (busy) return;
    busy = true;
    try {
      const text = await readFile(file, "utf8");
      if (current !== text) {
        const urls = parseProviders(text);
        await rpc.useProviders(chainId, urls);
        current = text;
        log.info("RPC list active", { chainId, count: urls.length });
      }
      if (warned) log.info("RPC list restored");
      warned = false;
    } catch (err) {
      if (current === undefined && (err as NodeJS.ErrnoException).code === "ENOENT") return;
      if (initial) throw Error("Cannot activate RPC list for " + chainId + ". Check the file and node status.");
      if (!warned) log.warn("RPC list unavailable or invalid, keeping previous configuration", { chainId });
      warned = true;
    } finally {
      busy = false;
    }
  };
  await refresh(true);
  const timer = setInterval(() => void refresh(false), 5_000);
  timer.unref();
  return () => clearInterval(timer);
}
