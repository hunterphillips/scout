import type {
  BrowserObservation,
  FocusObservation,
  ObservationFrame,
  PageTextObservation,
  PanelState,
  ToChromeFrame,
} from "@scout/contracts";
import { describe, expect, it } from "vitest";
import type { DiscoveryResult } from "./capabilities/discovery.js";
import type { IngestReport } from "./capabilities/store.js";
import type { CatalogResolution } from "./catalog/resolveCatalog.js";
import type { Timers } from "./clock.js";
import { ACTIVITY_TTL_MS, type ActivityStore, createActivityStore } from "./activity/store.js";
import { type Coordinator, type CoordinatorCapabilities, type CoordinatorOptions, createCoordinator } from "./coordinator.js";
import type { DiagnosticFields, Diagnostics } from "./diagnostics.js";
import { DWELL_MS } from "./dwell.js";
import type { GuardedFetchResult } from "./fetch/guardedFetch.js";
import { createOriginFetchSession, type OriginFetchSession } from "./fetch/originSession.js";
import { createJobScheduler, type JobScheduler } from "./jobScheduler.js";
import { createResultRegistry } from "./results.js";
import type { PanelSink } from "./panelSinks.js";
import type { SocketClient } from "./socketServer.js";

/** The native app's stdio sink: the sender of every command these tests hand in. */
const STDIO: PanelSink = { id: "stdio", kind: "stdio", send: () => {} };

const STRIPE = "https://docs.stripe.com/payments/checkout";
const ISSUE = "https://linear.app/acme/issue/ENG-42/checkout-fails";
const DEFAULT_GRANTS = ["https://docs.stripe.com/*", "https://www.peakdesign.com/*", "https://linear.app/*"];

