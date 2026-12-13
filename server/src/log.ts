// Minimal structured logger. Rule: never log keys, passwords, bind tokens,
// link secrets or signatures, and never log a platform handle together with
// an address.

export type Level = "debug" | "info" | "warn" | "error";
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

export function createLogger(level: Level = "info", base: Record<string, unknown> = {}): Logger {
  const min = order[level];
  const emit = (lvl: Level, msg: string, fields?: Record<string, unknown>) => {
    if (order[lvl] < min) return;
    const line = JSON.stringify({ t: new Date().toISOString(), level: lvl, msg, ...base, ...fields });
    (lvl === "error" || lvl === "warn" ? process.stderr : process.stdout).write(line + "\n");
  };
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
    child: (f) => createLogger(level, { ...base, ...f }),
  };
}

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return silentLogger;
  },
};

/** Error message safe to log (first line, bounded length). */
export function errMsg(e: unknown, secrets: readonly string[] = []): string {
  let s = e instanceof Error ? e.message : String(e);
  // Redact before shortening: a secret cut in half would no longer match.
  for (const x of secrets) if (x) s = s.split(x).join("<redacted>");
  return s.split("\n")[0]!.slice(0, 300);
}

/** The parts of a bot token worth redacting: the whole token and its secret half. */
export function tokenSecrets(token: string): string[] {
  const i = token.indexOf(":");
  return i > 0 ? [token, token.slice(i + 1)] : [token];
}
