import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  globalShortcut: {
    register: vi.fn(() => true),
    unregister: vi.fn(),
  },
}));

import type {
  ComputerUseApp,
  ForegroundLeaseAckResult,
  ForegroundLeaseAcquireOptions,
} from "./computer-daemon.js";
import {
  HybridCuaCoordinatorModule,
  type HybridDaemonControl,
  type HybridSkydiveControl,
} from "./hybrid-cua-coordinator.js";
import { EventBus, type ModuleContext } from "./modules.js";
import type { HostIpcStatusFromChild } from "./skydive/ipc-client.js";

function makeFakeContext(bus: EventBus): ModuleContext {
  const noopLog = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return {
    bus,
    log: noopLog as unknown as ModuleContext["log"],
    config: {} as ModuleContext["config"],
    get: () => {
      throw new Error("unexpected ctx.get");
    },
  };
}

class FakeDaemonControl implements HybridDaemonControl {
  apps: ComputerUseApp[] = [];
  browserOps = 0;
  readonly acquireCalls: ForegroundLeaseAcquireOptions[] = [];
  readonly acquireAsyncCalls: ForegroundLeaseAcquireOptions[] = [];
  readonly releaseCalls: Array<string | undefined> = [];
  stopAllCalls = 0;
  nextAck: ForegroundLeaseAckResult = {
    ok: true,
    lease: {
      active: true,
      holderId: "skydive:123:1",
      ownerKind: "skydive",
      mode: "drive",
      deferLocalUnifiedMemory: true,
      expiresAt: new Date(Date.now() + 15_000).toISOString(),
    },
  };

  computerUseApps(): readonly ComputerUseApp[] {
    return this.apps;
  }

  activeBrowserOps(): number {
    return this.browserOps;
  }

  acquireForegroundLease(options: ForegroundLeaseAcquireOptions): void {
    this.acquireCalls.push(options);
  }

  async acquireForegroundLeaseAsync(
    options: ForegroundLeaseAcquireOptions,
  ): Promise<ForegroundLeaseAckResult> {
    this.acquireAsyncCalls.push(options);
    return this.nextAck;
  }

  releaseForegroundLease(holderId?: string): void {
    this.releaseCalls.push(holderId);
  }

  stopAllComputerUse(): void {
    this.stopAllCalls += 1;
  }
}

class FakeSkydiveControl implements HybridSkydiveControl {
  running = false;
  pid: number | undefined = 4242;
  status: HostIpcStatusFromChild | undefined;
  readonly rpcCalls: Array<{
    method: string;
    params: Record<string, unknown>;
    timeoutMs?: number;
  }> = [];
  readonly stopCalls: Array<
    { origin?: "skydive" | "desktop_brake"; reason?: string } | undefined
  > = [];

  readonly #statusListeners = new Set<
    (snapshot: {
      running: boolean;
      childPid: number | undefined;
      status: HostIpcStatusFromChild | undefined;
    }) => void
  >();
  readonly #hybridListeners = new Set<(event: string, data: unknown) => void>();

  isRunning(): boolean {
    return this.running;
  }

  childPid(): number | undefined {
    return this.pid;
  }

  rawChildStatus(): HostIpcStatusFromChild | undefined {
    return this.status;
  }

  onRawStatus(
    listener: (snapshot: {
      readonly running: boolean;
      readonly childPid: number | undefined;
      readonly status: HostIpcStatusFromChild | undefined;
    }) => void,
  ): () => void {
    this.#statusListeners.add(listener);
    return () => {
      this.#statusListeners.delete(listener);
    };
  }

  onHybridEvent(listener: (event: string, data: unknown) => void): () => void {
    this.#hybridListeners.add(listener);
    return () => {
      this.#hybridListeners.delete(listener);
    };
  }

  async callHybridRpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    this.rpcCalls.push({ method, params, timeoutMs });
    return { ok: true };
  }

  async stopSession(options?: {
    readonly origin?: "skydive" | "desktop_brake";
    readonly reason?: string;
  }): Promise<unknown> {
    this.stopCalls.push(options);
    return { ok: true };
  }

  emitStatus(
    running: boolean,
    status: HostIpcStatusFromChild | undefined,
    pid = this.pid,
  ): void {
    this.running = running;
    this.pid = pid;
    this.status = status;
    for (const cb of this.#statusListeners) {
      cb({ running, childPid: pid, status });
    }
  }

  emitHybridEvent(event: string, data: unknown): void {
    for (const cb of this.#hybridListeners) {
      cb(event, data);
    }
  }
}

