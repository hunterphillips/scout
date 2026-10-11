import type { ActiveVisit, Candidate, HostJobResult, JobRequest, PanelState } from "@scout/contracts";
import { describe, expect, it } from "vitest";
import { createSnapshotRegistry, type SnapshotReleaseReason } from "./activity/snapshots.js";
import type { StoredActivity } from "./activity/store.js";
import { createAgentAuth } from "./agentApi/auth.js";
import { MIN_LAUNCH_MS, type JobDetails, type JobOutcome, type JobRunOptions } from "./agents/adapter.js";
import type { Ending } from "./agents/jobStop.js";
import { emptyState } from "./capabilities/decisions.js";
import type { CatalogResolution } from "./catalog/resolveCatalog.js";
import type { DiagnosticFields, Diagnostics } from "./diagnostics.js";
import { createJobScheduler, type JobSchedulerOptions, MIN_JOB_MS } from "./jobScheduler.js";
import { createPanelChannel, type PanelStore } from "./panelChannel.js";
import { type JobAnswer, VERIFY_RESERVE_MS, type VerifyFn } from "./pipeline.js";
import { createResultRegistry } from "./results.js";
import { createJobResumeCache } from "./resumeCache.js";

const ORIGIN = "https://docs.stripe.com";
const CORE = "core-test";

const CANDIDATES: Candidate[] = ["a", "b", "c", "d"].map((p, i) => ({
  id: `c${i}`,
  sourceUrl: `${ORIGIN}/${p}`,
  title: `Title ${p}`,
  labelQuality: "published" as const,
  provenance: "llms.txt" as const,
}));

const catalog = (candidates: Candidate[] = CANDIDATES, version = "cat-v1"): CatalogResolution => ({
  result: { ok: true, source: "fresh", stale: false, catalog: { origin: ORIGIN, version, fetchedAt: 0, candidates, truncated: false, errors: [] } },
  stats: { requests: 0, refused: 0, bytesReceived: 0, ms: 0 },
});

const ISSUE: StoredActivity = {
  origin: "https://linear.app",
  url: "https://linear.app/acme/issue/ENG-1",
  observedAt: 1,
  source: "page",
  title: "Metered billing",
  text: "We need usage-based billing",
  textTruncated: false,
  revision: 1,
};

const emptyStore = {
  snapshot: () => emptyState(),
  getResource: () => undefined,
  originPolicy: () => undefined,
  readBlob: () => Buffer.alloc(0),
  pinForPreview: () => false,
  releasePins: () => {},
  approve: async () => {
    throw new Error("unused");
  },
  decline: async () => {
    throw new Error("unused");
  },
  revoke: async () => {
    throw new Error("unused");
  },
  setOriginPolicy: async () => {
    throw new Error("unused");
  },
  approvalRevision: 0,
} satisfies PanelStore;

const details = (extra: Partial<JobDetails> = {}): JobDetails => ({
  adapter: "fake",
  termination: "completed",
  toolUses: [],
  optionalTools: [],
  droppedPicks: 0,
  cutPicks: 0,
  toolErrors: {},
  optionalToolFailed: false,
  timings: { totalMs: 10, apiMs: 7 },
  usage: { turns: 2 },
  ...extra,
});

interface AgentCall {
  request: JobRequest;
  options: JobRunOptions;
  answer(ending: Ending, extra?: Partial<JobDetails>): void;
}