/** One-shot timers on a manual clock. */
function fakeTimers() {
  let now = 0;
  let nextId = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: Timers = {
    setTimeout: (fn, ms) => {
      const id = ++nextId;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (h) => void pending.delete(h as number),
  };
  const advance = (ms: number): void => {
    const until = now + ms;
    for (;;) {
      const due = [...pending.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      pending.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = until;
  };
  return { timers, advance };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let queued promise callbacks and pending I/O callbacks run. */
const flushMacro = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

/** Let queued promise callbacks run. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const discoveryFor = (origin: string): DiscoveryResult => ({
  origin,
  checkedAt: 0,
  robots: "not_fetched",
  items: [],
  externalReferences: [],
  skillsOverCap: 0,
  acceptedBytes: 0,
  stats: { requests: 0, refused: 0, ms: 0 },
});

/** Fake discovery wiring: each pass waits on a deferred the test resolves. */
function fakeCapabilities() {
  const passes: Array<{ origin: string; discover: ReturnType<typeof deferred<DiscoveryResult>> }> = [];
  const sessions: Array<{ origin: string; windows: number; cancels: number }> = [];
  const catalogCalls: Array<{ origin: string; session: OriginFetchSession }> = [];
  const ingests: Array<{ origin: string; chromePermitted: boolean }> = [];
  const capabilities: CoordinatorCapabilities = {
    store: {
      ingest: async (discovery, context) => {
        ingests.push({ origin: discovery.origin, chromePermitted: context.chromePermitted });
        return { origin: discovery.origin, results: [], skipped: 0, cleanup: Promise.resolve({ ok: true }) } satisfies IngestReport;
      },
    },
    createFetchSession: (origin) => {
      const rec = { origin, windows: 0, cancels: 0 };
      sessions.push(rec);
      return {
        origin,
        fetch: undefined as unknown as OriginFetchSession["fetch"],
        startWindow: () => void (rec.windows += 1),
        cancel: () => void (rec.cancels += 1),
        isCancelled: () => rec.cancels > 0,
        stats: () => ({ requests: 0, refused: 0, bytesReceived: 0 }),
      };
    },
    resolveCatalog: async (origin, session) => {
      catalogCalls.push({ origin, session });
      return { result: { ok: false }, stats: { requests: 0, refused: 0, bytesReceived: 0, ms: 0 } } as unknown as CatalogResolution;
    },
    discover: (origin, session) => {
      const d = deferred<DiscoveryResult>();
      expect(session.origin).toBe(origin);
      passes.push({ origin, discover: d });
      return d.promise;
    },
  };
  return { capabilities, passes, sessions, catalogCalls, ingests };
}

function fakeClient(id: number) {
  const frameHandlers: Array<(f: ObservationFrame) => void> = [];
  const closeHandlers: Array<() => void> = [];
  const sent: ToChromeFrame[] = [];
  let closed = false;
  const client: SocketClient = {
    id,
    send: (f) => void sent.push(f),
    onFrame: (h) => void frameHandlers.push(h),
    onClose: (h) => void closeHandlers.push(h),
    onDrained: () => {},
    close: () => void (closed = true),
  };
  return {
    client,
    sent,
    get closed() {
      return closed;
    },
    observe: (observation: BrowserObservation) => {
      for (const h of frameHandlers) h({ type: "observation", observation });
    },
    disconnect: () => {
      for (const h of closeHandlers) h();
    },
  };
}

function setup(extra: Partial<CoordinatorOptions> = {}) {
  const clock = { t: 1_000, now: () => clock.t };
  const timers = fakeTimers();
  const panel: PanelState[] = [];
  const events: Array<{ name: string; fields: DiagnosticFields }> = [];
  const diagnostics: Diagnostics = { failures: 0, event: (name, fields = {}) => void events.push({ name, fields }) };
  const coordinator = createCoordinator({
    config: {},
    clock,
    timers: timers.timers,
    diagnostics,
    emitPanel: (s) => void panel.push(s),
    ...extra,
  });
  let seq = 0;
  let permissionsRevision = 100;
  let lastClient: ReturnType<typeof fakeClient> | null = null;
  /** The revision of the last capture_policy the latest sensor received, as the extension stamps it. */
  const policyRevision = (): number | undefined => {
    const p = lastClient?.sent.filter((f) => f.type === "capture_policy").at(-1);
    return p?.type === "capture_policy" ? p.revision : undefined;
  };
  const focus = (overrides: Partial<FocusObservation> = {}): FocusObservation => ({
    kind: "focus",
    seq: ++seq,
    at: clock.t,
    browserFocused: true,
    windowId: 1,
    tabId: 10,
    url: STRIPE,
    documentId: "doc-a",
    ...overrides,
  });
  const pageText = (overrides: Partial<PageTextObservation> = {}): PageTextObservation => ({
    kind: "page_text",
    seq: ++seq,
    at: clock.t,
    tabId: 20,
    documentId: "doc-issue",
    url: ISSUE,
    source: "page",
    title: "An issue",
    text: "Issue body",
    truncated: false,
    ...(policyRevision() !== undefined ? { policyRevision: policyRevision()! } : {}),
    ...overrides,
  });
  const chrome = () => coordinator.handleNativeCommand({ type: "frontmost", bundleId: "com.google.Chrome", at: clock.t }, STDIO);
  /** Attach a sensor without a permissions snapshot. */
  const attach = (id = 1) => {
    const c = fakeClient(id);
    coordinator.attachClient(c.client);
    lastClient = c;
    return c;
  };
  /** A permissions snapshot with the next revision. */
  const grant = (c: ReturnType<typeof attach>, granted: string[] = DEFAULT_GRANTS) =>
    c.observe({ kind: "permissions", revision: ++permissionsRevision, at: clock.t, granted });
  /** Attach a sensor and send the usual snapshot (Stripe, Peak Design, Linear). */
  const connect = (id = 1) => {
    const c = attach(id);
    grant(c);
    return c;
  };
  const acks = (c: ReturnType<typeof attach>) => c.sent.filter((f) => f.type === "ack");
  const policies = (c: ReturnType<typeof attach>) => c.sent.filter((f) => f.type === "capture_policy");
  return { coordinator, clock, panel, events, focus, pageText, chrome, attach, grant, connect, acks, policies, timers: timers.timers, advance: timers.advance };
}

describe("coordinator", () => {
  it("a configured chromeBundleId is the one that counts as Chrome frontmost", () => {
    const { coordinator, focus, connect } = setup({
      config: { chromeBundleId: "com.google.chrome.for.testing" },
    });
    const c = connect();
    coordinator.handleNativeCommand({ type: "frontmost", bundleId: "com.google.Chrome", at: 1 }, STDIO);
    c.observe(focus());
    expect(coordinator.tracker.current()).toBeNull();
    coordinator.handleNativeCommand({ type: "frontmost", bundleId: "com.google.chrome.for.testing", at: 2 }, STDIO);
    expect(coordinator.tracker.current()).not.toBeNull();
    expect(new URL(coordinator.tracker.current()!.origin).hostname).toBe("docs.stripe.com");
  });

  it("starts disconnected and goes idle when a sensor says hello", () => {
    const { panel, connect } = setup();
    expect(panel).toEqual([{ type: "state", status: "disconnected" }]);
    connect();
    expect(panel.at(-1)).toEqual({ type: "state", status: "idle", visitEpoch: 0, permitted: false });
  });

  it("an active visit's idle state carries the permitted hostname only; leaving drops it", () => {
    const { coordinator, panel, focus, chrome, connect } = setup();
    const c = connect();
    chrome();
    c.observe(focus({ url: "https://docs.stripe.com/payments/checkout?q=secret#frag" }));
    const state = panel.at(-1);
    expect(state).toEqual({ type: "state", status: "idle", visitEpoch: coordinator.tracker.epoch, detail: "docs.stripe.com", permitted: true });
    expect(JSON.stringify(state)).not.toContain("payments");
    c.observe(focus({ tabId: 11, url: "https://example.com/" }));
    expect(panel.at(-1)).toEqual({ type: "state", status: "idle", visitEpoch: coordinator.tracker.epoch, permitted: false });
    expect(panel.at(-1)).not.toHaveProperty("detail");
  });

  it("agentView shows the focused permitted visit, the pause state, and whether recommendations are enabled, nothing else", () => {
    const { coordinator, focus, chrome, connect } = setup();
    expect(coordinator.agentView()).toEqual({ currentSite: null, paused: false, recommendationsEnabled: false });
    const c = connect();
    chrome();
    c.observe(focus());
    expect(coordinator.agentView()).toEqual({
      currentSite: { origin: "https://docs.stripe.com", url: STRIPE, visitEpoch: coordinator.tracker.epoch },
      paused: false,
      recommendationsEnabled: false,
    });
    coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    expect(coordinator.agentView().paused).toBe(true);
    c.observe(focus({ url: "https://example.com/" }));
    expect(coordinator.agentView().currentSite).toBeNull();
  });

  it("agentView hides the visit while another app is in front; shownVisit keeps it", () => {
    const { coordinator, focus, chrome, connect } = setup();
    const c = connect();
    chrome();
    c.observe(focus());
    const visit = coordinator.tracker.current();
    coordinator.handleNativeCommand({ type: "frontmost", bundleId: "com.apple.Terminal", at: 1 }, STDIO);
    expect(coordinator.agentView()).toEqual({ currentSite: null, paused: false, recommendationsEnabled: false });
    expect(coordinator.shownVisit()).toBe(visit);
    chrome();
    expect(coordinator.agentView().currentSite).toMatchObject({ visitEpoch: visit!.epoch });
    coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    expect(coordinator.shownVisit()).toBeNull();
  });

  it("a permitted focus while Chrome is frontmost emits idle with the new epoch; a repeat emits nothing", () => {
    const { coordinator, panel, focus, chrome, connect } = setup();
    const c = connect();
    chrome(); // idle -> idle: no emission
    const before = panel.length;
    c.observe(focus());
    expect(coordinator.tracker.current()).not.toBeNull();
    const epoch = coordinator.tracker.epoch;
    expect(panel.slice(before)).toEqual([{ type: "state", status: "idle", visitEpoch: epoch, detail: "docs.stripe.com", permitted: true }]);

    c.observe(focus({ title: "retitled" }));
    chrome();
    expect(panel.length).toBe(before + 1);
    expect(coordinator.tracker.epoch).toBe(epoch);
  });

  it("idle-to-idle changes emit nothing", () => {
    const { coordinator, panel, focus, chrome, connect } = setup();
    const c = connect();
    chrome();
    const before = panel.length;
    const epoch = coordinator.tracker.epoch;
    c.observe(focus({ url: "https://example.com/a", tabId: 1 }));
    c.observe(focus({ url: "https://example.com/b", tabId: 2 }));
    coordinator.handleNativeCommand({ type: "frontmost", bundleId: "com.apple.Terminal", at: 1 }, STDIO);
    expect(coordinator.tracker.epoch).toBeGreaterThan(epoch);
    expect(panel.length).toBe(before);
  });

  it("leaving a permitted page emits idle with the new epoch", () => {
    const { coordinator, panel, focus, chrome, connect } = setup();
    const c = connect();
    chrome();
    c.observe(focus());
    c.observe(focus({ tabId: 11, url: "https://example.com/" }));
    expect(coordinator.tracker.current()).toBeNull();
    expect(panel.at(-1)).toEqual({ type: "state", status: "idle", visitEpoch: coordinator.tracker.epoch, permitted: false });
  });

  it("another app in front and back on the same page sends no state frame and keeps the epoch", () => {
    const { coordinator, panel, focus, chrome, connect } = setup();
    const c = connect();
    chrome();
    c.observe(focus());
    const epoch = coordinator.tracker.epoch;
    const before = panel.length;
    coordinator.handleNativeCommand({ type: "frontmost", bundleId: "com.apple.Terminal", at: 1 }, STDIO);
    c.observe({ kind: "focus", seq: 99, at: 1, browserFocused: false, windowId: -1 });
    expect(coordinator.tracker.away).toBe(true);
    chrome();
    c.observe(focus());
    expect(coordinator.tracker.away).toBe(false);
    expect(coordinator.tracker.epoch).toBe(epoch);
    expect(panel.length).toBe(before);
  });

  it("page_text from the focused tab is accepted into the activity store and acked to the host", () => {
    const { coordinator, events, focus, pageText, chrome, connect, acks } = setup();
    const c = connect();
    chrome();
    c.observe(focus({ tabId: 20, url: ISSUE, documentId: "doc-issue" }));
    const obs = pageText();
    c.observe(obs);
    expect(coordinator.activity.revision).toBe(1);
    expect(acks(c)).toEqual([{ type: "ack", seq: obs.seq }]);
    expect(events.find((e) => e.name === "activity_accepted")?.fields).toEqual({ bytes: 10, truncated: false, duplicate: false });
    expect(coordinator.activity.entries()).toMatchObject([{ url: ISSUE, title: "An issue", text: "Issue body", source: "page" }]);
  });

  it("new visits carry the bumped contextRevision", () => {
    const { coordinator, focus, pageText, chrome, connect } = setup();
    const c = connect();
    chrome();
    c.observe(focus({ tabId: 20, url: ISSUE, documentId: "doc-issue" }));
    c.observe(pageText());
    c.observe(focus());
    expect(coordinator.tracker.current()?.contextRevision).toBe(1);
  });

  it("page_text from another tab, an unfocused browser, or with Chrome in back is dropped and not acked", () => {
    const { coordinator, events, focus, pageText, chrome, connect, acks } = setup();
    const c = connect();
    chrome();
    c.observe(focus({ tabId: 20, url: ISSUE, documentId: "doc-issue" }));
    c.observe(pageText({ tabId: 21 }));
    c.observe(focus({ tabId: 20, url: ISSUE, documentId: "doc-issue", browserFocused: false, windowId: -1 }));
    c.observe(pageText());
    c.observe(focus({ tabId: 20, url: ISSUE, documentId: "doc-issue" }));
    coordinator.handleNativeCommand({ type: "frontmost", bundleId: "com.apple.Terminal", at: 1 }, STDIO);
    c.observe(pageText());
    expect(acks(c)).toEqual([]);
    expect(coordinator.activity.revision).toBe(0);
    expect(events.filter((e) => e.name === "page_text_dropped").map((e) => e.fields.reason)).toEqual([
      "not-focused-tab",
      "browser-not-focused",
      "chrome-not-frontmost",
    ]);
  });

  it("page_text is dropped while the focused tab is incognito", () => {
    const { coordinator, events, focus, pageText, chrome, connect, acks } = setup();
    const c = connect();
    chrome();
    c.observe(focus({ tabId: 20, url: ISSUE, documentId: "doc-issue", incognito: true }));
    c.observe(pageText());
    expect(acks(c)).toEqual([]);
    expect(coordinator.activity.revision).toBe(0);
    expect(events.filter((e) => e.name === "page_text_dropped").map((e) => e.fields.reason)).toEqual(["incognito"]);
  });

  it("page_text from a document the focused tab has left is dropped; no focus documentId skips the check", () => {
    const { coordinator, events, focus, pageText, chrome, connect, acks } = setup();
    const c = connect();
    chrome();
    c.observe(focus({ tabId: 20, url: ISSUE, documentId: "doc-next" }));
    c.observe(pageText());
    expect(acks(c)).toEqual([]);
    expect(events.filter((e) => e.name === "page_text_dropped").map((e) => e.fields.reason)).toEqual([
      "not-focused-document",
    ]);
    c.observe(focus({ tabId: 20, url: ISSUE, documentId: undefined }));
    const obs = pageText();
    c.observe(obs);
    expect(acks(c)).toEqual([{ type: "ack", seq: obs.seq }]);
    expect(coordinator.activity.revision).toBe(1);
  });

  it("page_text whose URL is not the focused tab's page is dropped as url-mismatch", () => {
    const { coordinator, events, focus, pageText, chrome, connect, acks } = setup();
    const c = connect();
    chrome();
    c.observe(focus({ tabId: 20, url: "https://linear.app/acme/issue/ENG-43", documentId: "doc-issue" }));
    c.observe(pageText());
    c.observe(focus({ tabId: 20, url: `${ISSUE}?view=comments`, documentId: "doc-issue" }));
    c.observe(pageText());
    expect(acks(c)).toEqual([]);
    expect(coordinator.activity.revision).toBe(0);
    expect(events.filter((e) => e.name === "page_text_dropped").map((e) => e.fields.reason)).toEqual([
      "url-mismatch",
      "url-mismatch",
    ]);
  });

  it("the URL gate ignores the fragment and the host's case", () => {
    const { coordinator, focus, pageText, chrome, connect, acks } = setup();
    const c = connect();
    chrome();
    c.observe(focus({ tabId: 20, url: `${ISSUE.replace("linear.app", "Linear.App")}#comment-5`, documentId: "doc-issue" }));
    const obs = pageText();
    c.observe(obs);
    expect(acks(c)).toEqual([{ type: "ack", seq: obs.seq }]);
    expect(coordinator.activity.revision).toBe(1);
  });

  it("pause emits paused and suppresses forwarding and visit states; resume emits idle", () => {
    const { coordinator, panel, focus, pageText, chrome, connect, acks } = setup();
    const c = connect();
    chrome();
    c.observe(focus({ tabId: 20, url: ISSUE, documentId: "doc-issue" }));
    coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    expect(panel.at(-1)).toEqual({ type: "state", status: "paused" });
    const before = panel.length;
    c.observe(pageText());
    c.observe(focus());
    expect(panel.length).toBe(before);
    expect(acks(c)).toEqual([]);
    expect(coordinator.activity.revision).toBe(0);
    coordinator.handleNativeCommand({ type: "resume" }, STDIO);
    // The visit to docs.stripe.com (tracked while paused) is still active.
    expect(panel.at(-1)).toEqual({
      type: "state",
      status: "idle",
      visitEpoch: coordinator.tracker.epoch,
      detail: "docs.stripe.com",
      permitted: true,
    });
  });

  it("the most recent hello is the live sensor; an older connection's frames and close are ignored", () => {
    const { coordinator, panel, focus, chrome, connect, events } = setup();
    const old = connect(1);
    const live = connect(2);
    chrome();
    old.observe(focus());
    expect(coordinator.tracker.current()).toBeNull();
    expect(events.some((e) => e.name === "stale_sensor_frame")).toBe(true);
    old.disconnect();
    expect((panel.at(-1) as { status?: string } | undefined)?.status).toBe("idle");
    live.observe(focus());
    expect(coordinator.tracker.current()).not.toBeNull();
  });

  it("a new sensor ends the previous sensor's visit", () => {
    const { coordinator, panel, focus, chrome, connect } = setup();
    const first = connect(1);
    chrome();
    first.observe(focus());
    expect(coordinator.tracker.current()).not.toBeNull();
    connect(2);
    expect(coordinator.tracker.current()).toBeNull();
    expect(panel.at(-1)).toEqual({ type: "state", status: "idle", visitEpoch: coordinator.tracker.epoch, permitted: false });
  });

  it("losing the live sensor ends the visit and emits disconnected", () => {
    const { coordinator, panel, focus, chrome, connect } = setup();
    const c = connect();
    chrome();
    c.observe(focus());
    c.disconnect();
    expect(coordinator.tracker.current()).toBeNull();
    expect(panel.at(-1)).toEqual({ type: "state", status: "disconnected" });
    const again = connect(2);
    expect(panel.at(-1)).toEqual({ type: "state", status: "idle", visitEpoch: coordinator.tracker.epoch, permitted: false });
    expect(again.closed).toBe(false);
  });

  it("shutdown stops handling input and asks the owner to shut down once", () => {
    let requests = 0;
    const { coordinator, panel, focus, chrome, connect } = setup({ onShutdownRequested: () => void (requests += 1) });
    const c = connect();
    coordinator.handleNativeCommand({ type: "shutdown" }, STDIO);
    coordinator.handleNativeCommand({ type: "shutdown" }, STDIO);
    expect(coordinator.stopped).toBe(true);
    expect(requests).toBe(1);
    const before = panel.length;
    chrome();
    c.observe(focus());
    expect(panel.length).toBe(before);
    expect(coordinator.tracker.epoch).toBe(0);
    const late = connect(2);
    expect(late.closed).toBe(true);
  });
});

describe("coordinator capture policy and permissions", () => {
  it("answers a new sensor with a capture-disabled policy before any other frame", () => {
    const { attach } = setup();
    const c = attach();
    expect(c.sent).toEqual([{ type: "capture_policy", revision: 0, paused: false, captureEnabled: false }]);
  });

  it("the initial policy carries the pause state", () => {
    const { coordinator, attach } = setup();
    coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    const c = attach();
    expect(c.sent).toEqual([{ type: "capture_policy", revision: 0, paused: true, captureEnabled: false }]);
  });

  it("enables capture only for a snapshot that grants at least one origin, and only on change", () => {
    const { attach, grant, policies } = setup();
    const c = attach();
    grant(c, []);
    expect(policies(c)).toHaveLength(1);
    grant(c, ["https://docs.stripe.com/*"]);
    expect(policies(c)).toEqual([
      { type: "capture_policy", revision: 0, paused: false, captureEnabled: false },
      { type: "capture_policy", revision: 1, paused: false, captureEnabled: true },
    ]);
    grant(c, ["https://linear.app/*", "https://docs.stripe.com/*"]);
    grant(c, ["https://linear.app/*"]);
    expect(policies(c)).toHaveLength(2);
    grant(c, []);
    expect(policies(c).at(-1)).toEqual({ type: "capture_policy", revision: 2, paused: false, captureEnabled: false });
  });

  it("pause sends a disabling policy and resume re-enables it, each with the next revision", () => {
    const { coordinator, connect, policies } = setup();
    const c = connect();
    coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    coordinator.handleNativeCommand({ type: "resume" }, STDIO);
    expect(policies(c)).toEqual([
      { type: "capture_policy", revision: 0, paused: false, captureEnabled: false },
      { type: "capture_policy", revision: 1, paused: false, captureEnabled: true },
      { type: "capture_policy", revision: 2, paused: true, captureEnabled: false },
      { type: "capture_policy", revision: 3, paused: false, captureEnabled: true },
    ]);
  });

  it("pause and resume without a snapshot still send a policy (paused changes)", () => {
    const { coordinator, attach, policies } = setup();
    const c = attach();
    coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    coordinator.handleNativeCommand({ type: "resume" }, STDIO);
    expect(policies(c).map((p) => [p.revision, p.paused, p.captureEnabled])).toEqual([
      [0, false, false],
      [1, true, false],
      [2, false, false],
    ]);
  });

  it("before a snapshot (e.g. an old extension whose snapshot failed validation) focus forms no visit and page_text is dropped", () => {
    const { coordinator, events, focus, pageText, chrome, attach, acks, policies } = setup();
    const c = attach();
    chrome();
    c.observe(focus());
    expect(coordinator.tracker.current()).toBeNull();
    c.observe(focus({ tabId: 20, url: ISSUE }));
    c.observe(pageText());
    expect(acks(c)).toEqual([]);
    expect(policies(c)).toHaveLength(1);
    expect(coordinator.activity.revision).toBe(0);
    expect(events.filter((e) => e.name === "page_text_dropped").map((e) => e.fields.reason)).toEqual(["no_permissions_snapshot"]);
  });

  it("page_text is refused when the snapshot grants no origin, or not the page's own", () => {
    const { coordinator, events, focus, pageText, chrome, attach, grant, acks } = setup();
    const c = attach();
    chrome();
    grant(c, []);
    c.observe(focus({ tabId: 20, url: ISSUE, documentId: "doc-issue" }));
    c.observe(pageText());
    grant(c, ["https://docs.stripe.com/*"]);
    c.observe(pageText());
    expect(acks(c)).toEqual([]);
    expect(coordinator.activity.revision).toBe(0);
    expect(events.filter((e) => e.name === "page_text_dropped").map((e) => e.fields.reason)).toEqual([
      "capture_disabled",
      "origin_not_permitted",
    ]);
  });

  it("a focus on an origin the snapshot does not grant forms no visit until it is granted", () => {
    const { coordinator, focus, chrome, attach, grant } = setup();
    const c = attach();
    chrome();
    grant(c, ["https://docs.stripe.com/*"]);
    c.observe(focus({ url: "https://example.com/page" }));
    expect(coordinator.tracker.current()).toBeNull();
    grant(c, ["https://docs.stripe.com/*", "https://example.com/*"]);
    expect(coordinator.tracker.current()).toMatchObject({ origin: "https://example.com" });
  });

  it("losing the current origin's grant ends the visit and its dwell", () => {
    const { coordinator, events, focus, chrome, connect, grant, advance } = setup({ capabilities: fakeCapabilities().capabilities });
    const c = connect();
    chrome();
    c.observe(focus());
    expect(coordinator.tracker.current()).not.toBeNull();
    advance(DWELL_MS - 1);
    grant(c, ["https://linear.app/*"]);
    expect(coordinator.tracker.current()).toBeNull();
    advance(DWELL_MS);
    expect(events.filter((e) => e.name === "dwell_cancelled").map((e) => e.fields.reason)).toEqual(["permission_lost"]);
    expect(events.some((e) => e.name === "discovery_start")).toBe(false);
  });

  it("drops a focus stamped with an older permissions revision", () => {
    const { coordinator, events, focus, chrome, attach } = setup();
    const c = attach();
    chrome();
    c.observe({ kind: "permissions", revision: 10, at: 1, granted: ["https://docs.stripe.com/*"] });
    c.observe(focus({ permissionsRevision: 9 }));
    expect(coordinator.tracker.current()).toBeNull();
    expect(events.at(-1)).toMatchObject({ name: "focus_dropped", fields: { reason: "stale_permissions_revision" } });
    c.observe(focus({ permissionsRevision: 10 }));
    expect(coordinator.tracker.current()).not.toBeNull();
  });

  it("drops a focus stamped ahead of the current snapshot until that snapshot arrives", () => {
    const { coordinator, events, focus, chrome, attach } = setup();
    const c = attach();
    chrome();
    c.observe({ kind: "permissions", revision: 10, at: 1, granted: ["https://docs.stripe.com/*"] });
    // Snapshot 11 revoked Stripe but was lost on the way; the focus sent under it must not use grant 10.
    c.observe(focus({ permissionsRevision: 11 }));
    expect(coordinator.tracker.current()).toBeNull();
    expect(events.at(-1)).toMatchObject({ name: "focus_dropped", fields: { reason: "permissions_ahead" } });
    c.observe({ kind: "permissions", revision: 11, at: 1, granted: ["https://docs.stripe.com/*"] });
    expect(coordinator.tracker.current()).toBeNull();
    c.observe(focus({ permissionsRevision: 11 }));
    expect(coordinator.tracker.current()).toMatchObject({ origin: "https://docs.stripe.com" });
  });

  it("drops a snapshot older than the current one", () => {
    const { coordinator, focus, chrome, attach } = setup();
    const c = attach();
    chrome();
    c.observe({ kind: "permissions", revision: 10, at: 1, granted: ["https://docs.stripe.com/*"] });
    c.observe(focus());
    c.observe({ kind: "permissions", revision: 9, at: 1, granted: [] });
    expect(coordinator.tracker.current()).not.toBeNull();
  });

  it("a new connection starts with no grants and its own revision-0 disabled policy", () => {
    const { coordinator, focus, chrome, connect, attach, grant, policies } = setup();
    const first = connect(1);
    chrome();
    first.observe(focus());
    expect(policies(first).at(-1)?.captureEnabled).toBe(true);
    const second = attach(2);
    expect(second.sent).toEqual([{ type: "capture_policy", revision: 0, paused: false, captureEnabled: false }]);
    second.observe(focus());
    expect(coordinator.tracker.current()).toBeNull();
    expect(coordinator.permissions.received).toBe(false);
    // The old connection's late snapshot changes nothing.
    grant(first);
    expect(coordinator.permissions.received).toBe(false);
    grant(second);
    expect(coordinator.tracker.current()).not.toBeNull();
    expect(policies(second).at(-1)).toEqual({ type: "capture_policy", revision: 1, paused: false, captureEnabled: true });
  });

  it("a disconnect forgets the grants", () => {
    const { coordinator, connect } = setup();
    const c = connect();
    expect(coordinator.permissions.isPermitted("https://linear.app")).toBe(true);
    c.disconnect();
    expect(coordinator.permissions.received).toBe(false);
    expect(coordinator.permissions.isPermitted("https://linear.app")).toBe(false);
  });
});

describe("coordinator dwell and discovery", () => {
  /** Connected, Chrome frontmost, focused on Stripe: a permitted visit whose dwell is running. */
  function visiting(extra: Partial<CoordinatorOptions> = {}) {
    const caps = fakeCapabilities();
    const s = setup({ capabilities: caps.capabilities, ...extra });
    const c = s.connect();
    s.chrome();
    c.observe(s.focus());
    return { ...s, ...caps, c };
  }

  it("a visit that stays put for DWELL_MS runs one pass: one session, one window, catalog and discovery on it, then ingest", async () => {
    const s = visiting();
    s.advance(DWELL_MS - 1);
    expect(s.passes).toHaveLength(0);
    s.advance(1);
    expect(s.sessions).toEqual([{ origin: "https://docs.stripe.com", windows: 1, cancels: 0 }]);
    expect(s.catalogCalls.map((c) => c.origin)).toEqual(["https://docs.stripe.com"]);
    expect(s.passes.map((p) => p.origin)).toEqual(["https://docs.stripe.com"]);
    s.passes[0]!.discover.resolve(discoveryFor("https://docs.stripe.com"));
    await flush();
    expect(s.ingests).toEqual([{ origin: "https://docs.stripe.com", chromePermitted: true }]);
    expect(s.events.some((e) => e.name === "discovery_ingested")).toBe(true);
    s.advance(DWELL_MS * 5);
    expect(s.passes).toHaveLength(1);
  });

  it.each<[string, (s: ReturnType<typeof visiting>) => void, string]>([
    ["pause", (s) => s.coordinator.handleNativeCommand({ type: "pause" }, STDIO), "paused"],
    ["navigation", (s) => s.c.observe(s.focus({ url: "https://docs.stripe.com/billing" })), "visit_changed"],
    ["the visit ending (an unpermitted page)", (s) => s.c.observe(s.focus({ tabId: 11, url: "https://example.com/" })), "visit_ended"],
    ["another app in front", (s) => s.coordinator.handleNativeCommand({ type: "frontmost", bundleId: "com.apple.Terminal", at: 1 }, STDIO), "visit_suspended"],
    ["permission loss", (s) => s.grant(s.c, ["https://linear.app/*"]), "permission_lost"],
    ["disconnect", (s) => s.c.disconnect(), "disconnected"],
    ["shutdown", (s) => s.coordinator.stop(), "stopped"],
  ])("%s cancels the dwell", (_name, act, reason) => {
    const s = visiting();
    s.advance(DWELL_MS - 1);
    act(s);
    s.advance(1);
    expect(s.events.filter((e) => e.name === "dwell_cancelled").map((e) => e.fields.reason)[0]).toBe(reason);
    // Navigation re-arms for the new page; nothing else settles.
    if (reason !== "visit_changed") {
      s.advance(DWELL_MS * 2);
      expect(s.passes).toHaveLength(0);
    } else {
      expect(s.passes).toHaveLength(0);
      s.advance(DWELL_MS);
      expect(s.passes).toHaveLength(1);
    }
  });

  it("another app in front before the settle: no pass while away, a full dwell on the return", () => {
    const s = visiting();
    s.advance(DWELL_MS - 1);
    s.coordinator.handleNativeCommand({ type: "frontmost", bundleId: "com.apple.Terminal", at: 1 }, STDIO);
    s.advance(DWELL_MS * 3);
    expect(s.passes).toHaveLength(0);
    s.chrome();
    s.advance(DWELL_MS - 1);
    expect(s.passes).toHaveLength(0);
    s.advance(1);
    expect(s.passes).toHaveLength(1);
    expect(s.events.filter((e) => e.name === "dwell_settled")).toHaveLength(1);
  });

  it("another app in front after the settle: the pass carries on and ingests; the return arms no second dwell", async () => {
    const s = visiting();
    s.advance(DWELL_MS);
    expect(s.passes).toHaveLength(1);
    s.coordinator.handleNativeCommand({ type: "frontmost", bundleId: "com.apple.Terminal", at: 1 }, STDIO);
    s.passes[0]!.discover.resolve(discoveryFor("https://docs.stripe.com"));
    await flush();
    expect(s.ingests).toEqual([{ origin: "https://docs.stripe.com", chromePermitted: true }]);
    expect(s.sessions[0]!.cancels).toBe(0);
    s.chrome();
    s.advance(DWELL_MS * 3);
    expect(s.passes).toHaveLength(1);
    expect(s.events.some((e) => e.name === "dwell_cancelled" || e.name === "discovery_discarded")).toBe(false);
  });

  it("resume while another app is in front waits for the return to start the dwell", () => {
    const s = visiting();
    s.coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    s.coordinator.handleNativeCommand({ type: "frontmost", bundleId: "com.apple.Terminal", at: 1 }, STDIO);
    s.coordinator.handleNativeCommand({ type: "resume" }, STDIO);
    s.advance(DWELL_MS * 2);
    expect(s.passes).toHaveLength(0);
    s.chrome();
    s.advance(DWELL_MS);
    expect(s.passes).toHaveLength(1);
  });

  it("resume starts a fresh dwell for the visit tracked while paused", () => {
    const s = visiting();
    s.coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    s.advance(DWELL_MS * 2);
    expect(s.passes).toHaveLength(0);
    s.coordinator.handleNativeCommand({ type: "resume" }, STDIO);
    s.advance(DWELL_MS);
    expect(s.passes).toHaveLength(1);
  });

  it.each<[string, (s: ReturnType<typeof visiting>) => void, string]>([
    ["the visit changes", (s) => s.c.observe(s.focus({ url: "https://docs.stripe.com/billing" })), "visit_changed"],
    ["the origin loses its grant", (s) => s.grant(s.c, ["https://linear.app/*"]), "permission_lost"],
    ["Scout is paused", (s) => s.coordinator.handleNativeCommand({ type: "pause" }, STDIO), "paused"],
    ["the coordinator stops", (s) => s.coordinator.stop(), "stopped"],
    ["the connection closes", (s) => s.c.disconnect(), "disconnected"],
    [
      "a new connection attaches, re-grants, and refocuses the same URL",
      (s) => {
        const next = s.connect(2);
        next.observe(s.focus());
        expect(s.coordinator.tracker.current()).toMatchObject({ origin: "https://docs.stripe.com" });
      },
      "disconnected",
    ],
  ])("a pass whose result arrives after %s is discarded", async (_name, act, reason) => {
    const s = visiting();
    s.advance(DWELL_MS);
    act(s);
    s.passes[0]!.discover.resolve(discoveryFor("https://docs.stripe.com"));
    await flush();
    expect(s.ingests).toEqual([]);
    expect(s.events.find((e) => e.name === "discovery_discarded")?.fields).toMatchObject({ reason });
  });

  it("the running pass keeps its session when another origin loses its grant", () => {
    const s = visiting();
    s.advance(DWELL_MS);
    s.grant(s.c, ["https://docs.stripe.com/*"]);
    expect(s.sessions[0]!.cancels).toBe(0);
  });

  it("a visit change cancels the running pass through its session; the new visit's settle starts at once beside the unwinding pass", async () => {
    const s = visiting();
    s.advance(DWELL_MS);
    s.c.observe(s.focus({ url: "https://docs.stripe.com/billing" }));
    expect(s.sessions[0]!.cancels).toBe(1);
    // The old pass has not unwound (its discovery is still pending), yet the new settle runs.
    s.advance(DWELL_MS);
    expect(s.passes).toHaveLength(2);
    expect(s.sessions.map((x) => x.cancels)).toEqual([1, 0]);
    s.passes[0]!.discover.resolve(discoveryFor("https://docs.stripe.com"));
    await flush();
    expect(s.ingests).toEqual([]);
    expect(s.events.find((e) => e.name === "discovery_discarded")?.fields).toMatchObject({ reason: "visit_changed" });
    // The old pass unwinding leaves the new one alone.
    s.passes[1]!.discover.resolve(discoveryFor("https://docs.stripe.com"));
    await flush();
    expect(s.ingests).toEqual([{ origin: "https://docs.stripe.com", chromePermitted: true }]);
  });

  it.each<[string, (s: ReturnType<typeof setup>, c: ReturnType<ReturnType<typeof setup>["connect"]>) => void, string]>([
    ["pause", (s) => s.coordinator.handleNativeCommand({ type: "pause" }, STDIO), "paused"],
    ["permission loss", (s, c) => s.grant(c, ["https://linear.app/*"]), "permission_lost"],
    ["disconnect", (_s, c) => c.disconnect(), "disconnected"],
    ["a new sensor", (s) => void s.connect(2), "disconnected"],
    ["stop", (s) => s.coordinator.stop(), "stopped"],
  ])("%s cancels the running pass's session: no further fetches, then discovery_discarded", async (_name, act, reason) => {
    const fetched: string[] = [];
    const settled = { fetches: 0 };
    let s!: ReturnType<typeof setup>;
    const capabilities: CoordinatorCapabilities = {
      store: { ingest: async () => expect.unreachable("a cancelled pass must not ingest") },
      createFetchSession: (origin) =>
        createOriginFetchSession({
          origin,
          clock: { now: () => s.clock.t },
          // The crawl-delay wait runs on the test's fake timers.
          sleep: (ms) => new Promise<void>((resolve) => void s.timers.setTimeout(resolve, ms)),
          guardedFetch: async (url): Promise<GuardedFetchResult> => {
            fetched.push(new URL(url).pathname);
            return { kind: "absent", status: 404 };
          },
        }),
      resolveCatalog: async () => ({ result: { ok: false }, stats: { requests: 0, refused: 0, bytesReceived: 0, ms: 0 } }) as unknown as CatalogResolution,
      discover: async (origin, session) => {
        session.fetch.setCrawlDelay(1_000);
        for (const path of ["/robots.txt", "/llms.txt", "/AGENTS.md", "/.well-known/agent-skills/index.json"]) {
          await session.fetch(`${origin}${path}`);
          settled.fetches += 1;
        }
        return discoveryFor(origin);
      },
    };
    s = setup({ capabilities });
    const c = s.connect();
    s.chrome();
    c.observe(s.focus());
    s.advance(DWELL_MS);
    await flushMacro();
    expect(fetched).toEqual(["/robots.txt"]);
    s.advance(1_000);
    await flushMacro();
    expect(fetched).toEqual(["/robots.txt", "/llms.txt"]);

    act(s, c);
    s.advance(10_000);
    await flushMacro();
    expect(fetched).toEqual(["/robots.txt", "/llms.txt"]);
    expect(settled.fetches).toBe(4);
    expect(s.events.filter((e) => e.name === "discovery_discarded").map((e) => e.fields.reason)).toEqual([reason]);
    expect(s.events.some((e) => e.name === "discovery_ingested")).toBe(false);
  });

  it("a pass paused and resumed before it finishes never ingests; the re-armed dwell runs a fresh pass", async () => {
    const s = visiting();
    s.advance(DWELL_MS);
    expect(s.passes).toHaveLength(1);
    s.coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    s.coordinator.handleNativeCommand({ type: "resume" }, STDIO);
    s.passes[0]!.discover.resolve(discoveryFor("https://docs.stripe.com"));
    await flush();
    expect(s.ingests).toEqual([]);
    expect(s.events.find((e) => e.name === "discovery_discarded")?.fields).toMatchObject({ reason: "paused" });
    s.advance(DWELL_MS);
    expect(s.passes).toHaveLength(2);
    s.passes[1]!.discover.resolve(discoveryFor("https://docs.stripe.com"));
    await flush();
    expect(s.ingests).toEqual([{ origin: "https://docs.stripe.com", chromePermitted: true }]);
  });

  it("a fresh settle while the paused pass is still unwinding starts at once; only the fresh pass ingests", async () => {
    const s = visiting();
    s.advance(DWELL_MS);
    s.coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    s.coordinator.handleNativeCommand({ type: "resume" }, STDIO);
    s.advance(DWELL_MS);
    expect(s.passes).toHaveLength(2);
    s.passes[0]!.discover.resolve(discoveryFor("https://docs.stripe.com"));
    s.passes[1]!.discover.resolve(discoveryFor("https://docs.stripe.com"));
    await flush();
    expect(s.ingests).toHaveLength(1);
    expect(s.events.filter((e) => e.name === "discovery_discarded").map((e) => e.fields.reason)).toEqual(["paused"]);
  });

  it("honors a configured dwellMs", () => {
    const s = visiting({ dwellMs: 50 });
    s.advance(49);
    expect(s.passes).toHaveLength(0);
    s.advance(1);
    expect(s.passes).toHaveLength(1);
  });

  it("each navigation cancels the running pass and the next settle starts at once; only the current visit's pass ingests", async () => {
    const s = visiting();
    s.advance(DWELL_MS);
    s.c.observe(s.focus({ url: "https://www.peakdesign.com/a" }));
    s.advance(DWELL_MS);
    s.c.observe(s.focus({ url: "https://linear.app/o/r" }));
    s.advance(DWELL_MS);
    expect(s.passes.map((p) => p.origin)).toEqual(["https://docs.stripe.com", "https://www.peakdesign.com", "https://linear.app"]);
    expect(s.sessions.map((x) => [x.origin, x.cancels])).toEqual([
      ["https://docs.stripe.com", 1],
      ["https://www.peakdesign.com", 1],
      ["https://linear.app", 0],
    ]);
    for (const p of s.passes) p.discover.resolve(discoveryFor(p.origin));
    await flush();
    expect(s.ingests.map((i) => i.origin)).toEqual(["https://linear.app"]);
    expect(s.events.filter((e) => e.name === "discovery_discarded").map((e) => [e.fields.origin, e.fields.reason])).toEqual([
      ["https://docs.stripe.com", "visit_changed"],
      ["https://www.peakdesign.com", "visit_changed"],
    ]);
  });

  it("a pass whose visit ends never ingests, and no pass starts after it", async () => {
    const s = visiting();
    s.advance(DWELL_MS);
    s.c.observe(s.focus({ url: "https://www.peakdesign.com/a" }));
    s.advance(DWELL_MS);
    s.c.observe(s.focus({ tabId: 11, url: "https://example.com/" }));
    for (const p of s.passes) p.discover.resolve(discoveryFor(p.origin));
    await flush();
    s.advance(DWELL_MS * 3);
    expect(s.passes).toHaveLength(2);
    expect(s.ingests).toEqual([]);
    expect(s.events.filter((e) => e.name === "discovery_discarded").map((e) => e.fields.reason)).toEqual(["visit_changed", "visit_changed"]);
  });

  it("a failing discovery or catalog is logged as a code and the next settle still runs", async () => {
    const s = visiting();
    s.advance(DWELL_MS);
    s.passes[0]!.discover.reject(Object.assign(new Error("https://docs.stripe.com/secret"), { code: "ECONNRESET" }));
    await flush();
    const failed = s.events.find((e) => e.name === "discovery_failed");
    expect(failed?.fields).toMatchObject({ code: "ECONNRESET" });
    expect(JSON.stringify(s.events)).not.toContain("secret");
    s.c.observe(s.focus({ url: "https://docs.stripe.com/billing" }));
    s.advance(DWELL_MS);
    expect(s.passes).toHaveLength(2);
  });

  it("a catalog failure does not block ingesting the discovery", async () => {
    const caps = fakeCapabilities();
    caps.capabilities.resolveCatalog = async () => {
      throw new TypeError("bad");
    };
    const s = setup({ capabilities: caps.capabilities });
    const c = s.connect();
    s.chrome();
    c.observe(s.focus());
    s.advance(DWELL_MS);
    caps.passes[0]!.discover.resolve(discoveryFor("https://docs.stripe.com"));
    await flush();
    expect(caps.ingests).toHaveLength(1);
    expect(s.events.find((e) => e.name === "discovery_catalog_failed")?.fields).toMatchObject({ code: "TypeError" });
  });

  it("without capabilities a settle is only logged", () => {
    const s = setup();
    const c = s.connect();
    s.chrome();
    c.observe(s.focus());
    s.advance(DWELL_MS);
    expect(s.events.find((e) => e.name === "discovery_skipped")?.fields).toMatchObject({ reason: "not_wired" });
  });
});

describe("coordinator panel wiring", () => {
  const RES = `res_${"a".repeat(64)}`;
  const HASH = "b".repeat(64);

  function withPanel(capabilities?: CoordinatorCapabilities) {
    const handled: unknown[] = [];
    let changes = 0;
    const s = setup({
      panel: { handle: async (cmd) => void handled.push(cmd), capabilitiesChanged: () => void (changes += 1) },
      ...(capabilities ? { capabilities } : {}),
    });
    return { ...s, handled, changes: () => changes };
  }

  it("routes window commands to the panel channel and leaves the old commands alone", () => {
    const s = withPanel();
    const approve = { type: "approve", commandId: "a1", resourceId: RES, version: HASH, expectedRevision: 1 } as const;
    s.coordinator.handleNativeCommand(approve, STDIO);
    s.coordinator.handleNativeCommand({ type: "preview", commandId: "p1", resourceId: RES, version: HASH }, STDIO);
    s.coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    expect(s.handled).toEqual([approve, { type: "preview", commandId: "p1", resourceId: RES, version: HASH }]);
  });

  it("without a panel channel a window command gets an unavailable ack", () => {
    const s = setup();
    s.coordinator.handleNativeCommand({ type: "refresh_capabilities", commandId: "r1" }, STDIO);
    expect(s.panel.at(-1)).toEqual({ type: "ack", commandId: "r1", ok: false, code: "unavailable" });
  });

  it("tells the channel when grants are applied or cleared and when the visit changes", () => {
    const s = withPanel();
    const c = s.connect();
    const afterConnect = s.changes();
    expect(afterConnect).toBeGreaterThanOrEqual(2); // cleared on attach, then the snapshot
    s.chrome();
    c.observe(s.focus());
    expect(s.changes()).toBeGreaterThan(afterConnect);
    const beforeLoss = s.changes();
    s.grant(c, ["https://linear.app/*"]);
    expect(s.changes()).toBeGreaterThan(beforeLoss);
    const beforeDisconnect = s.changes();
    c.disconnect();
    expect(s.changes()).toBeGreaterThan(beforeDisconnect);
  });

  it("tells the channel after an ingest commits and again when its export sync settles", async () => {
    const caps = fakeCapabilities();
    const cleanup = deferred<{ ok: boolean }>();
    caps.capabilities.store.ingest = async (discovery) => ({ origin: discovery.origin, results: [], skipped: 0, cleanup: cleanup.promise });
    const s = withPanel(caps.capabilities);
    const c = s.connect();
    s.chrome();
    c.observe(s.focus());
    s.advance(DWELL_MS);
    const before = s.changes();
    caps.passes[0]!.discover.resolve(discoveryFor("https://docs.stripe.com"));
    await flush();
    expect(s.changes()).toBe(before + 1);
    cleanup.resolve({ ok: true });
    await flush();
    expect(s.changes()).toBe(before + 2);
  });
});

describe("coordinator: page_text into the activity store", () => {
  /** An activity store that records when it was called, relative to the host's acks. */
  function recordingStore(order: string[]) {
    const real = createActivityStore({ clock: { now: () => 1_000 } });
    const store: ActivityStore = {
      accept: (obs, conn) => {
        order.push(`accept:${obs.seq}`);
        return real.accept(obs, conn);
      },
      entries: () => real.entries(),
      view: () => real.view(),
      get revision() {
        return real.revision;
      },
      clear: () => real.clear(),
      removeOrigin: (origin) => real.removeOrigin(origin),
      prune: () => real.prune(),
    };
    return store;
  }

  it("acks only after the store accepted the text", () => {
    const order: string[] = [];
    const { focus, pageText, chrome, connect } = setup({ activity: recordingStore(order) });
    const c = connect();
    const send = c.client.send;
    c.client.send = (f) => {
      if (f.type === "ack") order.push(`ack:${f.seq}`);
      send(f);
    };
    chrome();
    c.observe(focus({ tabId: 20, url: ISSUE, documentId: "doc-issue" }));
    const obs = pageText();
    c.observe(obs);
    expect(order).toEqual([`accept:${obs.seq}`, `ack:${obs.seq}`]);
  });

  it("drops text with a missing or stale policy revision as policy_revision, unacked", () => {
    const { coordinator, events, focus, pageText, chrome, connect, acks, grant } = setup();
    const c = connect();
    chrome();
    c.observe(focus({ tabId: 20, url: ISSUE, documentId: "doc-issue" }));
    const missing = pageText();
    delete (missing as { policyRevision?: number }).policyRevision;
    c.observe(missing);
    // Capture off then on again: the policy moves on, and text stamped with the old revision is refused.
    const stale = pageText();
    grant(c, []);
    grant(c, ["https://linear.app/*"]);
    c.observe(stale);
    expect(acks(c)).toEqual([]);
    expect(coordinator.activity.revision).toBe(0);
    expect(events.filter((e) => e.name === "page_text_dropped").map((e) => e.fields.reason)).toEqual(["policy_revision", "policy_revision"]);
    const fresh = pageText();
    c.observe(fresh);
    expect(acks(c)).toEqual([{ type: "ack", seq: fresh.seq }]);
  });

  it("acks a re-sent seq or the same text again without a second change, and refreshes on new text", () => {
    const { coordinator, events, focus, pageText, chrome, connect, acks } = setup();
    const c = connect();
    chrome();
    c.observe(focus({ tabId: 20, url: ISSUE, documentId: "doc-issue" }));
    const obs = pageText();
    c.observe(obs);
    c.observe(obs);
    c.observe(pageText());
    expect(coordinator.activity.revision).toBe(1);
    c.observe(pageText({ text: "Edited body" }));
    expect(coordinator.activity.revision).toBe(2);
    expect(acks(c)).toHaveLength(4);
    expect(events.filter((e) => e.name === "activity_accepted").map((e) => e.fields.duplicate)).toEqual([false, true, true, false]);
    expect(coordinator.activity.entries()).toHaveLength(1);
  });

  it("logs no text, title or page URL", () => {
    const { events, focus, pageText, chrome, connect } = setup();
    const c = connect();
    chrome();
    c.observe(focus({ tabId: 20, url: ISSUE, documentId: "doc-issue" }));
    c.observe(pageText());
    const logged = JSON.stringify(events);
    expect(logged).not.toContain("Issue body");
    expect(logged).not.toContain("An issue");
    expect(logged).not.toContain("ENG-42");
  });

  /** A connected sensor with two pages in the store: the Linear issue, then a Stripe page. */
  function withIssue(extra: Partial<CoordinatorOptions> = {}) {
    const s = setup(extra);
    const c = s.connect();
    s.chrome();
    c.observe(s.focus({ tabId: 20, url: ISSUE, documentId: "doc-issue" }));
    c.observe(s.pageText());
    c.observe(s.focus());
    c.observe(s.pageText({ tabId: 10, documentId: "doc-a", url: STRIPE }));
    expect(s.coordinator.activity.entries().map((e) => e.origin)).toEqual(["https://docs.stripe.com", "https://linear.app"]);
    return { ...s, c };
  }
  const origins = (coordinator: { activity: ActivityStore }) => coordinator.activity.entries().map((e) => e.origin);
  const cleared = (events: Array<{ name: string; fields: Record<string, unknown> }>) =>
    events.filter((e) => e.name === "activity_cleared").map((e) => e.fields.reason);

  it("removes a site's pages when its grant is lost, and keeps the others'", () => {
    const { coordinator, events, grant, c } = withIssue();
    grant(c, ["https://docs.stripe.com/*", "https://www.peakdesign.com/*"]);
    expect(origins(coordinator)).toEqual(["https://docs.stripe.com"]);
    expect(events.filter((e) => e.name === "activity_cleared").map((e) => e.fields)).toEqual([{ reason: "grant_lost", origins: 1 }]);
  });

  it("clears every page when the snapshot grants no site", () => {
    const { coordinator, events, grant, c } = withIssue();
    grant(c, []);
    expect(coordinator.activity.entries()).toEqual([]);
    expect(cleared(events)).toEqual(["no_sites"]);
  });

  it("keeps captured text on a snapshot that still grants its sites, on pause, and on disconnect", () => {
    const { coordinator, events, grant, c, attach } = withIssue();
    grant(c, ["https://linear.app/*", "https://docs.stripe.com/*"]);
    coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    coordinator.handleNativeCommand({ type: "resume" }, STDIO);
    c.disconnect();
    expect(coordinator.activity.entries()).toHaveLength(2);
    grant(attach(2), DEFAULT_GRANTS);
    expect(coordinator.activity.entries()).toHaveLength(2);
    expect(cleared(events)).toEqual([]);
  });

  it("removes a site's pages when the reconnect snapshot arrives without its grant", () => {
    const { coordinator, events, grant, c, attach } = withIssue();
    c.disconnect();
    expect(coordinator.activity.entries()).toHaveLength(2);
    grant(attach(2), ["https://linear.app/*"]);
    expect(origins(coordinator)).toEqual(["https://linear.app"]);
    expect(cleared(events)).toEqual(["grant_lost"]);
  });

  it("reports nothing when no site is granted and the store is already empty", () => {
    const { events, grant, connect } = setup();
    grant(connect(), []);
    expect(cleared(events)).toEqual([]);
  });

  it("calls onPause after a pause command", () => {
    let paused = 0;
    const { coordinator } = setup({ onPause: () => void paused++ });
    coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    expect(paused).toBe(1);
  });
});

describe("coordinator results", () => {
  const SITE = "https://docs.stripe.com";

  /** A coordinator with a real result registry, wired as main.ts wires it. */
  function withResults() {
    let coordinator: Coordinator | null = null;
    const results = createResultRegistry({
      coreInstanceId: "core-test",
      activeVisit: () => {
        if (coordinator === null || coordinator.stopped) return null;
        const view = coordinator.agentView();
        return view.paused || view.currentSite === null ? null : { visitEpoch: view.currentSite.visitEpoch, origin: view.currentSite.origin };
      },
      isPermitted: (origin) => coordinator?.permissions.isPermitted(origin) ?? false,
    });
    const s = setup({ results });
    coordinator = s.coordinator;
    results.subscribe((e) => {
      if (e.kind === "cleared") s.coordinator.resendState();
    });
    const c = s.connect();
    s.chrome();
    c.observe(s.focus());
    const epoch = s.coordinator.tracker.epoch;
    /** Begin job-1 for the current visit (if any), then publish its result for `visitEpoch`. */
    const publish = (visitEpoch = epoch) => {
      results.beginJob("job-1");
      return results.publish({
        coreInstanceId: "core-test",
        visitEpoch,
        origin: SITE,
        jobId: "job-1",
        status: "ok",
        items: [{ candidateId: "c1", title: "Checkout", reason: "r", href: `${SITE}/payments/checkout`, hostname: "docs.stripe.com" }],
      });
    };
    return { ...s, c, results, epoch, publish };
  }

  it("a published result is held until its visit changes, then cleared and the new state sent", () => {
    const s = withResults();
    expect(s.publish()).toEqual({ ok: true });
    s.c.observe(s.focus({ url: "https://www.peakdesign.com/" }));
    expect(s.results.current()).toBeNull();
    expect(s.panel.at(-1)).toMatchObject({ type: "state", status: "idle", visitEpoch: s.epoch + 1 });
    // The late job for the old visit is refused.
    expect(s.publish(s.epoch)).toEqual({ ok: false, code: "stale_visit" });
  });

  it("pause clears the result and refuses publishing until resumed", () => {
    const s = withResults();
    s.publish();
    s.coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    expect(s.results.current()).toBeNull();
    expect(s.panel.at(-1)).toEqual({ type: "state", status: "paused" });
    expect(s.publish()).toEqual({ ok: false, code: "stale_visit" });
    s.coordinator.handleNativeCommand({ type: "resume" }, STDIO);
    expect(s.publish()).toEqual({ ok: true });
  });

  it("losing the origin's grant clears the result", () => {
    const s = withResults();
    s.publish();
    s.grant(s.c, ["https://linear.app/*"]);
    expect(s.results.current()).toBeNull();
    expect(s.panel.at(-1)).toMatchObject({ type: "state", status: "idle", permitted: false });
  });

  it("a disconnect clears the result and ends with the disconnected state", () => {
    const s = withResults();
    s.publish();
    s.c.disconnect();
    expect(s.results.current()).toBeNull();
    expect(s.panel.at(-1)).toEqual({ type: "state", status: "disconnected" });
  });

  it("a disconnect sends exactly the disconnected state: no idle for the old visit first", () => {
    const s = withResults();
    s.publish();
    const before = s.panel.length;
    s.c.disconnect();
    expect(s.panel.slice(before)).toEqual([{ type: "state", status: "disconnected" }]);
  });

  it("the coordinator's clears are silent: each sends only its own state frame", () => {
    const s = withResults();
    s.publish();
    let before = s.panel.length;
    s.coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    expect(s.panel.slice(before)).toEqual([{ type: "state", status: "paused" }]);
    s.coordinator.handleNativeCommand({ type: "resume" }, STDIO);
    s.publish(s.coordinator.tracker.epoch);
    before = s.panel.length;
    s.c.observe(s.focus({ url: "https://www.peakdesign.com/" }));
    expect(s.panel.slice(before)).toEqual([
      expect.objectContaining({ type: "state", status: "idle", visitEpoch: s.coordinator.tracker.epoch }),
    ]);
  });

  it("a replacing sensor clears the result", () => {
    const s = withResults();
    s.publish();
    s.attach(2);
    expect(s.results.current()).toBeNull();
  });

  it("stop clears the result and sends nothing more", () => {
    const s = withResults();
    s.publish();
    const sent = s.panel.length;
    s.coordinator.stop();
    expect(s.results.current()).toBeNull();
    expect(s.panel).toHaveLength(sent);
  });

  it("resendState sends the current state again even when unchanged", () => {
    const s = withResults();
    const last = s.panel.at(-1);
    const count = s.panel.length;
    s.coordinator.resendState();
    expect(s.panel).toHaveLength(count + 1);
    expect(s.panel.at(-1)).toEqual(last);
  });
});

describe("coordinator: recommendation job hooks", () => {
  type Call = [string, ...unknown[]];
  function recordingJobs(destinations: readonly string[] = [], panel: () => PanelState | undefined = () => undefined) {
    const calls: Call[] = [];
    const jobs: NonNullable<CoordinatorOptions["jobs"]> = {
      isEnabled: (origin) => destinations.includes(new URL(origin).host),
      onSettled: (visit, catalog, settledAt) => void calls.push(["onSettled", visit.epoch, catalog.result.ok, settledAt]),
      onVisitChanged: () => void calls.push(["onVisitChanged"]),
      // With the last panel frame sent when it was called.
      onVisitShown: (visit) => void calls.push(["onVisitShown", visit.epoch, panel()]),
      onPause: () => void calls.push(["onPause"]),
      onSensorLost: () => void calls.push(["onSensorLost"]),
      onPermissionsChanged: () => void calls.push(["onPermissionsChanged"]),
      onActivityAccepted: (revision) => void calls.push(["onActivityAccepted", revision]),
      stop: () => void calls.push(["stop"]),
    };
    return { jobs, calls };
  }

  type CatalogSource = "fresh" | "refetched" | "not_modified" | "stale" | "miss";
  const catalogOf = (source: CatalogSource): CatalogResolution =>
    ({
      result: { ok: true, source, stale: false, catalog: { origin: "https://docs.stripe.com", version: "v1", fetchedAt: 0, candidates: [], truncated: false, errors: [] } },
      stats: { requests: 0, refused: 0, bytesReceived: 0, ms: 0 },
    }) as CatalogResolution;

  function visitingWithJobs(source: CatalogSource, destinations: readonly string[] = []) {
    const caps = fakeCapabilities();
    caps.capabilities.resolveCatalog = async () => catalogOf(source);
    let s!: ReturnType<typeof setup>;
    const rec = recordingJobs(destinations, () => s.panel.at(-1));
    s = setup({ capabilities: caps.capabilities, jobs: rec.jobs });
    const c = s.connect();
    s.chrome();
    c.observe(s.focus());
    return { ...s, ...caps, ...rec, c };
  }

  it("a fresh cached catalog reaches the scheduler before discovery finishes, with the settle time", async () => {
    const s = visitingWithJobs("fresh");
    s.clock.t = 5_000;
    s.advance(DWELL_MS);
    await flush();
    const settledAt = s.clock.t;
    expect(s.calls.filter((c) => c[0] === "onSettled")).toEqual([["onSettled", s.coordinator.tracker.epoch, true, settledAt]]);
    s.passes[0]!.discover.resolve(discoveryFor("https://docs.stripe.com"));
    await flush();
    expect(s.calls.filter((c) => c[0] === "onSettled")).toHaveLength(1);
  });

  it.each<CatalogSource>(["refetched", "not_modified", "stale", "miss"])(
    "a %s catalog reaches the scheduler as soon as it resolves, while resource discovery is still running",
    async (source) => {
      const s = visitingWithJobs(source);
      s.advance(DWELL_MS);
      await flush();
      // The pass's resource probes have not finished.
      expect(s.ingests).toEqual([]);
      expect(s.calls.filter((c) => c[0] === "onSettled")).toEqual([["onSettled", s.coordinator.tracker.epoch, true, s.clock.t]]);
      s.passes[0]!.discover.resolve(discoveryFor("https://docs.stripe.com"));
      await flush();
      expect(s.calls.filter((c) => c[0] === "onSettled")).toHaveLength(1);
    },
  );

  it("a failed catalog is handed on too (the scheduler skips it); a pass cancelled before its catalog resolves never hands one on", async () => {
    const s = visitingWithJobs("miss");
    s.capabilities.resolveCatalog = async () => ({ result: { ok: false }, stats: { requests: 0, refused: 0, bytesReceived: 0, ms: 0 } }) as unknown as CatalogResolution;
    s.advance(DWELL_MS);
    await flush();
    expect(s.calls.filter((c) => c[0] === "onSettled")).toEqual([["onSettled", s.coordinator.tracker.epoch, false, s.clock.t]]);

    const t = visitingWithJobs("miss");
    const catalog = deferred<CatalogResolution>();
    t.capabilities.resolveCatalog = () => catalog.promise;
    t.advance(DWELL_MS);
    t.coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    catalog.resolve(catalogOf("miss"));
    t.passes[0]!.discover.resolve(discoveryFor("https://docs.stripe.com"));
    await flush();
    expect(t.calls.some((c) => c[0] === "onSettled")).toBe(false);
  });

  it("forwards visit changes, permissions, accepted activity (new content only), pause, sensor loss and stop", () => {
    const s = visitingWithJobs("fresh");
    const names = () => s.calls.map((c) => c[0]);
    s.calls.length = 0;
    s.c.observe(s.focus({ url: "https://docs.stripe.com/billing" }));
    expect(names()).toEqual(["onVisitChanged", "onVisitShown"]);
    s.calls.length = 0;
    s.grant(s.c);
    expect(names()).toEqual(["onPermissionsChanged"]);
    s.calls.length = 0;
    s.c.observe(s.focus({ tabId: 20, url: ISSUE, documentId: "doc-issue" }));
    s.c.observe(s.pageText());
    s.c.observe(s.pageText());
    expect(s.calls.filter((c) => c[0] === "onActivityAccepted")).toEqual([["onActivityAccepted", s.coordinator.activity.revision]]);
    s.calls.length = 0;
    s.coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    expect(names()).toContain("onPause");
    s.coordinator.handleNativeCommand({ type: "resume" }, STDIO);
    s.calls.length = 0;
    s.c.disconnect();
    expect(names()).toContain("onSensorLost");
    s.calls.length = 0;
    s.coordinator.stop();
    expect(names()).toEqual(["stop"]);
  });

  it("onVisitShown comes after the new visit's idle went out, and never for no visit, while paused, or without a sensor", () => {
    const s = visitingWithJobs("fresh");
    s.calls.length = 0;
    s.c.observe(s.focus({ url: "https://docs.stripe.com/billing" }));
    const epoch = s.coordinator.tracker.epoch;
    expect(s.calls.filter((c) => c[0] === "onVisitShown")).toEqual([
      ["onVisitShown", epoch, { type: "state", status: "idle", visitEpoch: epoch, detail: "docs.stripe.com", permitted: true }],
    ]);
    s.calls.length = 0;
    // An unpermitted page ends the visit: no visit to show.
    s.c.observe(s.focus({ url: "https://example.com/" }));
    s.coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    s.c.observe(s.focus({ url: "https://docs.stripe.com/a" }));
    s.coordinator.handleNativeCommand({ type: "resume" }, STDIO);
    s.c.disconnect();
    expect(s.calls.filter((c) => c[0] === "onVisitShown")).toEqual([]);
  });

  it("activity expiring or being cleared moves the store revision but never reaches the scheduler as an accept", () => {
    const s = visitingWithJobs("fresh");
    s.c.observe(s.focus({ tabId: 20, url: ISSUE, documentId: "doc-issue" }));
    s.c.observe(s.pageText());
    expect(s.calls.filter((c) => c[0] === "onActivityAccepted")).toHaveLength(1);
    const before = s.coordinator.activity.revision;
    s.clock.t += ACTIVITY_TTL_MS + 1;
    expect(s.coordinator.activity.revision).toBeGreaterThan(before);
    s.grant(s.c, []);
    expect(s.calls.filter((c) => c[0] === "onActivityAccepted")).toHaveLength(1);
  });

  it("another app in front while a job runs leaves it running; a navigation before the return cancels it visit_changed", async () => {
    const caps = fakeCapabilities();
    const candidate = { id: "c0", sourceUrl: "https://docs.stripe.com/a", title: "A", labelQuality: "published", provenance: "llms.txt" };
    caps.capabilities.resolveCatalog = async () => {
      const r = catalogOf("fresh");
      return { ...r, result: { ...r.result, catalog: { ...(r.result as { catalog: object }).catalog, candidates: [candidate] } } } as CatalogResolution;
    };
    const forwarded: string[] = [];
    const signals: AbortSignal[] = [];
    // An agent that runs until cancelled.
    const agent = {
      run: (request: { requestId: string; coreInstanceId: string; visitEpoch: number }, options: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          signals.push(options.signal!);
          options.signal!.addEventListener("abort", () =>
            resolve({
              result: { requestId: request.requestId, coreInstanceId: request.coreInstanceId, visitEpoch: request.visitEpoch, status: "cancelled", reason: options.signal!.reason },
              details: { adapter: "fake", termination: "cancelled", toolUses: [], optionalTools: [], droppedPicks: 0, cutPicks: 0, toolErrors: {}, optionalToolFailed: false, timings: { totalMs: 0 }, usage: {} },
            }),
          );
        }),
    };
    const held = new Map<string, object>();
    const releases: Array<string | undefined> = [];
    const snapshots = {
      take: (o: { jobId: string }) => {
        const snapshot = { ...o, id: `snap-${o.jobId}` };
        held.set(snapshot.id, snapshot);
        return { snapshot, token: "job-token" };
      },
      get: (id: string) => held.get(id),
      release: (id: string, reason?: string) => {
        releases.push(reason);
        held.delete(id);
      },
    };
    let s!: ReturnType<typeof setup>;
    let scheduler!: JobScheduler;
    const jobs: NonNullable<CoordinatorOptions["jobs"]> = {
      onSettled: (visit, catalog, settledAt) => scheduler.onSettled(visit, catalog, settledAt),
      onVisitChanged: () => {
        forwarded.push("onVisitChanged");
        scheduler.onVisitChanged();
      },
      onVisitShown: (visit) => scheduler.onVisitShown(visit),
      onPause: () => scheduler.onPause(),
      onSensorLost: () => scheduler.onSensorLost(),
      onPermissionsChanged: () => scheduler.onPermissionsChanged(),
      onActivityAccepted: (revision) => scheduler.onActivityAccepted(revision),
      stop: () => scheduler.stop(),
      isEnabled: (origin) => scheduler.isEnabled(origin),
    };
    s = setup({ capabilities: caps.capabilities, jobs });
    const diagnostics: Diagnostics = { failures: 0, event: (name, fields = {}) => void s.events.push({ name, fields }) };
    scheduler = createJobScheduler({
      coreInstanceId: "core-test",
      clock: s.clock,
      diagnostics,
      destinations: ["docs.stripe.com"],
      results: { beginJob: () => ({ ok: true }), publish: () => ({ ok: true }), abandon: () => {}, current: () => null } as never,
      snapshots: () => snapshots as never,
      view: {
        visit: () => s.coordinator.shownVisit(),
        permissionsRevision: () => s.coordinator.permissions.revision,
        isPermitted: (origin) => s.coordinator.permissions.isPermitted(origin),
        captureAllowed: () => s.coordinator.captureAllowed(),
      },
      window: { working: (epoch, jobId) => s.coordinator.showWorking(epoch, jobId), idle: (epoch) => s.coordinator.showIdle(epoch) },
      activity: () => [],
      browserContextGranted: () => false,
      grantRevision: () => 0,
      approvalRevision: () => 0,
      agent: agent as never,
      profile: { fingerprint: "fp", toolsRevision: 0, hasUserTools: false },
      socketPath: "/tmp/agent.sock",
      verify: async (candidates) => ({ verified: candidates.map((c) => ({ ...c, humanHref: c.sourceUrl })), dropped: [], ms: 0 }),
      newJobId: () => "job-1",
    });
    const c = s.connect();
    s.chrome();
    c.observe(s.focus());
    s.advance(DWELL_MS);
    await flush();
    expect(scheduler.running).toMatchObject({ jobId: "job-1", visitEpoch: s.coordinator.tracker.epoch });
    expect(signals).toHaveLength(1);
    expect(s.panel.at(-1)).toMatchObject({ status: "working", jobId: "job-1" });
    forwarded.length = 0; // the visit's own start

    s.coordinator.handleNativeCommand({ type: "frontmost", bundleId: "com.apple.Terminal", at: s.clock.t }, STDIO);
    c.observe({ kind: "focus", seq: 99, at: s.clock.t, browserFocused: false, windowId: -1 });
    expect(forwarded).toEqual([]);
    expect(signals[0]!.aborted).toBe(false);
    expect(scheduler.running).toMatchObject({ jobId: "job-1" });
    expect(s.panel.at(-1)).toMatchObject({ status: "working", jobId: "job-1" });

    // Back in Chrome on another page of the site: the old visit ends.
    s.chrome();
    c.observe(s.focus({ url: "https://docs.stripe.com/billing" }));
    expect(forwarded).toEqual(["onVisitChanged"]);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[0]!.reason).toBe("visit_changed");
    expect(s.events.filter((e) => e.name === "job_cancelled").map((e) => e.fields)).toEqual([{ reason: "visit_changed", epoch: expect.any(Number) }]);
    // The cancel released the snapshot at once (its token is revoked).
    expect(releases).toEqual(["cancelled"]);
    expect(held.size).toBe(0);
    await scheduler.settled();
    expect(scheduler.running).toBeNull();
  });

  it("showWorking and showIdle emit only for the current, shown visit; working carries the job and the hostname only", () => {
    const s = visitingWithJobs("fresh", ["docs.stripe.com"]);
    const epoch = s.coordinator.tracker.epoch;
    expect(s.coordinator.agentView().recommendationsEnabled).toBe(true);
    const before = s.panel.length;
    s.coordinator.showWorking(epoch - 1, "job-old");
    expect(s.panel.length).toBe(before);
    s.coordinator.showWorking(epoch, "job-1");
    expect(s.panel.at(-1)).toEqual({ type: "state", status: "working", visitEpoch: epoch, detail: "docs.stripe.com", jobId: "job-1" });
    s.coordinator.showIdle(epoch);
    expect(s.panel.at(-1)).toEqual({ type: "state", status: "idle", visitEpoch: epoch, detail: "docs.stripe.com", permitted: true });
    s.coordinator.handleNativeCommand({ type: "pause" }, STDIO);
    const paused = s.panel.length;
    s.coordinator.showWorking(epoch, "job-2");
    s.coordinator.showIdle(epoch);
    expect(s.panel.length).toBe(paused);
  });
});
