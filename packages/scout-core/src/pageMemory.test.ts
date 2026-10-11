import { describe, expect, it } from "vitest";
import { createPageMemory, PAGE_MEMORY_MAX, type PageKey } from "./pageMemory.js";

describe("page memory", () => {
  const page = (extra: Partial<PageKey> = {}): PageKey => ({ coreInstanceId: "core", origin: "https://docs.example.com", url: "https://docs.example.com/billing#top", ...extra });

  it("recalls a page's last answer (the fragment ignored) with no time limit; core, origin, path and query count", () => {
    const memory = createPageMemory<string>();
    memory.remember(page(), "answer", { hadActivity: true });
    expect(memory.recall(page({ url: "https://docs.example.com/billing" }))).toBe("answer");
    for (const other of [
      { coreInstanceId: "core-2" },
      { origin: "https://docs2.example.com" },
      { url: "https://docs.example.com/other" },
      { url: "https://docs.example.com/billing?tab=2" },
    ]) {
      expect(memory.recall(page(other)), JSON.stringify(other)).toBeNull();
    }
  });

  it("one entry per page: a later answer replaces the earlier one", () => {
    const memory = createPageMemory<string>();
    memory.remember(page(), "a", { hadActivity: true });
    memory.remember(page({ url: "https://docs.example.com/billing#other" }), "b", { hadActivity: false });
    expect(memory.size).toBe(1);
    expect(memory.recall(page())).toBe("b");
  });

  it(`holds at most ${PAGE_MEMORY_MAX} pages, evicting the oldest-stored; remembering a page again refreshes its order`, () => {
    const memory = createPageMemory<string>();
    const nth = (i: number) => page({ url: `https://docs.example.com/p${i}` });
    for (let i = 0; i < PAGE_MEMORY_MAX; i++) memory.remember(nth(i), `r${i}`, { hadActivity: false });
    memory.remember(nth(0), "r0-again", { hadActivity: false });
    memory.remember(nth(99), "new", { hadActivity: false });
    expect(memory.size).toBe(PAGE_MEMORY_MAX);
    expect(memory.recall(nth(1))).toBeNull();
    expect(memory.recall(nth(0))).toBe("r0-again");
    expect(memory.recall(nth(99))).toBe("new");
  });

  it("dropWhere() removes the pages the predicate names, by origin or by whether the answer saw activity; clear() empties it", () => {
    const memory = createPageMemory<string>();
    memory.remember(page(), "a", { hadActivity: true });
    memory.remember(page({ url: "https://docs.example.com/plain" }), "p", { hadActivity: false });
    memory.remember(page({ origin: "https://other.example.com", url: "https://other.example.com/" }), "b", { hadActivity: false });
    memory.dropWhere((e) => e.origin === "https://other.example.com");
    expect(memory.size).toBe(2);
    memory.dropWhere((e) => e.hadActivity);
    expect(memory.size).toBe(1);
    expect(memory.recall(page({ url: "https://docs.example.com/plain" }))).toBe("p");
    memory.clear();
    expect(memory.size).toBe(0);
    expect(memory.recall(page({ url: "https://docs.example.com/plain" }))).toBeNull();
  });
});