/** A controllable agent. A cancel answers `cancelled` with the signal's reason, unless `drainOk` (the adapter's ~1.5 s window). */
function fakeAgent() {
  const calls: AgentCall[] = [];
  let drainOk = false;
  const agent = {
    run(request: JobRequest, options: JobRunOptions): Promise<JobOutcome> {
      return new Promise((resolve) => {
        const identity = { requestId: request.requestId, coreInstanceId: request.coreInstanceId, visitEpoch: request.visitEpoch };
        const answer = (ending: Ending, extra: Partial<JobDetails> = {}): void => resolve({ result: { ...identity, ...ending } as HostJobResult, details: details(extra) });
        calls.push({ request, options, answer });
        options.signal?.addEventListener("abort", () => {
          if (drainOk) answer({ status: "ok", items: [{ id: "c0", reason: "late" }] });
          else answer({ status: "cancelled", reason: options.signal!.reason } as Ending);
        });
      });
    },
  };
  return { agent, calls, setDrainOk: (v: boolean) => (drainOk = v) };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function harness(overrides: Partial<JobSchedulerOptions> & { coreInstanceId?: string; registryInstanceId?: string; withResumeCache?: boolean } = {}) {
  const { withResumeCache, ...schedulerOverrides } = overrides;
  const clock = { t: 100_000, now: () => clock.t };
  const world = {
    visit: { origin: ORIGIN, url: `${ORIGIN}/billing`, epoch: 3, at: 0, tabId: 1, contextRevision: 0 } as unknown as ActiveVisit | null,
    paused: false,
    permissionsRevision: 7 as number | null,
    permitted: new Set([ORIGIN, "https://linear.app"]),
    capture: true,
    grant: true,
    grantRevision: 0,
    activity: [ISSUE] as StoredActivity[],
    approved: [] as { resource: { id: string }; version: { hash: string } }[],
  };
  const events: { name: string; fields: DiagnosticFields }[] = [];
  const diagnostics: Diagnostics = { failures: 0, event: (name, fields = {}) => void events.push({ name, fields }) };
  const frames: PanelState[] = [];
  const results = createResultRegistry({
    coreInstanceId: overrides.registryInstanceId ?? CORE,
    activeVisit: () => (world.visit === null || world.paused ? null : { visitEpoch: world.visit.epoch, origin: world.visit.origin }),
    isPermitted: (o) => world.permitted.has(o),
    onLinkOpened: (href) => scheduler.onLinkOpened(href),
    diagnostics,
  });
  // Frames as the side panel gets them: the coordinator's state frames and the channel's
  // results frames on one stream.
  const channel = createPanelChannel({
    store: emptyStore,
    coreInstanceId: CORE,
    exportConflicts: () => [],
    readBrowserContextGrant: () => world.grant,
    writeBrowserContextGrant: () => ({ restore: () => {} }),
    getAudit: () => [],
    isPermitted: (o) => world.permitted.has(o),
    currentOrigin: () => world.visit?.origin ?? null,
    emit: (f) => void frames.push(f),
    results,
    resendState: () => {},
    clock,
    timers: { setTimeout: () => 0, clearTimeout: () => {} },
    diagnostics,
  });
  const releases: { id: string; reason: SnapshotReleaseReason | undefined }[] = [];
  const auth = createAgentAuth({ interactiveToken: "interactive-token", clock });
  const registry = createSnapshotRegistry({
    store: {
      listApproved: () => world.approved as never,
      pinVersion: () => ({ ok: true }) as never,
      releasePins: () => {},
      approvalRevision: 0,
    },
    auth,
    clock,
    paused: () => world.paused,
  });
  const snapshots = {
    take: registry.take,
    get: registry.get,
    release: (id: string, reason?: SnapshotReleaseReason) => {
      releases.push({ id, reason });
      registry.release(id, reason);
    },
  };
  const verified: Candidate[][] = [];
  const verify: VerifyFn = async (candidates) => {
    verified.push([...candidates]);
    return { verified: candidates.map((c) => ({ ...c, humanHref: c.sourceUrl })), dropped: [], ms: 1 };
  };
  const a = fakeAgent();
  let ids = 0;
  const scheduler = createJobScheduler({
    coreInstanceId: CORE,
    clock,
    diagnostics,
    destinations: ["docs.stripe.com"],
    results,
    snapshots: () => snapshots,
    view: {
      visit: () => (world.paused ? null : world.visit),
      permissionsRevision: () => world.permissionsRevision,
      isPermitted: (o) => world.permitted.has(o),
      captureAllowed: () => world.capture && !world.paused,
    },
    window: {
      working: (visitEpoch, jobId) => {
        if (world.visit?.epoch === visitEpoch && !world.paused) frames.push({ type: "state", status: "working", visitEpoch, jobId });
      },
      idle: (visitEpoch) => {
        if (world.visit?.epoch === visitEpoch && !world.paused) frames.push({ type: "state", status: "idle", visitEpoch, permitted: true });
      },
    },
    activity: () => world.activity,
    browserContextGranted: () => world.grant,
    grantRevision: () => world.grantRevision,
    approvalRevision: () => 0,
    agent: a.agent,
    profile: { fingerprint: "fp-1", toolsRevision: 0, hasUserTools: false },
    socketPath: "/tmp/agent.sock",
    verify,
    newJobId: () => `job${++ids}`,
    ...(withResumeCache ? { resumeCache: createJobResumeCache<JobAnswer>({ clock }) } : {}),
    ...schedulerOverrides,
  });
  const settle = (at = clock.t, c: CatalogResolution = catalog()) => scheduler.onSettled(world.visit!, c, at);
  /** A visit change as the coordinator makes it: the scheduler hears it, the new visit's idle goes out, then `onVisitShown`. */
  const go = (path: string, epoch: number): void => {
    world.visit = { ...world.visit!, url: `${ORIGIN}${path}`, epoch } as ActiveVisit;
    scheduler.onVisitChanged();
    frames.push({ type: "state", status: "idle", visitEpoch: epoch, permitted: true });
    scheduler.onVisitShown(world.visit);
  };
  const named = (name: string) => events.filter((e) => e.name === name).map((e) => e.fields);
  const states = () => frames.filter((f) => f.type === "state" || f.type === "results").map((f) => (f.type === "state" ? `${f.status}${f.jobId ? `:${f.jobId}` : ""}` : `results:${f.status}:${f.jobId}`));
  return { clock, world, events, named, frames, states, results, scheduler, channel, settle, go, agent: a, releases, registry, verified };
}

const ok = (ids: string[]): Ending => ({ status: "ok", items: ids.map((id) => ({ id, reason: `fits ${id}` })) });

describe("job scheduler: one job, its order, and its answer", () => {
  it("working{jobId} → idle → results, and never an idle after the results (frames as the side panel gets them)", async () => {
    const h = harness();
    h.settle();
    expect(h.states()).toEqual(["working:job1"]);
    expect(h.agent.calls).toHaveLength(1);
    const { request, options } = h.agent.calls[0]!;
    // Explicit field mapping: the model never sees a link.
    expect(JSON.stringify(request.candidates)).not.toContain("https://");
    expect(request).toMatchObject({ requestId: "job1", coreInstanceId: CORE, visitEpoch: 3, origin: ORIGIN, catalogHash: "cat-v1", maxPicks: 3, profileFingerprint: "fp-1" });
    expect(options.activity).toEqual([{ title: ISSUE.title, text: ISSUE.text }]);
    h.agent.calls[0]!.answer(ok(["c2", "c0"]));
    await flush();
    expect(h.states()).toEqual(["working:job1", "idle", "results:ok:job1"]);
    const results = h.frames.at(-1)!;
    expect(results).toMatchObject({ type: "results", status: "ok", items: [{ candidateId: "c2", title: "Title c", reason: "fits c2", hostname: "docs.stripe.com" }, { candidateId: "c0" }] });
    expect(JSON.stringify(results)).not.toContain(`${ORIGIN}/`);
    expect(h.results.current()).toMatchObject({ status: "ok", items: [{ href: `${ORIGIN}/c` }, { href: `${ORIGIN}/a` }] });
    expect(h.verified).toEqual([[CANDIDATES[2], CANDIDATES[0]]]);
    expect(h.releases).toEqual([{ id: expect.any(String), reason: "released" }]);
    expect(h.registry.size).toBe(0);
    expect(h.named("job_started")).toEqual([{ epoch: 3, candidates: 4, activity: 1, deadlineMs: 30_000, replacement: false }]);
    expect(h.named("job_finished")).toEqual([{ status: "ok", epoch: 3, durationMs: 0, termination: "completed", apiMs: 7, turns: 2 }]);
    expect(h.named("verify")).toEqual([{ epoch: 3, picked: 2, verified: 2 }]);
    // Nothing a model wrote reaches diagnostics.
    expect(JSON.stringify(h.events)).not.toContain("fits");
  });

  it("only recommendation-enabled hosts get a job; no candidates is no job", () => {
    const h = harness({ destinations: ["www.peakdesign.com"] });
    h.settle();
    expect(h.agent.calls).toHaveLength(0);
    expect(h.frames).toEqual([]);
    expect(h.named("job_skipped")).toEqual([{ epoch: 3, reason: "not_enabled" }]);
    expect(h.scheduler.isEnabled(ORIGIN)).toBe(false);
    const g = harness();
    g.settle(g.clock.t, catalog([]));
    expect(g.named("job_skipped")).toEqual([{ epoch: 3, reason: "no_candidates" }]);
  });

  it("one job at a time: a second settle for the same visit is skipped", () => {
    const h = harness();
    h.settle();
    h.settle();
    expect(h.agent.calls).toHaveLength(1);
    expect(h.named("job_skipped")).toEqual([{ epoch: 3, reason: "busy" }]);
  });

  it("under 5 s of the visit budget left: unavailable no_time_left, nothing launched", () => {
    const h = harness();
    h.settle(h.clock.t - (30_000 - MIN_JOB_MS + 1));
    expect(h.agent.calls).toHaveLength(0);
    expect(h.states()).toEqual(["working:job1", "idle", "results:unavailable:job1"]);
    expect(h.frames.at(-1)).toMatchObject({ reason: "no_time_left" });
  });

  it("one launch threshold: exactly MIN_JOB_MS left starts a job the adapter's launch floor accepts; a millisecond less starts none", () => {
    expect(MIN_JOB_MS).toBe(MIN_LAUNCH_MS + VERIFY_RESERVE_MS);
    const h = harness();
    h.settle(h.clock.t - (30_000 - MIN_JOB_MS));
    expect(h.agent.calls).toHaveLength(1);
    const { request, options } = h.agent.calls[0]!;
    // What the adapter checks against its floor: exactly MIN_LAUNCH_MS, never less.
    expect(options.deadline! - h.clock.t).toBe(MIN_LAUNCH_MS);
    expect(request.deadlineMs).toBe(MIN_LAUNCH_MS);
    const g = harness();
    g.settle(g.clock.t - (30_000 - MIN_JOB_MS + 1));
    expect(g.agent.calls).toHaveLength(0);
    expect(g.frames.at(-1)).toMatchObject({ type: "results", status: "unavailable", reason: "no_time_left" });
  });

  it("the job gets what remains of the visit budget, less the verification reserve", () => {
    const h = harness();
    h.settle(h.clock.t - 10_000);
    expect(h.agent.calls[0]!.request.deadlineMs).toBe(20_000 - 4_000);
    expect(h.agent.calls[0]!.options.deadline).toBe(h.clock.t + 16_000);
  });

  it("the snapshot carries activity only with the browser-context grant on and page capture allowed", () => {
    for (const [grant, capture, expected] of [
      [true, true, 1],
      [false, true, 0],
      [true, false, 0],
    ] as const) {
      const h = harness();
      h.world.grant = grant;
      h.world.capture = capture;
      h.settle();
      expect(h.agent.calls[0]!.options.activity).toHaveLength(expected);
      expect(h.named("job_started")[0]).toMatchObject({ activity: expected });
    }
  });

  it("an intentional empty is published as empty, distinct from a failure", async () => {
    const h = harness();
    h.settle();
    h.agent.calls[0]!.answer({ status: "empty" });
    await flush();
    expect(h.states()).toEqual(["working:job1", "idle", "results:empty:job1"]);
    expect(h.verified).toEqual([]);
  });

  it("picks whose targets all fail verification: error agent_failed and verifyAllFailed, never empty", async () => {
    const h = harness({ verify: async (c) => ({ verified: [], dropped: c.map((x) => ({ candidateId: x.id, reason: "not_found" as const })), ms: 1 }) });
    h.settle();
    h.agent.calls[0]!.answer(ok(["c0", "c1"]));
    await flush();
    expect(h.frames.at(-1)).toMatchObject({ type: "results", status: "error", reason: "agent_failed" });
    expect(h.named("job_finished")[0]).toMatchObject({ status: "error", reason: "agent_failed", verifyAllFailed: true });
  });
});

describe("job scheduler: cancellation", () => {
  it.each<[string, (h: ReturnType<typeof harness>) => void, string]>([
    [
      "a visit change",
      (h) => {
        h.world.visit = { ...h.world.visit!, epoch: 4 } as ActiveVisit;
        h.scheduler.onVisitChanged();
      },
      "visit_changed",
    ],
    [
      "pause",
      (h) => {
        h.world.paused = true;
        h.scheduler.onPause();
      },
      "paused",
    ],
    [
      "sensor loss",
      (h) => {
        h.world.visit = null;
        h.scheduler.onSensorLost();
      },
      "visit_changed",
    ],
    [
      "the origin's grant lost",
      (h) => {
        h.world.permitted.delete(ORIGIN);
        h.world.permissionsRevision = 8;
        h.scheduler.onPermissionsChanged();
      },
      "revoked",
    ],
    ["shutdown", (h) => h.scheduler.stop(), "shutdown"],
  ])("%s cancels with its reason, releases the snapshot at once, and publishes nothing", async (_name, act, reason) => {
    const h = harness();
    h.settle();
    const call = h.agent.calls[0]!;
    act(h);
    expect(call.options.signal?.aborted).toBe(true);
    expect(call.options.signal?.reason).toBe(reason);
    expect(h.releases[0]).toMatchObject({ reason: "cancelled" });
    expect(h.registry.size).toBe(0);
    await flush();
    expect(h.frames.some((f) => f.type === "results")).toBe(false);
    expect(h.named("job_cancelled")).toEqual([{ reason, epoch: 3 }]);
    expect(h.named("job_finished")[0]).toMatchObject({ status: "cancelled", reason });
    expect(h.agent.calls).toHaveLength(1);
  });

  it("a profile change cancels the job as superseded and starts the visit's one replacement on the new profile's agent", async () => {
    const next = fakeAgent();
    let current: ReturnType<typeof fakeAgent>["agent"] | null = null;
    const h = harness({ agent: () => current });
    current = h.agent.agent;
    h.settle();
    const first = h.agent.calls[0]!;
    current = next.agent;
    h.scheduler.onProfileChanged({ fingerprint: "fp-2", toolsRevision: 2, hasUserTools: false });
    expect(first.options.signal?.reason).toBe("superseded");
    expect(h.named("job_replaced")).toEqual([{ reason: "superseded", epoch: 3 }]);
    await flush();
    expect(next.calls).toHaveLength(1);
    expect(next.calls[0]!.request.profileFingerprint).toBe("fp-2");
    expect(h.scheduler.running).toMatchObject({ jobId: "job2", replacementUsed: true });
    // The cancelled run published nothing; the replacement's answer is what the side panel gets.
    expect(h.frames.some((f) => f.type === "results")).toBe(false);
    next.calls[0]!.answer(ok(["c1"]));
    await flush();
    expect(h.states()).toEqual(["working:job1", "working:job2", "idle", "results:ok:job2"]);
    expect(h.agent.calls).toHaveLength(1);
  });

  it("a profile change after the replacement was used cancels and publishes cancelled: superseded, starting nothing", async () => {
    const h = harness();
    h.settle();
    h.world.activity = [{ ...ISSUE, title: "Newer issue" }, ISSUE];
    h.scheduler.onActivityAccepted(2); // the visit's one replacement
    await flush();
    expect(h.agent.calls).toHaveLength(2);
    h.scheduler.onProfileChanged("fp-2");
    expect(h.agent.calls[1]!.options.signal?.reason).toBe("superseded");
    await flush();
    expect(h.agent.calls).toHaveLength(2);
    expect(h.frames.at(-1)).toMatchObject({ type: "results", status: "cancelled", reason: "superseded", jobId: "job2" });
  });

  it("a profile change with under MIN_JOB_MS left cancels and publishes cancelled: superseded, starting nothing", async () => {
    const h = harness();
    h.settle(h.clock.t - (30_000 - MIN_JOB_MS));
    expect(h.agent.calls).toHaveLength(1);
    h.clock.t += 1;
    h.scheduler.onProfileChanged("fp-2");
    expect(h.agent.calls[0]!.options.signal?.reason).toBe("superseded");
    await flush();
    expect(h.agent.calls).toHaveLength(1);
    expect(h.named("job_replaced")).toEqual([]);
    expect(h.frames.at(-1)).toMatchObject({ type: "results", status: "cancelled", reason: "superseded" });
  });

  it("a profile change with new tools: the next job runs on the agent the getter returns now, and a cached answer from the old profile never hits", async () => {
    const cache = createJobResumeCache<JobAnswer>({ clock: { now: () => 0 } });
    const next = fakeAgent();
    let current: ReturnType<typeof fakeAgent>["agent"] | null = null;
    const h = harness({ resumeCache: cache, agent: () => current });
    current = h.agent.agent;
    h.settle();
    h.agent.calls[0]!.answer(ok(["c0"]));
    await flush();
    expect(cache.size).toBe(1);
    // The profile is edited: a new fingerprint and tools revision, and a new adapter for the next job.
    current = next.agent;
    h.scheduler.onProfileChanged({ fingerprint: "fp-2", toolsRevision: 2, hasUserTools: false });
    h.world.visit = { ...h.world.visit!, epoch: 4 } as ActiveVisit;
    h.scheduler.onVisitChanged();
    h.settle();
    expect(h.agent.calls).toHaveLength(1);
    expect(next.calls).toHaveLength(1);
    expect(next.calls[0]!.request.profileFingerprint).toBe("fp-2");
    // An unusable profile: no agent, the job is unavailable without a launch.
    current = null;
    h.scheduler.onProfileChanged({ fingerprint: "none", toolsRevision: 0, hasUserTools: false });
    h.world.visit = { ...h.world.visit!, epoch: 5 } as ActiveVisit;
    h.scheduler.onVisitChanged();
    h.settle();
    await flush();
    expect(h.frames.at(-1)).toMatchObject({ type: "results", status: "unavailable", reason: "agent_unavailable" });
  });

  it("a cancel in the adapter's drain window (it still answers ok) is never published as ok", async () => {
    const h = harness();
    h.agent.setDrainOk(true);
    h.settle();
    h.world.paused = true;
    h.scheduler.onPause();
    await flush();
    expect(h.frames.some((f) => f.type === "results")).toBe(false);
    expect(h.results.current()).toBeNull();
  });
});

describe("job scheduler: live destinations", () => {
  it("a host enabled while its visit is settled starts that visit's job at once, with a fresh budget", () => {
    const h = harness({ destinations: [] });
    h.settle(h.clock.t - 29_000); // settled long ago: the old budget would be spent
    expect(h.agent.calls).toHaveLength(0);
    expect(h.named("job_skipped")).toEqual([{ epoch: 3, reason: "not_enabled" }]);
    h.scheduler.onDestinationsChanged(["docs.stripe.com"]);
    expect(h.scheduler.isEnabled(ORIGIN)).toBe(true);
    expect(h.agent.calls).toHaveLength(1);
    expect(h.agent.calls[0]!.request).toMatchObject({ visitEpoch: 3, deadlineMs: 30_000 - 4_000 });
    expect(h.states()).toEqual(["working:job1"]);
    expect(h.named("job_enabled_mid_visit")).toEqual([{ epoch: 3 }]);
    // A second change for the same visit starts nothing more.
    h.scheduler.onDestinationsChanged(["docs.stripe.com", "x.example"]);
    expect(h.agent.calls).toHaveLength(1);
  });

  it("enabling starts nothing for a visit that has not settled, has changed, or is paused; the next settle runs as normal", () => {
    const h = harness({ destinations: [] });
    h.scheduler.onDestinationsChanged(["docs.stripe.com"]); // not settled yet
    expect(h.agent.calls).toHaveLength(0);
    h.settle();
    expect(h.agent.calls).toHaveLength(1);

    const g = harness({ destinations: [] });
    g.settle();
    g.world.visit = { ...g.world.visit!, epoch: 4 } as ActiveVisit;
    g.scheduler.onVisitChanged();
    g.scheduler.onDestinationsChanged(["docs.stripe.com"]);
    expect(g.agent.calls).toHaveLength(0);

    const p = harness({ destinations: [] });
    p.settle();
    p.world.paused = true;
    p.scheduler.onPause();
    p.scheduler.onDestinationsChanged(["docs.stripe.com"]);
    expect(p.agent.calls).toHaveLength(0);

    const q = harness({ destinations: [] });
    q.settle();
    q.scheduler.stop();
    q.scheduler.onDestinationsChanged(["docs.stripe.com"]);
    expect(q.agent.calls).toHaveLength(0);
  });

  it("the running job's host turned off: cancelled revoked and published, no replacement, the budget gone", async () => {
    const h = harness();
    h.settle();
    const call = h.agent.calls[0]!;
    h.scheduler.onDestinationsChanged([]);
    expect(call.options.signal?.aborted).toBe(true);
    expect(call.options.signal?.reason).toBe("revoked");
    expect(h.releases[0]).toMatchObject({ reason: "cancelled" });
    await flush();
    expect(h.states()).toEqual(["working:job1", "idle", "results:cancelled:job1"]);
    expect(h.frames.at(-1)).toMatchObject({ type: "results", status: "cancelled", reason: "revoked" });
    expect(h.agent.calls).toHaveLength(1);
    expect(h.named("job_cancelled")).toEqual([{ reason: "revoked", epoch: 3 }]);
    expect(h.scheduler.running).toBeNull();
    // Off means off: a later settle for the host is not_enabled.
    h.settle();
    expect(h.agent.calls).toHaveLength(1);
    expect(h.named("job_skipped")).toEqual([{ epoch: 3, reason: "not_enabled" }]);
    // On again for the same visit: a fresh job for it.
    h.scheduler.onDestinationsChanged(["docs.stripe.com"]);
    expect(h.agent.calls).toHaveLength(2);
    expect(h.agent.calls[1]!.request.visitEpoch).toBe(3);
  });

  it("off then on while the cancelled run is still ending: the new job starts once it has ended", async () => {
    const h = harness();
    h.settle();
    h.scheduler.onDestinationsChanged([]);
    h.scheduler.onDestinationsChanged(["docs.stripe.com"]);
    await flush();
    expect(h.agent.calls).toHaveLength(2);
    expect(h.states()).toEqual(["working:job1", "idle", "results:cancelled:job1", "working:job2"]);
  });

  it("another host's change leaves the running job alone", async () => {
    const h = harness();
    h.settle();
    h.scheduler.onDestinationsChanged(["docs.stripe.com", "www.peakdesign.com"]);
    h.scheduler.onDestinationsChanged(["docs.stripe.com"]);
    expect(h.agent.calls[0]!.options.signal?.aborted).toBe(false);
    h.agent.calls[0]!.answer(ok(["c1"]));
    await flush();
    expect(h.states()).toEqual(["working:job1", "idle", "results:ok:job1"]);
  });
});

describe("job scheduler: the current page is not context", () => {
  const CURRENT: StoredActivity = { ...ISSUE, origin: ORIGIN, url: `${ORIGIN}/billing`, title: "Billing", revision: 2 };
  const SAME_SITE: StoredActivity = { ...ISSUE, origin: ORIGIN, url: `${ORIGIN}/billing/metered`, title: "Metered", revision: 3 };

  it("the snapshot excludes the current page and includes another page on the destination origin", () => {
    const h = harness();
    h.world.activity = [SAME_SITE, { ...CURRENT, url: `${ORIGIN}/billing` }, ISSUE];
    h.settle();
    expect(h.agent.calls[0]!.options.activity?.map((a) => a.title)).toEqual([SAME_SITE.title, ISSUE.title]);
    expect(h.named("job_started")[0]).toMatchObject({ activity: 2 });
  });

  it("accepting the current page's text during a job does nothing; another page supersedes once", async () => {
    const h = harness();
    h.settle();
    const first = h.agent.calls[0]!;
    h.world.activity = [CURRENT, ISSUE];
    h.scheduler.onActivityAccepted(2);
    h.world.activity = [{ ...CURRENT, text: "edited" }, ISSUE];
    h.scheduler.onActivityAccepted(3);
    expect(first.options.signal?.aborted).toBe(false);
    expect(h.named("job_replaced")).toEqual([]);
    h.world.activity = [SAME_SITE, CURRENT, ISSUE];
    h.scheduler.onActivityAccepted(4);
    expect(first.options.signal?.reason).toBe("superseded");
    await flush();
    expect(h.agent.calls).toHaveLength(2);
    expect(h.agent.calls[1]!.options.activity?.map((a) => a.title)).toEqual([SAME_SITE.title, ISSUE.title]);
    h.world.activity = [{ ...ISSUE, url: "https://linear.app/acme/issue/ENG-2" }, SAME_SITE, CURRENT, ISSUE];
    h.scheduler.onActivityAccepted(5);
    expect(h.agent.calls[1]!.options.signal?.aborted).toBe(false);
    expect(h.named("job_replaced")).toHaveLength(1);
  });

  it("a capture of the current page does not supersede even when the visible activity moved for another reason", () => {
    const h = harness();
    h.world.grant = false;
    h.settle();
    // The browser-context grant turned on mid-job (no cancel), then the current page is captured.
    h.world.grant = true;
    h.world.grantRevision = 1;
    h.scheduler.onGrantChanged(true);
    h.world.activity = [CURRENT, ISSUE];
    h.scheduler.onActivityAccepted(2);
    expect(h.agent.calls[0]!.options.signal?.aborted).toBe(false);
  });

  it("a grant lost for an origin the snapshot's activity did not come from leaves the job running", () => {
    const h = harness();
    h.world.permitted = new Set([ORIGIN, "https://linear.app", "https://example.com"]);
    h.settle();
    h.world.permitted = new Set([ORIGIN, "https://linear.app"]);
    h.world.permissionsRevision = 8;
    h.scheduler.onPermissionsChanged();
    expect(h.agent.calls[0]!.options.signal?.aborted).toBe(false);
  });

  it("an origin the snapshot's activity came from losing its grant revokes the job", () => {
    const h = harness();
    h.settle();
    h.world.permitted = new Set([ORIGIN]);
    h.world.permissionsRevision = 8;
    h.scheduler.onPermissionsChanged();
    expect(h.agent.calls[0]!.options.signal?.reason).toBe("revoked");
  });
});

describe("job scheduler: replacement", () => {
  it("an activity accept the job could see cancels it (superseded) and starts ONE replacement with a fresh snapshot; a second accept is ignored", async () => {
    const h = harness();
    h.settle();
    const first = h.agent.calls[0]!;
    h.world.activity = [{ ...ISSUE, title: "Newer issue" }, ISSUE];
    h.scheduler.onActivityAccepted(2);
    expect(first.options.signal?.reason).toBe("superseded");
    await flush();
    expect(h.agent.calls).toHaveLength(2);
    const second = h.agent.calls[1]!;
    expect(second.request.requestId).toBe("job2");
    expect(second.request.browserSnapshot.id).not.toBe(first.request.browserSnapshot.id);
    expect(second.options.activity?.[0]?.title).toBe("Newer issue");
    expect(h.named("job_replaced")).toEqual([{ reason: "superseded", epoch: 3 }]);
    expect(h.scheduler.running).toMatchObject({ jobId: "job2", replacementUsed: true });

    h.scheduler.onActivityAccepted(3);
    expect(second.options.signal?.aborted).toBe(false);
    second.answer(ok(["c1"]));
    await flush();
    expect(h.states()).toEqual(["working:job1", "working:job2", "idle", "results:ok:job2"]);
    expect(h.agent.calls).toHaveLength(2);
    // The replacement's own snapshot, and the first's, are both released.
    expect(h.releases.map((r) => r.reason)).toEqual(["cancelled", "released", "released"]);
  });

  it("an activity accept the job could not see (grant off) changes nothing", () => {
    const h = harness();
    h.world.grant = false;
    h.settle();
    h.world.activity = [{ ...ISSUE, title: "Newer issue" }, ISSUE];
    h.scheduler.onActivityAccepted(2);
    expect(h.agent.calls[0]!.options.signal?.aborted).toBe(false);
  });

  it("no replacement once the budget is under MIN_JOB_MS: the job keeps running", () => {
    const h = harness();
    h.settle(h.clock.t - (30_000 - MIN_JOB_MS));
    h.clock.t += 1;
    h.scheduler.onActivityAccepted(2);
    expect(h.agent.calls[0]!.options.signal?.aborted).toBe(false);
  });

  it("the grant turned off while the snapshot carried activity: revoked, one replacement without activity; turned off without activity: nothing", async () => {
    const h = harness();
    h.settle();
    h.world.grant = false;
    h.world.grantRevision = 1;
    h.scheduler.onGrantChanged(false);
    expect(h.agent.calls[0]!.options.signal?.reason).toBe("revoked");
    await flush();
    expect(h.agent.calls[1]!.options.activity).toEqual([]);
    expect(h.agent.calls[1]!.request.grantRevision).toBe(1);

    const g = harness();
    g.world.grant = false;
    g.settle();
    g.world.grantRevision = 1;
    g.scheduler.onGrantChanged(false);
    expect(g.agent.calls[0]!.options.signal?.aborted).toBe(false);
    // Its baseline moved: the answer still counts.
    g.agent.calls[0]!.answer({ status: "empty" });
    await flush();
    expect(g.frames.at(-1)).toMatchObject({ type: "results", status: "empty" });
  });

  it("capture disallowed while the snapshot carried activity: revoked and replaced; a second revocation publishes cancelled revoked", async () => {
    const h = harness();
    h.world.approved = [{ resource: { id: "r1" }, version: { hash: "v1" } }];
    h.settle();
    h.world.capture = false;
    h.world.permissionsRevision = 8;
    h.scheduler.onPermissionsChanged();
    expect(h.agent.calls[0]!.options.signal?.reason).toBe("revoked");
    await flush();
    expect(h.agent.calls).toHaveLength(2);
    // An unrelated permissions change: the baseline moves, the job goes on.
    h.world.permissionsRevision = 9;
    h.scheduler.onPermissionsChanged();
    expect(h.agent.calls[1]!.options.signal?.aborted).toBe(false);
    // The replacement used, a revoked resource it pinned publishes cancelled revoked.
    h.registry.release(h.scheduler.running!.snapshotId!, "revoked");
    h.scheduler.onResourceRevoked("r1");
    await flush();
    expect(h.agent.calls[1]!.options.signal?.reason).toBe("revoked");
    expect(h.frames.at(-1)).toMatchObject({ type: "results", status: "cancelled", reason: "revoked", jobId: "job2" });
    expect(h.agent.calls).toHaveLength(2);
  });

  it("a revoked resource the snapshot pinned: revoked and replaced; one it did not pin: nothing", async () => {
    const h = harness();
    h.world.approved = [{ resource: { id: "r1" }, version: { hash: "v1" } }];
    h.settle();
    h.scheduler.onResourceRevoked("r2");
    expect(h.agent.calls[0]!.options.signal?.aborted).toBe(false);
    h.scheduler.onResourceRevoked("r1");
    expect(h.agent.calls[0]!.options.signal?.reason).toBe("revoked");
    await flush();
    expect(h.agent.calls).toHaveLength(2);
  });
});

describe("job scheduler: more cancellation paths", () => {
  it("a replacement cancelled by a visit change publishes nothing and starts no third job", async () => {
    const h = harness();
    h.settle();
    h.world.activity = [{ ...ISSUE, title: "Newer issue" }, ISSUE];
    h.scheduler.onActivityAccepted(2);
    await flush();
    const replacement = h.agent.calls[1]!;
    expect(replacement.request.requestId).toBe("job2");
    h.world.visit = { ...h.world.visit!, epoch: 4 } as ActiveVisit;
    h.scheduler.onVisitChanged();
    expect(replacement.options.signal?.reason).toBe("visit_changed");
    await flush();
    expect(h.agent.calls).toHaveLength(2);
    expect(h.frames.some((f) => f.type === "results")).toBe(false);
    expect(h.scheduler.running).toBeNull();
    expect(h.named("job_cancelled").map((f) => f.reason)).toEqual(["superseded", "visit_changed"]);
    expect(h.releases.map((r) => r.reason)).toEqual(["cancelled", "released", "cancelled", "released"]);
  });

  it("shutdown during verification ends the job at once: verification gets the job's signal, nothing is published", async () => {
    let verifySignal: AbortSignal | undefined;
    const h = harness({
      verify: (_c, o) =>
        new Promise((resolve) => {
          verifySignal = o.signal;
          // A checker that honours the signal (as verifyTargets does) and otherwise never ends.
          o.signal.addEventListener("abort", () => resolve({ verified: [], dropped: [], ms: 0 }));
        }),
    });
    h.settle();
    h.agent.calls[0]!.answer(ok(["c0"]));
    await flush();
    expect(verifySignal?.aborted).toBe(false);
    h.scheduler.stop();
    expect(verifySignal?.aborted).toBe(true);
    await h.scheduler.settled();
    expect(h.scheduler.running).toBeNull();
    expect(h.frames.some((f) => f.type === "results")).toBe(false);
    expect(h.named("job_finished")).toEqual([expect.objectContaining({ status: "cancelled", reason: "shutdown" })]);
  });

  it("pause, resume, and a second settle of the same visit start a fresh budget and a fresh replacement allowance", async () => {
    const h = harness();
    h.settle(h.clock.t - 10_000);
    h.world.activity = [{ ...ISSUE, title: "Newer issue" }, ISSUE];
    h.scheduler.onActivityAccepted(2);
    await flush();
    expect(h.scheduler.running).toMatchObject({ jobId: "job2", replacementUsed: true });
    h.world.paused = true;
    h.scheduler.onPause();
    await flush();
    expect(h.scheduler.running).toBeNull();
    // Resume: the same visit (same epoch) settles again after its dwell.
    h.world.paused = false;
    h.clock.t += 3_000;
    h.settle();
    expect(h.agent.calls).toHaveLength(3);
    expect(h.named("job_started").at(-1)).toMatchObject({ epoch: 3, deadlineMs: 30_000, replacement: false });
    expect(h.agent.calls[2]!.request.deadlineMs).toBe(30_000 - VERIFY_RESERVE_MS);
    expect(h.scheduler.running).toMatchObject({ jobId: "job3", replacementUsed: false });
    // The replacement allowance is back.
    h.world.activity = [{ ...ISSUE, title: "Newest issue" }, ISSUE];
    h.scheduler.onActivityAccepted(3);
    await flush();
    expect(h.agent.calls).toHaveLength(4);
    expect(h.named("job_replaced")).toHaveLength(2);
  });
});

describe("job scheduler: discards", () => {
  it.each<[string, (h: ReturnType<typeof harness>) => void, string]>([
    ["the visit epoch moved", (h) => void (h.world.visit = { ...h.world.visit!, epoch: 9 } as ActiveVisit), "visit"],
    ["the snapshot was released", (h) => h.registry.release(h.scheduler.running!.snapshotId!, "expired"), "snapshot"],
    ["the permissions revision moved unannounced", (h) => void (h.world.permissionsRevision = 99), "permissions"],
    ["the grant revision moved unannounced", (h) => void (h.world.grantRevision = 5), "grant"],
  ])("%s while the agent drains: the ok answer is discarded after the agent, never published", async (_name, mutate, why) => {
    const h = harness();
    h.settle();
    mutate(h);
    h.agent.calls[0]!.answer(ok(["c0"]));
    await flush();
    expect(h.named("job_discarded")).toEqual([{ stage: "agent", why, epoch: 3 }]);
    expect(h.frames.some((f) => f.type === "results")).toBe(false);
    expect(h.results.current()).toBeNull();
  });

  it("a change during verification discards at the verify stage", async () => {
    const h = harness({
      verify: async (c) => {
        h.world.permissionsRevision = 50;
        return { verified: c.map((x) => ({ ...x, humanHref: x.sourceUrl })), dropped: [], ms: 1 };
      },
    });
    h.settle();
    h.agent.calls[0]!.answer(ok(["c0"]));
    await flush();
    expect(h.named("job_discarded")).toEqual([{ stage: "verify", why: "permissions", epoch: 3 }]);
    // The spinner still ends.
    expect(h.states()).toEqual(["working:job1", "idle"]);
  });

  it("another core instance's registry refuses the answer (stale_instance)", async () => {
    const h = harness({ registryInstanceId: "other-core" });
    h.settle();
    h.agent.calls[0]!.answer(ok(["c0"]));
    await flush();
    expect(h.results.current()).toBeNull();
    expect(h.named("results_refused")[0]).toMatchObject({ code: "stale_instance" });
  });
});

describe("job scheduler: resume cache", () => {
  it("with nothing shown (an empty answer is never remembered), a stored answer for the same inputs is republished through working, idle, results, with no snapshot", async () => {
    const cache = createJobResumeCache<JobAnswer>({ clock: { now: () => 0 } });
    const h = harness({ resumeCache: cache });
    h.settle();
    h.agent.calls[0]!.answer({ status: "empty" });
    await flush();
    const releases = h.releases.length;
    h.go("/billing", 4);
    expect(h.states().at(-1)).toBe("idle");
    h.settle();
    await flush();
    expect(h.agent.calls).toHaveLength(1);
    expect(h.states().slice(-3)).toEqual(["working:job2", "idle", "results:empty:job2"]);
    expect(h.named("job_finished").at(-1)).toMatchObject({ cached: true });
    // A republished answer takes no snapshot, so it carries no job token.
    expect(h.releases).toHaveLength(releases);
    expect(h.registry.size).toBe(0);
    // The user has read another issue since: the inputs changed, so the model runs, visibly.
    h.world.activity = [{ ...ISSUE, title: "Newer issue" }, ISSUE];
    h.go("/billing", 5);
    h.settle();
    expect(h.agent.calls).toHaveLength(2);
    expect(h.states().slice(-2)).toEqual(["idle", "working:job3"]);
  });

  // The key alone keeps the answers apart. The profile watcher also clears
  // the cache on a change; this cache is never cleared, so only the tools dimension can cause the miss.
  it("a job with extra user tools never reuses a browser-only answer, even with the cache never cleared and the same fingerprint", async () => {
    const cache = createJobResumeCache<JobAnswer>({ clock: { now: () => 0 } });
    const h = harness({ resumeCache: cache });
    // A browser-only job (no user tools) answers and is cached.
    h.settle();
    h.agent.calls[0]!.answer(ok(["c0"]));
    await flush();
    expect(cache.size).toBe(1);
    // The user adds a retrieval tool: only the tools revision changes (fingerprint kept on purpose).
    h.scheduler.onProfileChanged({ fingerprint: "fp-1", toolsRevision: 1, hasUserTools: true });
    expect(cache.size).toBe(1);
    h.world.visit = { ...h.world.visit!, epoch: 4 } as ActiveVisit;
    h.scheduler.onVisitChanged();
    h.settle();
    // Same page, same activity, same catalog: still a fresh model call.
    expect(h.agent.calls).toHaveLength(2);
    expect(h.named("job_finished").some((f) => f.cached === true)).toBe(false);
    // That job's optional tool failed: its answer is browser-only, cached under the tools revision.
    h.agent.calls[1]!.answer(ok(["c1"]), { optionalToolFailed: true });
    await flush();
    expect(h.frames.at(-1)).toMatchObject({ type: "results", status: "ok", items: [{ candidateId: "c1" }] });
    // Back to the same page with the same tools: the browser-only entry is refused, the model runs again.
    h.world.visit = { ...h.world.visit!, epoch: 5 } as ActiveVisit;
    h.scheduler.onVisitChanged();
    h.settle();
    expect(h.agent.calls).toHaveLength(3);
    expect(h.named("job_finished").some((f) => f.cached === true)).toBe(false);
    // Back to no user tools (revision 0): the first browser-only answer is reused.
    h.agent.calls[2]!.answer(ok(["c2"]));
    await flush();
    h.scheduler.onProfileChanged({ fingerprint: "fp-1", toolsRevision: 0, hasUserTools: false });
    h.world.visit = { ...h.world.visit!, epoch: 6 } as ActiveVisit;
    h.scheduler.onVisitChanged();
    h.settle();
    await flush();
    expect(h.agent.calls).toHaveLength(3);
    expect(h.frames.at(-1)).toMatchObject({ type: "results", status: "ok", items: [{ candidateId: "c0" }] });
    expect(h.named("job_finished").at(-1)).toMatchObject({ cached: true });
  });

  it("an answer is reused for the same key: the remembered links show at the visit start and the settle does nothing; extra user tools never reuse a browser-only answer", async () => {
    const cache = createJobResumeCache<JobAnswer>({ clock: { now: () => 0 } });
    const h = harness({ resumeCache: cache });
    h.settle();
    h.agent.calls[0]!.answer(ok(["c0"]));
    await flush();
    // Back to the same page (a new visit epoch, same key): no second model call, no state frame after the visit's idle.
    h.go("/billing", 4);
    h.settle();
    expect(h.agent.calls).toHaveLength(1);
    expect(h.states().slice(-2)).toEqual(["idle", "results:ok:job2"]);
    expect(h.named("job_skipped").at(-1)).toEqual({ epoch: 4, reason: "fresh" });
    // Another catalog is another key: a quiet re-check.
    h.go("/billing", 5);
    h.settle(h.clock.t, catalog(CANDIDATES, "cat-v2"));
    expect(h.agent.calls).toHaveLength(2);
    expect(h.named("job_started").at(-1)).toMatchObject({ quiet: true });

    const toolsCache = createJobResumeCache<JobAnswer>({ clock: { now: () => 0 } });
    const t = harness({ resumeCache: toolsCache, profile: { fingerprint: "fp-1", toolsRevision: 2, hasUserTools: true } });
    t.settle();
    t.agent.calls[0]!.answer(ok(["c0"]), { optionalToolFailed: true });
    await flush();
    t.world.visit = { ...t.world.visit!, epoch: 4 } as ActiveVisit;
    t.scheduler.onVisitChanged();
    t.settle();
    expect(t.agent.calls).toHaveLength(2);
  });
});

describe("job scheduler: suggestions stick to their page (issue 18)", () => {
  const MIN = 60_000;
  const go = (h: ReturnType<typeof harness>, path: string, epoch: number): void => h.go(path, epoch);

  it("a page opened from Scout's links starts no job and publishes nothing for 15 min; onward navigation is a normal visit", async () => {
    const h = harness({ withResumeCache: true });
    h.settle();
    h.agent.calls[0]!.answer(ok(["c0"]));
    await flush();
    // The click: the core resolves the link to `${ORIGIN}/a`.
    expect(h.results.resolveLink({ coreInstanceId: CORE, visitEpoch: 3, jobId: "job1", candidateId: "c0" })).toEqual({ ok: true, href: `${ORIGIN}/a` });
    go(h, "/a#intro", 4);
    const before = h.frames.length;
    h.settle();
    await flush();
    expect(h.agent.calls).toHaveLength(1);
    expect(h.frames.slice(before)).toEqual([]);
    expect(h.named("job_skipped").at(-1)).toEqual({ epoch: 4, reason: "opened_by_scout" });
    // The user follows a link on that page in the same tab: an ordinary visit, with its job.
    go(h, "/b", 5);
    h.settle();
    expect(h.agent.calls).toHaveLength(2);
    h.agent.calls[1]!.answer(ok(["c1"]));
    await flush();
    // The opened page again 16 min after the click: a job as usual.
    h.clock.t += 16 * MIN;
    go(h, "/a", 6);
    h.settle();
    expect(h.agent.calls).toHaveLength(3);
    // Diagnostics stay scalar: no URL.
    expect(JSON.stringify(h.events)).not.toContain("://");
  });

  it("A → B for 5 min → A shows A's links at once and runs no job, its window counted from when A was left; after 16 min on B a quiet job runs", async () => {
    const h = harness({ withResumeCache: true });
    h.settle();
    h.agent.calls[0]!.answer(ok(["c2"]));
    await flush();
    // 12 min on A, then 5 min on B: 17 min since the answer, 5 since A was left.
    h.clock.t += 12 * MIN;
    go(h, "/b", 4);
    h.clock.t += 5 * MIN;
    go(h, "/billing", 5);
    expect(h.states().slice(-2)).toEqual(["idle", "results:ok:job2"]);
    expect(h.frames.at(-1)).toMatchObject({ type: "results", status: "ok", items: [{ candidateId: "c2" }] });
    expect(h.named("job_finished").at(-1)).toMatchObject({ restored: true, termination: "not_launched" });
    h.settle();
    await flush();
    expect(h.agent.calls).toHaveLength(1);
    expect(h.states().slice(-2)).toEqual(["idle", "results:ok:job2"]);
    // A restored answer's links resolve like any other.
    expect(h.results.resolveLink({ coreInstanceId: CORE, visitEpoch: 5, jobId: "job2", candidateId: "c2" })).toEqual({ ok: true, href: `${ORIGIN}/c` });
    // A → B for 16 min → A: the links at once, then a quiet job.
    go(h, "/b", 6);
    h.clock.t += 16 * MIN;
    go(h, "/billing", 7);
    h.settle();
    expect(h.agent.calls).toHaveLength(2);
    expect(h.named("job_started").at(-1)).toMatchObject({ quiet: true });
    expect(h.states().slice(-2)).toEqual(["idle", "results:ok:job3"]);
  });

  it("a page read for longer than the window keeps its fresh answer: A for 20 min → B → A shows A's links and runs no job", async () => {
    const h = harness({ withResumeCache: true });
    h.settle();
    h.agent.calls[0]!.answer(ok(["c2"]));
    await flush();
    h.clock.t += 20 * MIN;
    go(h, "/b", 4);
    h.settle();
    h.agent.calls[1]!.answer(ok(["c1"]));
    await flush();
    h.clock.t += MIN;
    go(h, "/billing", 5);
    h.settle();
    await flush();
    expect(h.agent.calls).toHaveLength(2);
    expect(h.states().slice(-2)).toEqual(["idle", "results:ok:job3"]);
    expect(h.frames.at(-1)).toMatchObject({ type: "results", status: "ok", items: [{ candidateId: "c2" }] });
  });

  it("the browser-context grant turned off forgets remembered links built from activity, and keeps those built without it", async () => {
    const h = harness({ withResumeCache: true });
    h.settle();
    h.agent.calls[0]!.answer(ok(["c0"]));
    await flush();
    // B's job saw no activity.
    h.world.grant = false;
    go(h, "/b", 4);
    h.settle();
    h.agent.calls[1]!.answer(ok(["c1"]));
    await flush();
    h.world.grant = true;
    go(h, "/c", 5);
    h.world.grant = false;
    h.scheduler.onGrantChanged(false);
    go(h, "/billing", 6);
    expect(h.named("job_finished").filter((f) => f.restored === true)).toHaveLength(0);
    go(h, "/b", 7);
    expect(h.frames.at(-1)).toMatchObject({ type: "results", status: "ok", items: [{ candidateId: "c1" }] });
  });

  it("issue capture withdrawn drops answers built from issue text, and keeps those built without it", async () => {
    const h = harness({ withResumeCache: true });
    h.settle();
    h.agent.calls[0]!.answer(ok(["c0"]));
    await flush();
    // B's job saw no activity.
    h.world.grant = false;
    go(h, "/b", 4);
    h.settle();
    h.agent.calls[1]!.answer(ok(["c1"]));
    await flush();
    h.world.grant = true;
    go(h, "/c", 5);
    h.world.capture = false;
    h.scheduler.onPermissionsChanged();
    go(h, "/billing", 6);
    h.settle();
    expect(h.agent.calls).toHaveLength(3);
    h.agent.calls[2]!.answer(ok(["c0"]));
    await flush();
    go(h, "/b", 7);
    h.settle();
    await flush();
    expect(h.agent.calls).toHaveLength(3);
    expect(h.frames.at(-1)).toMatchObject({ type: "results", status: "ok", items: [{ candidateId: "c1" }] });
  });

  it.each<[string, (h: ReturnType<typeof harness>, rev: { n: number }) => void]>([
    [
      "pause",
      (h) => {
        h.world.paused = true;
        h.scheduler.onPause();
        h.world.paused = false;
      },
    ],
    [
      "loss of the origin's permission",
      (h) => {
        h.world.permitted.delete(ORIGIN);
        h.world.permissionsRevision = 8;
        h.scheduler.onPermissionsChanged();
        h.world.permitted.add(ORIGIN);
        h.world.permissionsRevision = 9;
        h.scheduler.onPermissionsChanged();
      },
    ],
  ])("%s forgets the page's links and its fresh answer: the next visit shows nothing and runs a visible job", async (_name, change) => {
    const rev = { n: 0 };
    const h = harness({ withResumeCache: true, approvalRevision: () => rev.n });
    h.settle();
    h.agent.calls[0]!.answer(ok(["c0"]));
    await flush();
    go(h, "/b", 4);
    change(h, rev);
    go(h, "/billing", 5);
    expect(h.states().at(-1)).toBe("idle");
    h.settle();
    expect(h.agent.calls).toHaveLength(2);
    expect(h.states().slice(-2)).toEqual(["idle", "working:job2"]);
  });

  it("suggestions switched off forget the page's links: back on, the next visit shows nothing until its visible republish", async () => {
    const h = harness({ withResumeCache: true });
    h.settle();
    h.agent.calls[0]!.answer(ok(["c0"]));
    await flush();
    go(h, "/b", 4);
    h.scheduler.onDestinationsChanged([]);
    h.scheduler.onDestinationsChanged(["docs.stripe.com"]);
    go(h, "/billing", 5);
    expect(h.states().at(-1)).toBe("idle");
    h.settle();
    expect(h.states().slice(-4)).toEqual(["idle", "working:job2", "idle", "results:ok:job2"]);
  });

  it.each<[string, (h: ReturnType<typeof harness>, rev: { n: number }) => void]>([
    [
      "a revoked resource",
      // The store bumps its approval revision on a revoke; with no job running, the scheduler's hook has nothing to cancel.
      (h, rev) => {
        rev.n += 1;
        h.scheduler.onResourceRevoked("r1");
      },
    ],
    ["a profile change", (h) => h.scheduler.onProfileChanged("fp-2")],
  ])("%s keeps the page's links: the next visit shows them at once and re-checks quietly", async (_name, change) => {
    const rev = { n: 0 };
    const h = harness({ withResumeCache: true, approvalRevision: () => rev.n });
    h.settle();
    h.agent.calls[0]!.answer(ok(["c0"]));
    await flush();
    go(h, "/b", 4);
    change(h, rev);
    go(h, "/billing", 5);
    h.settle();
    expect(h.agent.calls).toHaveLength(2);
    expect(h.states().slice(-2)).toEqual(["idle", "results:ok:job2"]);
    expect(h.named("job_started").at(-1)).toMatchObject({ quiet: true });
    expect(h.named("job_finished").some((f) => f.cached === true)).toBe(false);
  });
});

describe("job scheduler: a page keeps its links while Scout re-checks quietly", () => {
  const MIN = 60_000;
  const NEWER: StoredActivity = { ...ISSUE, url: "https://linear.app/acme/issue/ENG-2", title: "Another issue", revision: 2 };
  const link = (visitEpoch: number, jobId: string, candidateId = "c0") => ({ coreInstanceId: CORE, visitEpoch, jobId, candidateId });

  /** A answered (c0, c1), then B, then back to A after `away` ms with `read` the activity by then. */
  async function returnToA(read: StoredActivity[] | null, away = MIN, overrides: Parameters<typeof harness>[0] = {}) {
    const h = harness({ withResumeCache: true, ...overrides });
    h.settle();
    h.agent.calls[0]!.answer(ok(["c0", "c1"]));
    await flush();
    h.go("/b", 4);
    if (read !== null) h.world.activity = read;
    h.clock.t += away;
    h.go("/billing", 5);
    return h;
  }

  it("A → B → A within 15 min, activity unchanged: A's links at its visit start, no state frame, no job", async () => {
    const h = await returnToA(null);
    const shownAt = h.frames.length;
    expect(h.states().slice(-2)).toEqual(["idle", "results:ok:job2"]);
    expect(h.frames.at(-1)).toMatchObject({ type: "results", status: "ok", visitEpoch: 5, items: [{ candidateId: "c0" }, { candidateId: "c1" }] });
    expect(h.results.resolveLink(link(5, "job2"))).toEqual({ ok: true, href: `${ORIGIN}/a` });
    h.settle();
    await flush();
    expect(h.agent.calls).toHaveLength(1);
    expect(h.frames.slice(shownAt)).toEqual([]);
    expect(h.named("job_skipped").at(-1)).toEqual({ epoch: 5, reason: "fresh" });
    expect(h.named("job_started")).toHaveLength(1);
  });

  it("A → read another page → A: the links at once, then a quiet job with no state frames, on the same snapshot rules", async () => {
    const h = await returnToA([NEWER, ISSUE]);
    const shownAt = h.frames.length;
    h.settle();
    expect(h.agent.calls).toHaveLength(2);
    expect(h.agent.calls[1]!.options.activity?.map((a) => a.title)).toEqual([NEWER.title, ISSUE.title]);
    expect(h.named("job_started").at(-1)).toMatchObject({ epoch: 5, quiet: true });
    expect(h.frames.slice(shownAt)).toEqual([]);
    // The remembered links stay clickable while it runs.
    expect(h.results.resolveLink(link(5, "job2"))).toEqual({ ok: true, href: `${ORIGIN}/a` });
  });

  it("a quiet ok with other picks replaces the links in place (no state frame); the old links are then stale, and the page remembers the new ones", async () => {
    const h = await returnToA([NEWER, ISSUE]);
    const shownAt = h.frames.length;
    h.settle();
    h.agent.calls[1]!.answer(ok(["c2"]));
    await flush();
    expect(h.states().slice(shownAt - 2)).toEqual(["idle", "results:ok:job2", "results:ok:job3"]);
    expect(h.frames.at(-1)).toMatchObject({ type: "results", status: "ok", jobId: "job3", items: [{ candidateId: "c2" }] });
    expect(h.results.resolveLink(link(5, "job2"))).toEqual({ ok: false, code: "stale_revision" });
    expect(h.results.resolveLink(link(5, "job3", "c2"))).toEqual({ ok: true, href: `${ORIGIN}/c` });
    expect(h.named("job_finished").at(-1)).toMatchObject({ status: "ok", quiet: true });
    expect(h.named("job_finished").at(-1)).not.toHaveProperty("kept");
    // Back again with the same inputs: the new links, at once, and no job.
    h.go("/b", 6);
    h.go("/billing", 7);
    h.settle();
    expect(h.agent.calls).toHaveLength(2);
    expect(h.frames.at(-1)).toMatchObject({ type: "results", visitEpoch: 7, items: [{ candidateId: "c2" }] });
  });

  it.each<[string, (h: ReturnType<typeof harness>) => void]>([
    ["an ok with the same picks (other reasons)", (h) => h.agent.calls[1]!.answer({ status: "ok", items: [{ id: "c0", reason: "new" }, { id: "c1", reason: "new" }] })],
    ["an empty", (h) => h.agent.calls[1]!.answer({ status: "empty" })],
    ["an error", (h) => h.agent.calls[1]!.answer({ status: "error", reason: "invalid_output" })],
    [
      "a cancel with no replacement left",
      (h) => {
        h.clock.t += 30_000;
        h.scheduler.onProfileChanged("fp-2");
      },
    ],
  ])("a quiet job ending in %s publishes nothing and the remembered links still resolve", async (_name, end) => {
    const h = await returnToA([NEWER, ISSUE]);
    const shownAt = h.frames.length;
    h.settle();
    end(h);
    await flush();
    expect(h.scheduler.running).toBeNull();
    expect(h.frames.slice(shownAt)).toEqual([]);
    expect(h.results.current()).toMatchObject({ jobId: "job2", items: [{ candidateId: "c0", reason: "fits c0" }, { candidateId: "c1" }] });
    expect(h.results.resolveLink(link(5, "job2"))).toEqual({ ok: true, href: `${ORIGIN}/a` });
    expect(h.named("job_finished").at(-1)).toMatchObject({ quiet: true, kept: true });
    // A late publish of the abandoned job is refused.
    expect(h.results.publish({ coreInstanceId: CORE, visitEpoch: 5, origin: ORIGIN, jobId: "job3", status: "empty" })).toEqual({ ok: false, code: "stale_job" });
  });

  it("a quiet job's ok or empty is fresh: the next return with the same inputs runs no job", async () => {
    const h = await returnToA([NEWER, ISSUE]);
    h.settle();
    h.agent.calls[1]!.answer({ status: "empty" });
    await flush();
    h.go("/b", 6);
    h.go("/billing", 7);
    h.settle();
    expect(h.agent.calls).toHaveLength(2);
    expect(h.frames.at(-1)).toMatchObject({ type: "results", visitEpoch: 7, items: [{ candidateId: "c0" }, { candidateId: "c1" }] });
    expect(h.named("job_skipped").at(-1)).toEqual({ epoch: 7, reason: "fresh" });
  });

  it("a quiet job superseded by new activity is replaced by another quiet job; a discard keeps the links", async () => {
    const h = await returnToA([NEWER, ISSUE]);
    const shownAt = h.frames.length;
    h.settle();
    h.world.activity = [{ ...NEWER, title: "Newest", revision: 3 }, NEWER, ISSUE];
    h.scheduler.onActivityAccepted(3);
    await flush();
    expect(h.agent.calls).toHaveLength(3);
    expect(h.named("job_started").at(-1)).toMatchObject({ replacement: true, quiet: true });
    h.world.grantRevision = 9; // moved unannounced: the answer is discarded
    h.agent.calls[2]!.answer(ok(["c3"]));
    await flush();
    expect(h.named("job_discarded").at(-1)).toMatchObject({ stage: "agent", why: "grant", quiet: true, kept: true });
    expect(h.frames.slice(shownAt)).toEqual([]);
    expect(h.results.resolveLink(link(5, "job2"))).toEqual({ ok: true, href: `${ORIGIN}/a` });
  });

  it("A left for 20 min: the remembered links show at once and a quiet job runs", async () => {
    const h = await returnToA(null, 20 * MIN);
    const shownAt = h.frames.length;
    expect(h.states().slice(-2)).toEqual(["idle", "results:ok:job2"]);
    h.settle();
    expect(h.agent.calls).toHaveLength(2);
    expect(h.named("job_started").at(-1)).toMatchObject({ quiet: true });
    expect(h.frames.slice(shownAt)).toEqual([]);
  });

  it("approvals that change while the first job runs (2026-10-10): on return the links show at once and a quiet job runs, no blank, no dots", async () => {
    const rev = { n: 1 };
    const h = harness({ withResumeCache: true, approvalRevision: () => rev.n });
    h.settle();
    // Discovery auto-approves a new agent-file version while the job runs.
    rev.n = 2;
    h.agent.calls[0]!.answer(ok(["c0"]));
    await flush();
    h.go("/b", 4);
    h.go("/billing", 5);
    const shownAt = h.frames.length;
    expect(h.states().slice(-2)).toEqual(["idle", "results:ok:job2"]);
    h.settle();
    expect(h.agent.calls).toHaveLength(2);
    expect(h.named("job_started").at(-1)).toMatchObject({ quiet: true });
    expect(h.frames.slice(shownAt)).toEqual([]);
  });

  it("capture withdrawn forgets only the links that saw activity", async () => {
    const h = harness({ withResumeCache: true });
    h.settle();
    h.agent.calls[0]!.answer(ok(["c0"]));
    await flush();
    h.world.grant = false;
    h.go("/b", 4);
    h.settle();
    h.agent.calls[1]!.answer(ok(["c1"]));
    await flush();
    h.go("/c", 5);
    h.world.capture = false;
    h.scheduler.onPermissionsChanged();
    h.go("/billing", 6);
    expect(h.states().at(-1)).toBe("idle");
    h.go("/b", 7);
    expect(h.states().slice(-2)).toEqual(["idle", "results:ok:job3"]);
    expect(h.frames.at(-1)).toMatchObject({ items: [{ candidateId: "c1" }] });
  });

  it("nothing is restored for a page Scout opened from its links, a host with suggestions off, or an origin not permitted", async () => {
    const h = harness({ withResumeCache: true });
    h.world.visit = { ...h.world.visit!, url: `${ORIGIN}/a` } as ActiveVisit;
    h.settle();
    h.agent.calls[0]!.answer(ok(["c1"]));
    await flush();
    h.go("/billing", 4);
    h.settle();
    h.agent.calls[1]!.answer(ok(["c0"]));
    await flush();
    // The click opens /a, which has remembered links of its own: nothing shown, no job, for 15 min.
    expect(h.results.resolveLink(link(4, "job2"))).toEqual({ ok: true, href: `${ORIGIN}/a` });
    h.go("/a", 5);
    const at = h.frames.length;
    h.settle();
    await flush();
    expect(h.frames.slice(at)).toEqual([]);
    expect(h.agent.calls).toHaveLength(2);
    expect(h.named("job_skipped").at(-1)).toEqual({ epoch: 5, reason: "opened_by_scout" });

    const off = await returnToA(null, MIN, { destinations: ["docs.stripe.com"] });
    off.go("/b", 6);
    off.scheduler.onDestinationsChanged([]);
    off.go("/billing", 7);
    expect(off.states().at(-1)).toBe("idle");

    const unpermitted = await returnToA(null);
    unpermitted.go("/b", 6);
    unpermitted.world.permitted.delete(ORIGIN);
    unpermitted.go("/billing", 7);
    expect(unpermitted.states().at(-1)).toBe("idle");
  });

  it("diagnostics stay scalar: no URL, title or reason", async () => {
    const h = await returnToA([NEWER, ISSUE]);
    h.settle();
    h.agent.calls[1]!.answer(ok(["c2"]));
    await flush();
    expect(h.named("job_finished").find((f) => f.restored === true)).toEqual({ status: "ok", termination: "not_launched", durationMs: 0, epoch: 5, restored: true });
    expect(JSON.stringify(h.events)).not.toContain("://");
    expect(JSON.stringify(h.events)).not.toContain("fits");
    expect(JSON.stringify(h.events)).not.toContain("Title");
  });
});
