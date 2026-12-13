import { en } from './en';

export type Key = keyof typeof en;
export type Params = Record<string, string | number | bigint>;

/** Translates `key`, replacing `{name}` placeholders with params. */
export function t(key: Key, params?: Params): string {
  const s = en[key] ?? key;
  const out = params ? s.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m)) : s;
  return keepUnit(out);
}

/** "5 GNOT" never breaks between the number and the unit (non-breaking space). */
export function keepUnit(s: string): string {
  return s.replace(/(\d) GNOT/g, '$1 GNOT');
}

/** Plural: uses `<base>.one` for n == 1, else `<base>.other`; `{n}` is replaced. */
export function tn(base: PluralBase, n: number | bigint, params?: Params): string {
  const key = (Number(n) === 1 ? `${base}.one` : `${base}.other`) as Key;
  return t(key, { ...params, n });
}

type PluralBase = Key extends infer K ? (K extends `${infer B}.one` ? B : never) : never;
