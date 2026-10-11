// Page memory: the last `ok` answer the side panel was shown for each page, so a return to the
// page shows its links at once, before the dwell, while the scheduler re-checks them quietly
// (jobScheduler.ts). Keyed by core start, origin and page URL (the fragment ignored); one
// entry per page, the latest answer wins. Unlike the resume cache (resumeCache.ts) nothing here
// is matched against the job's inputs and nothing ages: an entry stays until the core stops,
// Scout pauses (`clear`), or the scheduler drops it (`dropWhere`: its origin loses its
// permission or its suggestions switch, or page capture or the browser-context grant is
// withdrawn and the answer saw activity). An `empty` answer is never remembered: there is
// nothing to show. In memory only; at most PAGE_MEMORY_MAX pages, storing past it evicts the
// oldest-stored.

/** Upper bound on remembered pages. */
export const PAGE_MEMORY_MAX = 32;

export interface PageKey {
  coreInstanceId: string;
  origin: string;
  /** The page URL; the fragment is ignored. */
  url: string;
}

export interface PageMemory<T> {
  /** Remember `answer` as the page's last shown one; `hadActivity`: the job that made it saw activity. */
  remember(page: PageKey, answer: T, opts: { hadActivity: boolean }): void;
  /** The page's last shown answer, or null. */
  recall(page: PageKey): T | null;
  /** Drop the pages `drop` names: an origin no longer permitted or switched off, or an answer that saw activity now withdrawn. */
  dropWhere(drop: (entry: { origin: string; hadActivity: boolean }) => boolean): void;
  /** Forget every page. */
  clear(): void;
  readonly size: number;
}

function stripFragment(url: string): string {
  const hash = url.indexOf("#");
  return hash === -1 ? url : url.slice(0, hash);
}

export function createPageMemory<T>(): PageMemory<T> {
  const entries = new Map<string, { answer: T; origin: string; hadActivity: boolean }>();
  const id = (p: PageKey): string => JSON.stringify([p.coreInstanceId, p.origin, stripFragment(p.url)]);
  return {
    get size() {
      return entries.size;
    },
    remember(page, answer, opts) {
      const k = id(page);
      entries.delete(k);
      entries.set(k, { answer, origin: page.origin, hadActivity: opts.hadActivity });
      while (entries.size > PAGE_MEMORY_MAX) entries.delete(entries.keys().next().value as string);
    },
    recall(page) {
      return entries.get(id(page))?.answer ?? null;
    },
    dropWhere(drop) {
      for (const [k, e] of entries) if (drop({ origin: e.origin, hadActivity: e.hadActivity })) entries.delete(k);
    },
    clear() {
      entries.clear();
    },
  };
}
