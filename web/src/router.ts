import type { Child } from './ui/dom';

export interface PageCtx {
  url: URL;
  /** Aborted when the user leaves the page (or it re-renders). */
  signal: AbortSignal;
  navigate(path: string, replace?: boolean): void;
  setTitle(title: string): void;
}

export type PageFn = (ctx: PageCtx) => Child | Promise<Child>;

export interface Route {
  path: string;
  load: () => Promise<{ default: PageFn }>;
}

export function normalizePath(p: string): string {
  const s = p.replace(/\/+$/, '');
  return s === '' ? '/' : s;
}