const V2_FEATURES = [
  "oob_control_v1",
  "client_hello_v1",
  "global_brake_v1",
  "foreground_lease_barrier_v1",
  "background_state_v1",
] as const;

afterEach(() => {
  vi.useRealTimers();
});

describe("HybridCuaCoordinatorModule (WHI-2018)", () => {
  it("acquires lease on drive thinking/working, renews every heartbeat, re-acquires on daemon restart, and releases with explicit holderId on idle/guide/exit", async () => {
    vi.useFakeTimers();
    const bus = new EventBus();
    const daemon = new FakeDaemonControl();
    const skydive = new FakeSkydiveControl();
    const coordinator = new HybridCuaCoordinatorModule({
      platform: "darwin",
      leaseTtlMs: 15_000,
      heartbeatMs: 5_000,
      backgroundSyncDebounceMs: 0,
      daemon,
      skydive,
    });
    await coordinator.start(makeFakeContext(bus));

    try {
      // Transition into drive/working -> acquire lease + send host.client_hello
      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES],
        mode: "drive",
        buddyState: "working",
        state: "working",
        enabled: true,
        companionConnected: true,
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(daemon.acquireCalls).toHaveLength(1);
      expect(daemon.acquireCalls[0]).toMatchObject({
        holderId: "skydive:4242:1",
        ownerKind: "skydive",
        mode: "drive",
        ttlMs: 15_000,
        deferLocalUnifiedMemory: true,
      });

      const helloCalls = skydive.rpcCalls.filter(
        (c) => c.method === "host.client_hello",
      );
      expect(helloCalls).toHaveLength(1);
      expect(helloCalls[0]!.params).toMatchObject({
        protocolVersion: 2,
      });
      expect(helloCalls[0]!.params.features).toContain(
        "foreground_lease_barrier_v1",
      );
      expect(helloCalls[0]!.params.features).not.toContain("handoff_v1");
      expect(helloCalls[0]!.params.features).not.toContain(
        "delegate_background_v1",
      );

      // Heartbeat at 5s renews with the same holderId
      await vi.advanceTimersByTimeAsync(5_000);
      expect(daemon.acquireCalls).toHaveLength(2);
      expect(daemon.acquireCalls[1]!.holderId).toBe("skydive:4242:1");

      // Daemon restart (`runtime.state: "ready"`) re-acquires the active lease immediately
      bus.emit("runtime.state", "ready");
      expect(daemon.acquireCalls).toHaveLength(3);
      expect(daemon.acquireCalls[2]!.holderId).toBe("skydive:4242:1");

      // Transition to guide mode -> releases lease with explicit holderId (never undefined)
      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES],
        mode: "guide",
        buddyState: "working",
        state: "working",
        enabled: true,
        companionConnected: true,
      });
      expect(daemon.releaseCalls).toEqual(["skydive:4242:1"]);

      // Transition back to drive/thinking -> new generation holderId
      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES],
        mode: "drive",
        buddyState: "thinking",
        state: "idle",
        enabled: true,
        companionConnected: true,
      });
      expect(daemon.acquireCalls.at(-1)!.holderId).toBe("skydive:4242:2");

      // Child exit releases the second generation holderId
      skydive.emitStatus(false, undefined, undefined);
      expect(daemon.releaseCalls).toEqual(["skydive:4242:1", "skydive:4242:2"]);
    } finally {
      await coordinator.stop("quit");
    }
  });

  it("handles event.request_foreground_lease fail-closed outside drive mode, bounds idle barrier leases to a single TTL without heartbeat, and forwards daemon denials", async () => {
    vi.useFakeTimers();
    const bus = new EventBus();
    const daemon = new FakeDaemonControl();
    const skydive = new FakeSkydiveControl();
    const coordinator = new HybridCuaCoordinatorModule({
      platform: "linux",
      leaseTtlMs: 15_000,
      heartbeatMs: 5_000,
      backgroundSyncDebounceMs: 0,
      daemon,
      skydive,
    });
    await coordinator.start(makeFakeContext(bus));

    try {
      // Guide mode or disabled/disconnected must fail closed without touching daemon
      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES],
        mode: "guide",
        buddyState: "idle",
        state: "idle",
        enabled: true,
        companionConnected: true,
      });
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent("event.request_foreground_lease", {
        requestId: "lease_guide_denied",
        mode: "drive",
        reason: "click 100 100",
        timestampMs: Date.now(),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(daemon.acquireAsyncCalls).toHaveLength(0);
      expect(
        skydive.rpcCalls.find(
          (c) => c.method === "host.resolve_foreground_lease",
        )?.params,
      ).toEqual({
        requestId: "lease_guide_denied",
        granted: false,
        error: "not_in_drive_mode",
      });

      // Explicit non-drive record.mode while status is drive must also fail closed
      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES],
        mode: "drive",
        buddyState: "idle",
        state: "idle",
        enabled: true,
        companionConnected: true,
      });
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent("event.request_foreground_lease", {
        requestId: "lease_req_guide_mode",
        mode: "guide",
        reason: "click 100 100",
        timestampMs: Date.now(),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(daemon.acquireAsyncCalls).toHaveLength(0);
      expect(
        skydive.rpcCalls.find(
          (c) => c.method === "host.resolve_foreground_lease",
        )?.params,
      ).toEqual({
        requestId: "lease_req_guide_mode",
        granted: false,
        error: "not_in_drive_mode",
      });

      // Granted barrier lease while drive+idle: does NOT start 5s heartbeat,
      // survives an unrelated drive+idle status push, and auto-expires after 15s
      daemon.nextAck = {
        ok: true,
        lease: {
          active: true,
          holderId: "skydive:4242:1",
          ownerKind: "skydive",
          mode: "drive",
          deferLocalUnifiedMemory: false,
          expiresAt: new Date(Date.now() + 15_000).toISOString(),
        },
      };
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent("event.request_foreground_lease", {
        requestId: "lease_req_1",
        mode: "drive",
        reason: "click 100 100",
        timestampMs: Date.now(),
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(daemon.acquireAsyncCalls).toHaveLength(1);
      expect(daemon.acquireAsyncCalls[0]!.deferLocalUnifiedMemory).toBe(false);
      expect(
        skydive.rpcCalls.find(
          (c) => c.method === "host.resolve_foreground_lease",
        )?.params,
      ).toMatchObject({
        requestId: "lease_req_1",
        granted: true,
        holderId: "skydive:4242:1",
      });

      // Unrelated drive+idle status event must not immediately revoke the barrier lease
      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES],
        mode: "drive",
        buddyState: "idle",
        state: "idle",
        enabled: true,
        companionConnected: true,
      });
      expect(daemon.releaseCalls).toHaveLength(0);

      // Advance 10s (past 2 heartbeat intervals): zero heartbeat renewals for idle barrier
      await vi.advanceTimersByTimeAsync(10_000);
      expect(daemon.acquireCalls).toHaveLength(0);
      expect(daemon.releaseCalls).toHaveLength(0);

      // Advance remaining 5s: single TTL expires and releases exact holderId
      await vi.advanceTimersByTimeAsync(5_000);
      expect(daemon.releaseCalls).toEqual(["skydive:4242:1"]);

      // Promoting a barrier lease to drive+working near TTL expiry (t=12s) must
      // immediately renew the lease in the daemon so there is no gap before the
      // first 5s heartbeat fires.
      daemon.nextAck = {
        ok: true,
        lease: {
          active: true,
          holderId: "skydive:4242:2",
          ownerKind: "skydive",
          mode: "drive",
          deferLocalUnifiedMemory: false,
          expiresAt: new Date(Date.now() + 15_000).toISOString(),
        },
      };
      skydive.emitHybridEvent("event.request_foreground_lease", {
        requestId: "lease_req_promote",
        mode: "drive",
        reason: "click 150 150",
        timestampMs: Date.now(),
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(daemon.acquireCalls).toHaveLength(0);
      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES],
        mode: "drive",
        buddyState: "working",
        state: "working",
        enabled: true,
        companionConnected: true,
      });
      expect(daemon.acquireCalls).toHaveLength(1);
      expect(daemon.acquireCalls[0]!.holderId).toBe("skydive:4242:2");
      // Returning to idle releases the promoted active lease immediately.
      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES],
        mode: "drive",
        buddyState: "idle",
        state: "idle",
        enabled: true,
        companionConnected: true,
      });
      expect(daemon.releaseCalls).toEqual(["skydive:4242:1", "skydive:4242:2"]);

      // Denied lease request propagates granted: false and releases the rolled-back holderId
      daemon.nextAck = { ok: false, error: "lease_busy" };
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent("event.request_foreground_lease", {
        requestId: "lease_req_2",
        mode: "drive",
        reason: "click 200 200",
        timestampMs: Date.now(),
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(
        skydive.rpcCalls.find(
          (c) => c.method === "host.resolve_foreground_lease",
        )?.params,
      ).toMatchObject({
        requestId: "lease_req_2",
        granted: false,
        error: "lease_busy",
      });
      expect(daemon.releaseCalls).toEqual([
        "skydive:4242:1",
        "skydive:4242:2",
        "skydive:4242:3",
      ]);
    } finally {
      await coordinator.stop("quit");
    }
  });

  it("enforces bidirectional global brake without feedback loops and registers fallback brake shortcut when idle or legacy v0.3.5", async () => {
    const bus = new EventBus();
    const daemon = new FakeDaemonControl();
    const skydive = new FakeSkydiveControl();
    const registered = new Map<string, () => void>();
    const coordinator = new HybridCuaCoordinatorModule({
      backgroundSyncDebounceMs: 0,
      registerShortcut: (acc, cb) => {
        registered.set(acc, cb);
        return true;
      },
      unregisterShortcut: (acc) => {
        registered.delete(acc);
      },
      daemon,
      skydive,
    });
    await coordinator.start(makeFakeContext(bus));

    try {
      // Background browser op starts while Skydive is stopped -> fallback shortcut registers
      daemon.browserOps = 1;
      bus.emit("computer_use.browser_changed", 1);
      expect(registered.size).toBe(1);

      // Skydive v2 becomes active in drive mode -> fallback shortcut unregisters (Skydive handles Esc-Esc)
      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES],
        mode: "drive",
        buddyState: "working",
        state: "working",
        enabled: true,
        companionConnected: true,
      });
      expect(registered.size).toBe(0);

      // Skydive emits event.global_brake -> stops daemon, does NOT call stopSession back
      skydive.emitHybridEvent("event.global_brake", {
        reason: "double_escape",
        origin: "skydive",
        timestampMs: Date.now(),
        activeHandoffIds: [],
      });
      expect(daemon.stopAllCalls).toBe(1);
      expect(skydive.stopCalls).toHaveLength(0);

      // Echoed origin === "desktop_brake" is ignored (zero loop)
      skydive.emitHybridEvent("event.global_brake", {
        reason: "user_stop",
        origin: "desktop_brake",
        timestampMs: Date.now(),
        activeHandoffIds: [],
      });
      expect(daemon.stopAllCalls).toBe(1);

      // Desktop UI triggers global brake -> stops daemon + calls stopSession({ origin: "desktop_brake" })
      await coordinator.triggerDesktopGlobalBrake();
      expect(daemon.stopAllCalls).toBe(2);
      expect(skydive.stopCalls).toEqual([
        { origin: "desktop_brake", reason: "desktop_global_brake" },
      ]);

      // Legacy v0.3.5 Skydive (protocolVersion 1, no features) -> fail-closed:
      // never sends host.client_hello or host.update_background_state, and keeps fallback brake registered
      skydive.rpcCalls.length = 0;
      skydive.emitStatus(true, {
        mode: "drive",
        buddyState: "working",
        state: "working",
        enabled: true,
        companionConnected: true,
      });
      daemon.apps = [
        {
          bundleId: "com.apple.Notes",
          appName: "Notes",
          pid: 101,
          windowIds: [1],
        },
      ];
      bus.emit("computer_use.changed", daemon.apps);
      await new Promise((r) => setTimeout(r, 10));

      expect(registered.size).toBe(1);
      expect(skydive.rpcCalls).toHaveLength(0);
    } finally {
      await coordinator.stop("quit");
    }
  });

  it("syncs combined CUA app + browser activeCount to Skydive v2", async () => {
    const bus = new EventBus();
    const daemon = new FakeDaemonControl();
    const skydive = new FakeSkydiveControl();
    const coordinator = new HybridCuaCoordinatorModule({
      backgroundSyncDebounceMs: 0,
      daemon,
      skydive,
    });
    await coordinator.start(makeFakeContext(bus));

    try {
      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES],
        mode: "drive",
        buddyState: "idle",
        state: "idle",
        enabled: true,
        companionConnected: true,
      });

      daemon.apps = [
        {
          bundleId: "com.apple.Notes",
          appName: "Notes",
          pid: 101,
          windowIds: [1],
        },
      ];
      daemon.browserOps = 2;
      bus.emit("computer_use.changed", daemon.apps);
      await new Promise((r) => setTimeout(r, 10));

      const bgCalls = skydive.rpcCalls.filter(
        (c) => c.method === "host.update_background_state",
      );
      expect(bgCalls.at(-1)?.params).toEqual({
        activeCount: 3,
        summary: "Notes · Browser (2)",
      });

      // Registering delegation, external brake, and background state contributor hooks
      skydive.rpcCalls.length = 0;
      const onDelegate = vi.fn();
      const throwingDelegate = vi.fn(() => {
        throw new Error("sync boom");
      });
      const onExternalBrake = vi.fn();
      const offDel1 = coordinator.registerDelegationHandler(throwingDelegate);
      const offDel2 = coordinator.registerDelegationHandler(onDelegate);
      const offBrake =
        coordinator.registerExternalBrakeHandler(onExternalBrake);
      const offBg = coordinator.registerBackgroundStateContributor(() => ({
        activeTaskCount: 4,
        awaitingApprovalCount: 1,
        summary: "Skydive Background",
        tasks: [
          {
            handoffId: "h_1",
            status: "awaiting_approval",
            summary: "Check flight",
          },
        ],
      }));

      const helloWithDel = skydive.rpcCalls.find(
        (c) => c.method === "host.client_hello",
      );
      expect(helloWithDel?.params.features).toContain("delegate_background_v1");

      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES, "delegate_background_v1"],
        mode: "drive",
        buddyState: "idle",
        state: "idle",
        enabled: true,
        companionConnected: true,
      });
      skydive.emitHybridEvent("event.delegate_background_task", {
        requestId: "del_1",
        tier: "browser",
      });
      expect(throwingDelegate).toHaveBeenCalledOnce();
      expect(onDelegate).toHaveBeenCalledOnce();

      coordinator.requestBackgroundStateSync(true);
      await new Promise((r) => setTimeout(r, 10));
      const mergedBg = skydive.rpcCalls
        .filter((c) => c.method === "host.update_background_state")
        .at(-1);
      expect(mergedBg?.params).toMatchObject({
        activeCount: 4,
        awaitingApprovalCount: 1,
        tasks: [
          {
            handoffId: "h_1",
            status: "awaiting_approval",
            summary: "Check flight",
          },
        ],
      });

      await coordinator.triggerDesktopGlobalBrake();
      expect(onExternalBrake).toHaveBeenCalledOnce();

      // Unregistering withdraws delegate_background_v1
      skydive.rpcCalls.length = 0;
      offDel1();
      offDel2();
      offBrake();
      offBg();
      const helloWithoutDel = skydive.rpcCalls.find(
        (c) => c.method === "host.client_hello",
      );
      expect(helloWithoutDel?.params.features).not.toContain(
        "delegate_background_v1",
      );
    } finally {
      await coordinator.stop("quit");
    }
  });

  it("releases rolled-back and stale-ACK holderIds in daemon, flushes activeCount=0 immediately, and uses non-reserved Windows fallback shortcut", async () => {
    vi.useFakeTimers();
    const bus = new EventBus();
    const daemon = new FakeDaemonControl();
    const skydive = new FakeSkydiveControl();
    const registered: string[] = [];
    const ctx = makeFakeContext(bus);

    let resolvePendingAck!: (res: ForegroundLeaseAckResult) => void;
    let holdNextAck = false;
    const origAcquireAsync = daemon.acquireForegroundLeaseAsync.bind(daemon);
    daemon.acquireForegroundLeaseAsync = async (opts) => {
      if (holdNextAck) {
        holdNextAck = false;
        daemon.acquireAsyncCalls.push(opts);
        return await new Promise<ForegroundLeaseAckResult>((resolve) => {
          resolvePendingAck = resolve;
        });
      }
      return await origAcquireAsync(opts);
    };

    const coordinator = new HybridCuaCoordinatorModule({
      platform: "win32",
      leaseTtlMs: 15_000,
      heartbeatMs: 5_000,
      backgroundSyncDebounceMs: 80,
      registerShortcut: (acc) => {
        registered.push(acc);
        return false; // Verify warning is logged when registration returns false
      },
      daemon,
      skydive,
    });
    await coordinator.start(ctx);

    try {
      // Windows must use non-reserved Control+Alt+Shift+Escape (never Ctrl+Shift+Esc)
      daemon.browserOps = 1;
      bus.emit("computer_use.browser_changed", 1);
      expect(registered).toEqual(["Control+Alt+Shift+Escape"]);
      expect(ctx.log.warn).toHaveBeenCalledWith(
        "hybrid_cua.fallback_brake_register_failed",
        expect.objectContaining({ accelerator: "Control+Alt+Shift+Escape" }),
      );

      // Connect Skydive v2 (drive + idle)
      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES],
        mode: "drive",
        buddyState: "idle",
        state: "idle",
        enabled: true,
        companionConnected: true,
      });

      // Dropping activeCount -> 0 flushes host.update_background_state immediately without waiting 80ms debounce
      await vi.advanceTimersByTimeAsync(100);
      skydive.rpcCalls.length = 0;
      daemon.browserOps = 0;
      bus.emit("computer_use.browser_changed", 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(
        skydive.rpcCalls.find(
          (c) => c.method === "host.update_background_state",
        )?.params,
      ).toEqual({ activeCount: 0 });

      // Failed initial acquireForegroundLeaseAsync rolls back holderId AND
      // sends an explicit daemon release so a late stdin acquire cannot cause
      // a 15s self-lockout on generation 2.
      daemon.nextAck = { ok: false, error: "lease_ack_timeout" };
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent("event.request_foreground_lease", {
        requestId: "lease_fail_1",
        mode: "drive",
        reason: "click 10 10",
        timestampMs: Date.now(),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(daemon.releaseCalls).toEqual(["skydive:4242:1"]);
      expect(
        skydive.rpcCalls.find(
          (c) => c.method === "host.resolve_foreground_lease",
        )?.params,
      ).toMatchObject({
        requestId: "lease_fail_1",
        granted: false,
        error: "lease_ack_timeout",
      });

      // Stale ACK arriving after concurrent global brake must release holderId
      // in daemon, reply granted: false ("lease_revoked"), and NOT start heartbeat.
      holdNextAck = true;
      skydive.rpcCalls.length = 0;
      daemon.releaseCalls.length = 0;
      skydive.emitHybridEvent("event.request_foreground_lease", {
        requestId: "lease_race_1",
        mode: "drive",
        reason: "click 20 20",
        timestampMs: Date.now(),
      });
      skydive.emitHybridEvent("event.global_brake", {
        reason: "double_escape",
        origin: "skydive",
        timestampMs: Date.now(),
        activeHandoffIds: [],
      });
      resolvePendingAck({
        ok: true,
        lease: {
          active: true,
          holderId: "skydive:4242:2",
          ownerKind: "skydive",
          mode: "drive",
          deferLocalUnifiedMemory: false,
          expiresAt: new Date(Date.now() + 15_000).toISOString(),
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(daemon.releaseCalls).toEqual(["skydive:4242:2", "skydive:4242:2"]);
      expect(
        skydive.rpcCalls.find(
          (c) => c.method === "host.resolve_foreground_lease",
        )?.params,
      ).toEqual({
        requestId: "lease_race_1",
        granted: false,
        error: "lease_revoked",
      });
      const heartbeatsBefore = daemon.acquireCalls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(daemon.acquireCalls.length).toBe(heartbeatsBefore);

      // A timed-out initial barrier ACK settling AFTER drive+working promoted
      // the same holderId must NOT release the promoted active lease or stop
      // its 5s heartbeat.
      holdNextAck = true;
      skydive.rpcCalls.length = 0;
      daemon.releaseCalls.length = 0;
      skydive.emitHybridEvent("event.request_foreground_lease", {
        requestId: "lease_promote_race_1",
        mode: "drive",
        reason: "click 30 30",
        timestampMs: Date.now(),
      });
      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES],
        mode: "drive",
        buddyState: "working",
        state: "working",
        enabled: true,
        companionConnected: true,
      });
      const acquiresAfterPromote = daemon.acquireCalls.length;
      resolvePendingAck({ ok: false, error: "lease_ack_timeout" });
      await vi.advanceTimersByTimeAsync(0);
      expect(daemon.releaseCalls).toHaveLength(0);
      // 5s heartbeat continues renewing the promoted active lease
      await vi.advanceTimersByTimeAsync(5_000);
      expect(daemon.acquireCalls.length).toBe(acquiresAfterPromote + 1);
      expect(daemon.acquireCalls.at(-1)!.holderId).toBe("skydive:4242:3");
    } finally {
      await coordinator.stop("quit");
    }
  });

  it("releases held idle barrier leases immediately on CUA or stuck_fallback delegation without disturbing active drive or explicit background browser delegations", async () => {
    vi.useFakeTimers();
    const bus = new EventBus();
    const daemon = new FakeDaemonControl();
    const skydive = new FakeSkydiveControl();
    const coordinator = new HybridCuaCoordinatorModule({
      leaseTtlMs: 15_000,
      heartbeatMs: 5_000,
      backgroundSyncDebounceMs: 0,
      daemon,
      skydive,
    });
    await coordinator.start(makeFakeContext(bus));

    try {
      const releaseCountAtHandlerCall: number[] = [];
      const offDel = coordinator.registerDelegationHandler(() => {
        releaseCountAtHandlerCall.push(daemon.releaseCalls.length);
      });

      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES, "delegate_background_v1"],
        mode: "drive",
        buddyState: "idle",
        state: "idle",
        enabled: true,
        companionConnected: true,
      });

      // 1. Acquire a barrier lease in drive+idle; explicit_background + browser
      // must NOT release the barrier lease.
      daemon.nextAck = {
        ok: true,
        lease: {
          active: true,
          holderId: "skydive:4242:1",
          ownerKind: "skydive",
          mode: "drive",
          deferLocalUnifiedMemory: true,
          expiresAt: new Date(Date.now() + 15_000).toISOString(),
        },
      };
      skydive.emitHybridEvent("event.request_foreground_lease", {
        requestId: "lease_bg_1",
        mode: "drive",
        reason: "click 10 10",
        timestampMs: Date.now(),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(daemon.releaseCalls).toEqual([]);

      skydive.emitHybridEvent("event.delegate_background_task", {
        requestId: "del_bg_browser",
        tier: "browser",
        packet: {
          schemaVersion: 1,
          handoffId: "ho_bg_browser",
          originEngine: "skydive",
          handoffDepth: 1,
          handoffReason: "explicit_background",
          goal: "Research flights",
          createdAtMs: Date.now(),
        },
      });
      expect(daemon.releaseCalls).toEqual([]);
      expect(releaseCountAtHandlerCall.at(-1)).toBe(0);

      // 1b. Malformed, depth>1, and non-skydive delegations must NOT release a
      // held barrier lease.
      skydive.emitHybridEvent("event.delegate_background_task", {
        requestId: "del_no_packet",
        tier: "cua",
      });
      skydive.emitHybridEvent("event.delegate_background_task", {
        requestId: "del_depth_2",
        tier: "cua",
        packet: {
          schemaVersion: 1,
          handoffId: "ho_depth_2",
          originEngine: "skydive",
          handoffDepth: 2,
          handoffReason: "stuck_fallback",
          goal: "Should be rejected by bridge",
          createdAtMs: Date.now(),
        },
      });
      skydive.emitHybridEvent("event.delegate_background_task", {
        requestId: "del_wrong_origin",
        tier: "cua",
        packet: {
          schemaVersion: 1,
          handoffId: "ho_wrong_origin",
          originEngine: "linger_cua",
          handoffDepth: 1,
          handoffReason: "stuck_fallback",
          goal: "Non-skydive origin",
          createdAtMs: Date.now(),
        },
      });
      expect(daemon.releaseCalls).toEqual([]);

      // 2. Delegating tier === "cua" while drive+idle MUST release the held
      // barrier lease synchronously BEFORE invoking the delegation handler.
      skydive.emitHybridEvent("event.delegate_background_task", {
        requestId: "del_cua_1",
        tier: "cua",
        packet: {
          schemaVersion: 1,
          handoffId: "ho_cua_1",
          originEngine: "skydive",
          handoffDepth: 1,
          handoffReason: "explicit_background",
          goal: "Export Notes",
          createdAtMs: Date.now(),
        },
      });
      expect(daemon.releaseCalls).toEqual(["skydive:4242:1"]);
      expect(releaseCountAtHandlerCall.at(-1)).toBe(1);

      // 3. Acquire a second barrier lease in drive+idle; delegating
      // handoffReason === "stuck_fallback" (even with tier: "browser") MUST
      // release the barrier lease synchronously BEFORE invoking the handler.
      daemon.nextAck = {
        ok: true,
        lease: {
          active: true,
          holderId: "skydive:4242:2",
          ownerKind: "skydive",
          mode: "drive",
          deferLocalUnifiedMemory: true,
          expiresAt: new Date(Date.now() + 15_000).toISOString(),
        },
      };
      skydive.emitHybridEvent("event.request_foreground_lease", {
        requestId: "lease_sf_2",
        mode: "drive",
        reason: "click 20 20",
        timestampMs: Date.now(),
      });
      await vi.advanceTimersByTimeAsync(0);

      skydive.emitHybridEvent("event.delegate_background_task", {
        requestId: "del_sf_browser",
        tier: "browser",
        packet: {
          schemaVersion: 1,
          handoffId: "ho_sf_browser",
          originEngine: "skydive",
          handoffDepth: 1,
          handoffReason: "stuck_fallback",
          stuckSignal: "action_cycle",
          goal: "Finish checkout on example.com",
          createdAtMs: Date.now(),
        },
      });
      expect(daemon.releaseCalls).toEqual(["skydive:4242:1", "skydive:4242:2"]);
      expect(releaseCountAtHandlerCall.at(-1)).toBe(2);

      // 4. While Skydive is actively driving (drive+working), delegating
      // tier: "cua" or stuck_fallback must NOT drop Skydive's active lease.
      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES, "delegate_background_v1"],
        mode: "drive",
        buddyState: "working",
        state: "working",
        enabled: true,
        companionConnected: true,
      });
      const releasesBeforeWorkingDel = daemon.releaseCalls.length;
      skydive.emitHybridEvent("event.delegate_background_task", {
        requestId: "del_while_working",
        tier: "cua",
        packet: {
          schemaVersion: 1,
          handoffId: "ho_working",
          originEngine: "skydive",
          handoffDepth: 1,
          handoffReason: "stuck_fallback",
          goal: "Should not release active drive lease",
          createdAtMs: Date.now(),
        },
      });
      expect(daemon.releaseCalls).toHaveLength(releasesBeforeWorkingDel);

      // 5. Return to idle and test an in-flight barrier lease ACK settling
      // AFTER stuck_fallback delegation releases the minted holderId: the
      // coordinator must revoke the stale ACK, release the exact holderId, and
      // not arm a lingering barrier expiry timer.
      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES, "delegate_background_v1"],
        mode: "drive",
        buddyState: "idle",
        state: "idle",
        enabled: true,
        companionConnected: true,
      });
      let resolveInFlightAck!: (res: ForegroundLeaseAckResult) => void;
      const origAcquireAsync = daemon.acquireForegroundLeaseAsync.bind(daemon);
      daemon.acquireForegroundLeaseAsync = async (opts) => {
        daemon.acquireAsyncCalls.push(opts);
        return await new Promise<ForegroundLeaseAckResult>((resolve) => {
          resolveInFlightAck = resolve;
        });
      };
      skydive.rpcCalls.length = 0;
      daemon.releaseCalls.length = 0;

      skydive.emitHybridEvent("event.request_foreground_lease", {
        requestId: "lease_inflight_sf",
        mode: "drive",
        reason: "click 30 30",
        timestampMs: Date.now(),
      });
      skydive.emitHybridEvent("event.delegate_background_task", {
        requestId: "del_sf_inflight",
        tier: "cua",
        packet: {
          schemaVersion: 1,
          handoffId: "ho_sf_inflight",
          originEngine: "skydive",
          handoffDepth: 1,
          handoffReason: "stuck_fallback",
          stuckSignal: "slow_stuck",
          goal: "Continue live app workflow",
          createdAtMs: Date.now(),
        },
      });
      expect(daemon.releaseCalls).toEqual(["skydive:4242:4"]);

      resolveInFlightAck({
        ok: true,
        lease: {
          active: true,
          holderId: "skydive:4242:4",
          ownerKind: "skydive",
          mode: "drive",
          deferLocalUnifiedMemory: true,
          expiresAt: new Date(Date.now() + 15_000).toISOString(),
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(daemon.releaseCalls).toEqual(["skydive:4242:4", "skydive:4242:4"]);
      expect(
        skydive.rpcCalls.find(
          (c) => c.method === "host.resolve_foreground_lease",
        )?.params,
      ).toEqual({
        requestId: "lease_inflight_sf",
        granted: false,
        error: "lease_revoked",
      });
      // Advancing past barrier TTL triggers no extra release (no timer armed).
      await vi.advanceTimersByTimeAsync(20_000);
      expect(daemon.releaseCalls).toEqual(["skydive:4242:4", "skydive:4242:4"]);
      daemon.acquireForegroundLeaseAsync = origAcquireAsync;

      offDel();
    } finally {
      await coordinator.stop("quit");
    }
  });
});
