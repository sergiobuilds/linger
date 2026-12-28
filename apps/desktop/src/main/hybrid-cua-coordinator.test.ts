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
  "delegate_background_v1",
  "background_state_v1",
  "handoff_v1",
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
      // Transition into drive/working -> acquire lease + send host.client_hello (without delegate_background_v1 since no handler registered)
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

      expect(daemon.acquireAsyncCalls).toHaveLength(1);
      expect(daemon.acquireAsyncCalls[0]).toMatchObject({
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
      expect(helloCalls[0]!.params.features).not.toContain(
        "delegate_background_v1",
      );

      // Heartbeat at 5s renews with the same holderId
      await vi.advanceTimersByTimeAsync(5_000);
      expect(daemon.acquireCalls).toHaveLength(1);
      expect(daemon.acquireCalls[0]!.holderId).toBe("skydive:4242:1");

      // Daemon restart (`runtime.state: "ready"`) re-acquires the active lease immediately
      bus.emit("runtime.state", "ready");
      expect(daemon.acquireCalls).toHaveLength(2);
      expect(daemon.acquireCalls[1]!.holderId).toBe("skydive:4242:1");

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
      expect(coordinator.snapshot().leaseActive).toBe(false);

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
      expect(coordinator.snapshot().leaseHolderId).toBe("skydive:4242:2");

      // Child exit releases the second generation holderId
      skydive.emitStatus(false, undefined, undefined);
      expect(daemon.releaseCalls).toEqual(["skydive:4242:1", "skydive:4242:2"]);
    } finally {
      await coordinator.stop("quit");
    }
  });

  it("handles event.request_foreground_lease with synchronous daemon ACK and forwards granted/denied back to Skydive", async () => {
    const bus = new EventBus();
    const daemon = new FakeDaemonControl();
    const skydive = new FakeSkydiveControl();
    const coordinator = new HybridCuaCoordinatorModule({
      platform: "linux",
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
      skydive.rpcCalls.length = 0;

      // Granted lease request
      skydive.emitHybridEvent("event.request_foreground_lease", {
        requestId: "lease_req_1",
        mode: "drive",
        reason: "click 100 100",
        timestampMs: Date.now(),
      });
      await new Promise((r) => setTimeout(r, 10));

      expect(daemon.acquireAsyncCalls).toHaveLength(1);
      expect(daemon.acquireAsyncCalls[0]!.deferLocalUnifiedMemory).toBe(false);
      const resolveCall = skydive.rpcCalls.find(
        (c) => c.method === "host.resolve_foreground_lease",
      );
      expect(resolveCall).toBeDefined();
      expect(resolveCall!.params).toMatchObject({
        requestId: "lease_req_1",
        granted: true,
        holderId: "skydive:4242:1",
      });

      // Denied lease request propagates granted: false
      daemon.nextAck = { ok: false, error: "lease_busy" };
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent("event.request_foreground_lease", {
        requestId: "lease_req_2",
        mode: "drive",
        reason: "click 200 200",
        timestampMs: Date.now(),
      });
      await new Promise((r) => setTimeout(r, 10));

      const denyCall = skydive.rpcCalls.find(
        (c) => c.method === "host.resolve_foreground_lease",
      );
      expect(denyCall!.params).toMatchObject({
        requestId: "lease_req_2",
        granted: false,
        error: "lease_busy",
      });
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
    const externalBrake = vi.fn();
    coordinator.registerExternalBrakeHandler(externalBrake);
    await coordinator.start(makeFakeContext(bus));

    try {
      // Background browser op starts while Skydive is stopped -> fallback shortcut registers
      daemon.browserOps = 1;
      bus.emit("computer_use.browser_changed", 1);
      expect(coordinator.snapshot().fallbackBrakeRegistered).toBe(true);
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
      expect(coordinator.snapshot().fallbackBrakeRegistered).toBe(false);
      expect(registered.size).toBe(0);

      // Skydive emits event.global_brake -> stops daemon + external handlers, does NOT call stopSession back
      skydive.emitHybridEvent("event.global_brake", {
        reason: "double_escape",
        origin: "skydive",
        timestampMs: Date.now(),
        activeHandoffIds: [],
      });
      expect(daemon.stopAllCalls).toBe(1);
      expect(externalBrake).toHaveBeenCalledTimes(1);
      expect(skydive.stopCalls).toHaveLength(0);

      // Echoed origin === "desktop_brake" is ignored (zero loop)
      skydive.emitHybridEvent("event.global_brake", {
        reason: "user_stop",
        origin: "desktop_brake",
        timestampMs: Date.now(),
        activeHandoffIds: [],
      });
      expect(daemon.stopAllCalls).toBe(1);

      // Desktop UI triggers global brake -> stops daemon + external handlers + calls stopSession({ origin: "desktop_brake" })
      await coordinator.triggerDesktopGlobalBrake();
      expect(daemon.stopAllCalls).toBe(2);
      expect(externalBrake).toHaveBeenCalledTimes(2);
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

      expect(coordinator.snapshot().protocolVersion).toBe(1);
      expect(coordinator.snapshot().fallbackBrakeRegistered).toBe(true);
      expect(skydive.rpcCalls).toHaveLength(0);
    } finally {
      await coordinator.stop("quit");
    }
  });

  it("syncs combined CUA app + browser activeCount to Skydive v2 and dynamically advertises delegate_background_v1 only when handler registered", async () => {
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

      // Registering a delegation handler triggers a fresh host.client_hello with delegate_background_v1
      skydive.rpcCalls.length = 0;
      const onDelegate = vi.fn();
      const off = coordinator.registerDelegationHandler(onDelegate);
      expect(coordinator.snapshot().delegationEnabled).toBe(true);
      const helloWithDel = skydive.rpcCalls.find(
        (c) => c.method === "host.client_hello",
      );
      expect(helloWithDel?.params.features).toContain("delegate_background_v1");

      skydive.emitHybridEvent("event.delegate_background_task", {
        requestId: "del_1",
        tier: "browser",
      });
      expect(onDelegate).toHaveBeenCalledTimes(1);

      // Unregistering withdraws delegate_background_v1
      skydive.rpcCalls.length = 0;
      off();
      expect(coordinator.snapshot().delegationEnabled).toBe(false);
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

  it("rolls back holderId on lease acquire failure, rejects stale ACKs after concurrent brake, flushes activeCount=0 immediately, and uses non-reserved Windows fallback shortcut", async () => {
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

      // Connect Skydive v2 (idle)
      skydive.emitStatus(true, {
        hostIpcProtocolVersion: 2,
        hostIpcFeatures: [...V2_FEATURES],
        mode: "drive",
        buddyState: "idle",
        state: "idle",
        enabled: true,
        companionConnected: true,
      });

      // Path C: dropping activeCount -> 0 flushes host.update_background_state immediately without waiting 80ms debounce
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

      // Path A: failed initial acquireForegroundLeaseAsync rolls back #activeLeaseHolderId
      // so subsequent drive/working reconcile retries cleanly.
      daemon.nextAck = { ok: false, error: "lease_busy" };
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent("event.request_foreground_lease", {
        requestId: "lease_fail_1",
        mode: "drive",
        reason: "click 10 10",
        timestampMs: Date.now(),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(coordinator.snapshot().leaseActive).toBe(false);
      expect(
        skydive.rpcCalls.find(
          (c) => c.method === "host.resolve_foreground_lease",
        )?.params,
      ).toMatchObject({
        requestId: "lease_fail_1",
        granted: false,
        error: "lease_busy",
      });

      // Path B: stale ACK arriving after concurrent global brake must reply granted: false ("lease_revoked")
      // and must NOT start the heartbeat timer.
      holdNextAck = true;
      skydive.rpcCalls.length = 0;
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

      // Synchronous throws in a delegation handler must be caught without aborting sibling handlers
      const throwingHandler = vi.fn(() => {
        throw new Error("sync boom");
      });
      const healthyHandler = vi.fn();
      coordinator.registerDelegationHandler(throwingHandler);
      coordinator.registerDelegationHandler(healthyHandler);
      skydive.emitHybridEvent("event.delegate_background_task", {
        requestId: "del_sync_err",
        tier: "browser",
      });
      expect(throwingHandler).toHaveBeenCalledOnce();
      expect(healthyHandler).toHaveBeenCalledOnce();
    } finally {
      await coordinator.stop("quit");
    }
  });
});
