import { globalShortcut } from "electron";

import type {
  ComputerDaemonModule,
  ComputerUseApp,
  ForegroundLeaseAckResult,
  ForegroundLeaseAcquireOptions,
} from "./computer-daemon.js";
import {
  MAX_HANDOFF_DEPTH,
  parseDelegationRequest,
} from "./hybrid-delegation-protocol.js";
import type { Module, ModuleContext, StopReason } from "./modules.js";
import type { HostIpcStatusFromChild } from "./skydive/ipc-client.js";
import type { SkydiveHostSupervisorModule } from "./skydive-host-supervisor.js";

const FOREGROUND_LEASE_TTL_MS = 15_000;
const FOREGROUND_LEASE_HEARTBEAT_MS = 5_000;
const FOREGROUND_LEASE_ACK_TIMEOUT_MS = 600;
const BACKGROUND_SYNC_DEBOUNCE_MS = 80;
const DARWIN_FALLBACK_BRAKE_ACCELERATOR = "Command+Shift+Escape";
// On Windows, Ctrl+Shift+Esc is OS-reserved for Task Manager (CSRSS); use a
// non-reserved chord on Windows and Linux.
const NON_DARWIN_FALLBACK_BRAKE_ACCELERATOR = "Control+Alt+Shift+Escape";

function defaultFallbackBrakeAccelerator(platform: NodeJS.Platform): string {
  return platform === "darwin"
    ? DARWIN_FALLBACK_BRAKE_ACCELERATOR
    : NON_DARWIN_FALLBACK_BRAKE_ACCELERATOR;
}

const HOST_IPC_CLIENT_PROTOCOL_VERSION = 2;
const HOST_IPC_CLIENT_FEATURES = [
  "oob_control_v1",
  "client_hello_v1",
  "global_brake_v1",
  "foreground_lease_barrier_v1",
  "background_state_v1",
] as const;

export interface HybridDaemonControl {
  computerUseApps(): readonly ComputerUseApp[];
  activeBrowserOps(): number;
  acquireForegroundLease(options: ForegroundLeaseAcquireOptions): void;
  acquireForegroundLeaseAsync(
    options: ForegroundLeaseAcquireOptions,
    timeoutMs?: number,
  ): Promise<ForegroundLeaseAckResult>;
  releaseForegroundLease(holderId?: string): void;
  stopAllComputerUse(): void;
}

export interface HybridSkydiveControl {
  isRunning(): boolean;
  childPid(): number | undefined;
  rawChildStatus(): HostIpcStatusFromChild | undefined;
  onRawStatus(
    listener: (snapshot: {
      readonly running: boolean;
      readonly childPid: number | undefined;
      readonly status: HostIpcStatusFromChild | undefined;
    }) => void,
  ): () => void;
  onHybridEvent(listener: (event: string, data: unknown) => void): () => void;
  callHybridRpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown>;
  stopSession(options?: {
    readonly origin?: "skydive" | "desktop_brake";
    readonly reason?: string;
  }): Promise<unknown>;
}

export interface HybridCuaCoordinatorOptions {
  readonly platform?: NodeJS.Platform;
  readonly leaseTtlMs?: number;
  readonly heartbeatMs?: number;
  readonly leaseAckTimeoutMs?: number;
  readonly backgroundSyncDebounceMs?: number;
  readonly fallbackBrakeAccelerator?: string;
  readonly registerShortcut?: (accelerator: string, cb: () => void) => boolean;
  readonly unregisterShortcut?: (accelerator: string) => void;
  readonly daemon?: HybridDaemonControl;
  readonly skydive?: HybridSkydiveControl;
}

export interface HybridBackgroundTaskSummary {
  readonly handoffId?: string;
  readonly appOrDomain?: string;
  readonly status: "running" | "awaiting_approval" | "completed" | "failed";
  readonly summary?: string;
}

export interface HybridBackgroundStateContribution {
  readonly activeTaskCount?: number;
  readonly awaitingApprovalCount?: number;
  readonly summary?: string;
  readonly tasks?: readonly HybridBackgroundTaskSummary[];
}

function isSkydiveDriveEligible(
  running: boolean,
  status: HostIpcStatusFromChild | undefined,
): boolean {
  if (!running || !status) return false;
  if (status.enabled === false) return false;
  if (status.companionConnected === false) return false;
  return status.mode === "drive";
}

function isSkydiveDriveActive(
  running: boolean,
  status: HostIpcStatusFromChild | undefined,
): boolean {
  if (!isSkydiveDriveEligible(running, status)) return false;
  return (
    status!.buddyState === "thinking" ||
    status!.buddyState === "working" ||
    status!.state === "working"
  );
}

function shouldReleaseLeaseForDelegation(data: unknown): boolean {
  const req = parseDelegationRequest(data);
  if (!req) return false;
  if (
    req.packet.originEngine !== "skydive" ||
    req.packet.handoffDepth > MAX_HANDOFF_DEPTH
  ) {
    return false;
  }
  return req.tier === "cua" || req.packet.handoffReason === "stuck_fallback";
}

export class HybridCuaCoordinatorModule implements Module {
  readonly name = "HybridCuaCoordinator";
  readonly dependsOn = ["ComputerDaemon", "Skydive"] as const;

  readonly #options: HybridCuaCoordinatorOptions;
  readonly #platform: NodeJS.Platform;
  readonly #leaseTtlMs: number;
  readonly #heartbeatMs: number;
  readonly #leaseAckTimeoutMs: number;
  readonly #backgroundSyncDebounceMs: number;
  readonly #fallbackBrakeAccelerator: string;

  #ctx: ModuleContext | undefined;
  #daemon: HybridDaemonControl | undefined;
  #skydive: HybridSkydiveControl | undefined;
  #stopped = false;

  #runGeneration = 0;
  #activeLeaseHolderId: string | undefined;
  #leaseSource: "active" | "barrier" | undefined;
  #leaseConfirmed = false;
  #barrierLeaseUntilMs = 0;
  #barrierExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #backgroundSyncTimer: ReturnType<typeof setTimeout> | undefined;
  #lastPushedBgJson: string | undefined;
  #fallbackBrakeRegistered = false;

  #latestRunning = false;
  #latestChildPid: number | undefined;
  #latestRawStatus: HostIpcStatusFromChild | undefined;
  #lastHelloKey: string | undefined;

  readonly #externalBrakeHandlers = new Set<() => Promise<void> | void>();
  readonly #delegationHandlers = new Set<
    (data: unknown) => Promise<void> | void
  >();
  readonly #backgroundStateContributors = new Set<
    () => HybridBackgroundStateContribution
  >();
  readonly #unsubscribe: Array<() => void> = [];

  constructor(options: HybridCuaCoordinatorOptions = {}) {
    this.#options = options;
    this.#platform = options.platform ?? process.platform;
    this.#leaseTtlMs = options.leaseTtlMs ?? FOREGROUND_LEASE_TTL_MS;
    this.#heartbeatMs = options.heartbeatMs ?? FOREGROUND_LEASE_HEARTBEAT_MS;
    this.#leaseAckTimeoutMs =
      options.leaseAckTimeoutMs ?? FOREGROUND_LEASE_ACK_TIMEOUT_MS;
    this.#backgroundSyncDebounceMs =
      options.backgroundSyncDebounceMs ?? BACKGROUND_SYNC_DEBOUNCE_MS;
    this.#fallbackBrakeAccelerator =
      options.fallbackBrakeAccelerator ??
      defaultFallbackBrakeAccelerator(this.#platform);
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopped = false;
    this.#daemon =
      this.#options.daemon ?? ctx.get<ComputerDaemonModule>("ComputerDaemon");
    this.#skydive =
      this.#options.skydive ?? ctx.get<SkydiveHostSupervisorModule>("Skydive");

    this.#latestRunning = this.#skydive.isRunning();
    this.#latestChildPid = this.#skydive.childPid();
    this.#latestRawStatus = this.#skydive.rawChildStatus();

    this.#unsubscribe.push(
      this.#skydive.onRawStatus((snap) => {
        this.#onRawStatus(snap.running, snap.childPid, snap.status);
      }),
      this.#skydive.onHybridEvent((event, data) => {
        this.#onHybridEvent(event, data);
      }),
      ctx.bus.on("computer_use.changed", () => {
        this.#scheduleBackgroundStateSync(this.#activeBackgroundCount() === 0);
        this.#syncFallbackBrakeShortcut();
      }),
      ctx.bus.on("computer_use.browser_changed", () => {
        this.#scheduleBackgroundStateSync(this.#activeBackgroundCount() === 0);
        this.#syncFallbackBrakeShortcut();
      }),
      ctx.bus.on("runtime.state", (state) => {
        if (state === "ready" && this.#activeLeaseHolderId) {
          this.#reacquireActiveLease("daemon_restarted");
        }
      }),
    );

    this.#reconcileLeaseState();
    this.#syncClientHello();
    this.#scheduleBackgroundStateSync();
    this.#syncFallbackBrakeShortcut();
  }

  async stop(_reason: StopReason): Promise<void> {
    this.#stopped = true;
    this.#lastHelloKey = undefined;
    for (const off of this.#unsubscribe.splice(0)) off();
    if (this.#backgroundSyncTimer) {
      clearTimeout(this.#backgroundSyncTimer);
      this.#backgroundSyncTimer = undefined;
    }
    this.#releaseActiveLease("coordinator_stop");
    this.#unregisterFallbackBrake();
  }

  registerExternalBrakeHandler(
    handler: () => Promise<void> | void,
  ): () => void {
    this.#externalBrakeHandlers.add(handler);
    return () => {
      this.#externalBrakeHandlers.delete(handler);
    };
  }

  registerDelegationHandler(
    handler: (data: unknown) => Promise<void> | void,
  ): () => void {
    const prevSize = this.#delegationHandlers.size;
    this.#delegationHandlers.add(handler);
    if (prevSize === 0 && this.#delegationHandlers.size > 0) {
      this.#syncClientHello();
    }
    return () => {
      this.#delegationHandlers.delete(handler);
      if (this.#delegationHandlers.size === 0) {
        this.#syncClientHello();
      }
    };
  }

  registerBackgroundStateContributor(
    contributor: () => HybridBackgroundStateContribution,
  ): () => void {
    this.#backgroundStateContributors.add(contributor);
    return () => {
      this.#backgroundStateContributors.delete(contributor);
    };
  }

  requestBackgroundStateSync(immediate = false): void {
    this.#scheduleBackgroundStateSync(immediate);
    this.#syncFallbackBrakeShortcut();
  }

  #hasFeature(feature: string): boolean {
    if (!this.#latestRunning) return false;
    const raw = this.#latestRawStatus?.hostIpcFeatures;
    return Array.isArray(raw) && raw.includes(feature);
  }

  #collectBackgroundContributions(): {
    readonly activeTaskCount: number;
    readonly awaitingApprovalCount: number;
    readonly summaries: readonly string[];
    readonly tasks: readonly HybridBackgroundTaskSummary[];
  } {
    let activeTaskCount = 0;
    let awaitingApprovalCount = 0;
    const summaries: string[] = [];
    const tasks: HybridBackgroundTaskSummary[] = [];
    for (const contributor of this.#backgroundStateContributors) {
      try {
        const part = contributor();
        if (
          typeof part.activeTaskCount === "number" &&
          Number.isFinite(part.activeTaskCount) &&
          part.activeTaskCount > 0
        ) {
          activeTaskCount += Math.trunc(part.activeTaskCount);
        }
        if (
          typeof part.awaitingApprovalCount === "number" &&
          Number.isFinite(part.awaitingApprovalCount) &&
          part.awaitingApprovalCount > 0
        ) {
          awaitingApprovalCount += Math.trunc(part.awaitingApprovalCount);
        }
        if (part.summary && part.summary.trim()) {
          summaries.push(part.summary.trim());
        }
        if (part.tasks && part.tasks.length > 0) {
          for (const t of part.tasks) {
            if (tasks.length < 32) tasks.push(t);
          }
        }
      } catch (error) {
        this.#ctx?.log.warn("hybrid_cua.bg_state_contributor_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { activeTaskCount, awaitingApprovalCount, summaries, tasks };
  }

  #activeBackgroundCount(): number {
    const daemon = this.#daemon;
    const localCount = daemon
      ? daemon.computerUseApps().length + daemon.activeBrowserOps()
      : 0;
    const contributed = this.#collectBackgroundContributions();
    return Math.max(localCount, contributed.activeTaskCount);
  }

  // Triggered from Desktop UI (tray menu, fallback shortcut, window stop).
  // Stops local ComputerDaemon CUA/Browser operations, cancels tracked external
  // runs, and sends an OOB `session.stop` with `origin: "desktop_brake"` so
  // Skydive stops immediately without echoing `event.global_brake` back.
  async triggerDesktopGlobalBrake(): Promise<void> {
    this.#ctx?.log.info("hybrid_cua.desktop_global_brake", {
      activeBackgroundCount: this.#activeBackgroundCount(),
      skydiveRunning: this.#latestRunning,
    });
    this.#releaseActiveLease("desktop_global_brake");
    this.#daemon?.stopAllComputerUse();
    this.#invokeExternalBrakeHandlers();
    if (this.#skydive?.isRunning()) {
      await this.#skydive
        .stopSession({
          origin: "desktop_brake",
          reason: "desktop_global_brake",
        })
        .catch((error) => {
          this.#ctx?.log.warn("hybrid_cua.skydive_stop_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }
  }

  #invokeExternalBrakeHandlers(): void {
    for (const handler of this.#externalBrakeHandlers) {
      try {
        void Promise.resolve(handler()).catch((error) => {
          this.#ctx?.log.warn("hybrid_cua.external_brake_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      } catch (error) {
        this.#ctx?.log.warn("hybrid_cua.external_brake_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  #onRawStatus(
    running: boolean,
    childPid: number | undefined,
    status: HostIpcStatusFromChild | undefined,
  ): void {
    if (this.#stopped) return;
    const prevRunning = this.#latestRunning;
    this.#latestRunning = running;
    this.#latestChildPid = childPid;
    this.#latestRawStatus = status;

    if (!running && prevRunning) {
      this.#lastPushedBgJson = undefined;
      this.#lastHelloKey = undefined;
    }

    this.#reconcileLeaseState();
    this.#syncClientHello();
    this.#syncFallbackBrakeShortcut();
    if (running && !prevRunning) {
      this.#scheduleBackgroundStateSync(true);
    }
  }

  #syncClientHello(): void {
    if (this.#stopped || !this.#latestRunning || !this.#skydive?.isRunning()) {
      return;
    }
    const serverVersion = this.#latestRawStatus?.hostIpcProtocolVersion ?? 1;
    if (serverVersion < HOST_IPC_CLIENT_PROTOCOL_VERSION) return;
    const features: string[] = [...HOST_IPC_CLIENT_FEATURES];
    if (this.#delegationHandlers.size > 0) {
      features.push("delegate_background_v1");
    }
    const key = `${String(this.#latestChildPid ?? 0)}:${features.join(",")}`;
    if (key === this.#lastHelloKey) return;
    this.#lastHelloKey = key;
    void this.#skydive
      .callHybridRpc("host.client_hello", {
        protocolVersion: HOST_IPC_CLIENT_PROTOCOL_VERSION,
        features,
      })
      .catch(() => {
        if (this.#lastHelloKey === key) {
          this.#lastHelloKey = undefined;
        }
      });
  }

  #onHybridEvent(event: string, data: unknown): void {
    if (this.#stopped) return;
    if (event === "event.global_brake") {
      const record =
        data && typeof data === "object"
          ? (data as Record<string, unknown>)
          : {};
      if (record.origin === "desktop_brake") return;
      this.#ctx?.log.info("hybrid_cua.skydive_global_brake", {
        reason: typeof record.reason === "string" ? record.reason : "unknown",
      });
      this.#releaseActiveLease("skydive_global_brake");
      this.#daemon?.stopAllComputerUse();
      this.#invokeExternalBrakeHandlers();
      return;
    }

    if (event === "event.request_foreground_lease") {
      void this.#handleForegroundLeaseRequest(data);
      return;
    }

    if (event === "event.delegate_background_task") {
      if (!this.#hasFeature("delegate_background_v1")) {
        this.#ctx?.log.warn("hybrid_cua.delegation_rejected_unsupported");
        return;
      }
      if (this.#delegationHandlers.size === 0) {
        const reqId =
          data &&
          typeof data === "object" &&
          typeof (data as { requestId?: unknown }).requestId === "string"
            ? (data as { requestId: string }).requestId
            : undefined;
        if (reqId && this.#skydive?.isRunning()) {
          void this.#skydive
            .callHybridRpc("host.resolve_delegation", {
              requestId: reqId,
              ok: false,
              accepted: false,
              rejectionCode: "DELEGATION_NOT_CONFIGURED",
              error: "Background delegation coordinator is not enabled",
            })
            .catch(() => {});
        }
        return;
      }
      if (
        this.#activeLeaseHolderId &&
        !isSkydiveDriveActive(this.#latestRunning, this.#latestRawStatus) &&
        shouldReleaseLeaseForDelegation(data)
      ) {
        this.#ctx?.log.info("hybrid_cua.lease_released_for_delegation", {
          holderId: this.#activeLeaseHolderId,
          leaseSource: this.#leaseSource ?? "unknown",
        });
        this.#releaseActiveLease("delegated_cua_handoff");
      }
      for (const handler of this.#delegationHandlers) {
        try {
          void Promise.resolve(handler(data)).catch((error) => {
            this.#ctx?.log.warn("hybrid_cua.delegation_handler_failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          });
        } catch (error) {
          this.#ctx?.log.warn("hybrid_cua.delegation_handler_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  async #handleForegroundLeaseRequest(data: unknown): Promise<void> {
    const record =
      data && typeof data === "object"
        ? (data as Record<string, unknown>)
        : undefined;
    const requestId =
      typeof record?.requestId === "string" ? record.requestId.trim() : "";
    if (!requestId || !this.#daemon || !this.#skydive?.isRunning()) return;

    const requestedMode =
      typeof record?.mode === "string" ? record.mode.trim() : undefined;
    if (
      (requestedMode && requestedMode !== "drive") ||
      !isSkydiveDriveEligible(this.#latestRunning, this.#latestRawStatus)
    ) {
      await this.#skydive
        .callHybridRpc("host.resolve_foreground_lease", {
          requestId,
          granted: false,
          error: "not_in_drive_mode",
        })
        .catch(() => {});
      return;
    }

    const mintedHere = !this.#activeLeaseHolderId;
    const holderId = this.#ensureLeaseHolderId();
    if (mintedHere) {
      if (isSkydiveDriveActive(this.#latestRunning, this.#latestRawStatus)) {
        this.#leaseSource = "active";
        this.#barrierLeaseUntilMs = 0;
      } else {
        this.#leaseSource = "barrier";
        this.#barrierLeaseUntilMs = Date.now() + this.#leaseTtlMs;
      }
    }

    const ack = await this.#daemon.acquireForegroundLeaseAsync(
      {
        holderId,
        ownerKind: "skydive",
        mode: "drive",
        ttlMs: this.#leaseTtlMs,
        deferLocalUnifiedMemory: this.#platform === "darwin",
      },
      this.#leaseAckTimeoutMs,
    );

    // If a concurrent stop/brake/mode-switch revoked or replaced this lease
    // while awaiting the daemon ACK, release the exact holderId in the daemon
    // (idempotent no-op if not held) and never tell Skydive to cache it.
    if (
      this.#stopped ||
      this.#activeLeaseHolderId !== holderId ||
      !isSkydiveDriveEligible(this.#latestRunning, this.#latestRawStatus)
    ) {
      if (this.#activeLeaseHolderId === holderId) {
        this.#releaseActiveLease("lease_revoked");
      } else {
        this.#daemon.releaseForegroundLease(holderId);
      }
      if (!this.#stopped && this.#skydive?.isRunning()) {
        await this.#skydive
          .callHybridRpc("host.resolve_foreground_lease", {
            requestId,
            granted: false,
            error: "lease_revoked",
          })
          .catch(() => {});
      }
      return;
    }

    if (!ack.ok) {
      // Roll back a newly minted holderId on acquire failure AND send an
      // exact-holder release to the daemon so a local ACK timeout cannot leave
      // a queued stdin acquire active for 15s and lock out generation N+1.
      // Never roll back if the same holderId was already confirmed by a
      // sibling ACK or promoted to active drive+working while we awaited.
      if (
        mintedHere &&
        this.#activeLeaseHolderId === holderId &&
        !this.#leaseConfirmed
      ) {
        this.#clearLeaseHeartbeat();
        this.#clearBarrierExpiryTimer();
        this.#activeLeaseHolderId = undefined;
        this.#leaseSource = undefined;
        this.#leaseConfirmed = false;
        this.#barrierLeaseUntilMs = 0;
        this.#daemon.releaseForegroundLease(holderId);
      }
      await this.#skydive
        .callHybridRpc("host.resolve_foreground_lease", {
          requestId,
          granted: false,
          ...(ack.error ? { error: ack.error } : {}),
        })
        .catch(() => {});
      return;
    }

    this.#leaseConfirmed = true;

    const parsedExpiryMs = ack.lease?.expiresAt
      ? Date.parse(ack.lease.expiresAt)
      : Date.now() + this.#leaseTtlMs;
    const expiresAtMs = Number.isFinite(parsedExpiryMs)
      ? Math.min(parsedExpiryMs, Date.now() + this.#leaseTtlMs)
      : Date.now() + this.#leaseTtlMs;

    if (isSkydiveDriveActive(this.#latestRunning, this.#latestRawStatus)) {
      this.#leaseSource = "active";
      this.#barrierLeaseUntilMs = 0;
      this.#clearBarrierExpiryTimer();
      this.#startLeaseHeartbeat();
    } else {
      // Single-TTL barrier lease while Skydive is in drive+idle: do not start
      // the periodic 5s heartbeat so a turn that never transitions to working
      // cannot hold the lease forever.
      this.#leaseSource = "barrier";
      this.#clearLeaseHeartbeat();
      this.#barrierLeaseUntilMs = expiresAtMs;
      this.#armBarrierExpiryTimer(holderId, expiresAtMs);
    }

    await this.#skydive
      .callHybridRpc("host.resolve_foreground_lease", {
        requestId,
        granted: true,
        holderId,
        expiresAtMs,
      })
      .catch(() => {});
  }

  #ensureLeaseHolderId(): string {
    if (this.#activeLeaseHolderId) return this.#activeLeaseHolderId;
    this.#runGeneration += 1;
    const pid = this.#latestChildPid ?? 0;
    this.#activeLeaseHolderId = `skydive:${pid}:${this.#runGeneration}`;
    this.#leaseConfirmed = false;
    return this.#activeLeaseHolderId;
  }

  #reconcileLeaseState(): void {
    const shouldHoldActive = isSkydiveDriveActive(
      this.#latestRunning,
      this.#latestRawStatus,
    );
    if (shouldHoldActive) {
      const promotedFromBarrier = this.#leaseSource === "barrier";
      this.#clearBarrierExpiryTimer();
      this.#barrierLeaseUntilMs = 0;
      this.#leaseSource = "active";
      if (!this.#activeLeaseHolderId || promotedFromBarrier) {
        const holderId = this.#ensureLeaseHolderId();
        this.#leaseConfirmed = true;
        this.#daemon?.acquireForegroundLease({
          holderId,
          ownerKind: "skydive",
          mode: "drive",
          ttlMs: this.#leaseTtlMs,
          deferLocalUnifiedMemory: this.#platform === "darwin",
        });
      }
      this.#startLeaseHeartbeat();
      return;
    }

    if (this.#activeLeaseHolderId) {
      if (
        this.#leaseSource === "barrier" &&
        isSkydiveDriveEligible(this.#latestRunning, this.#latestRawStatus) &&
        Date.now() < this.#barrierLeaseUntilMs
      ) {
        return;
      }
      this.#releaseActiveLease("skydive_inactive");
    }
  }

  #reacquireActiveLease(reason: string): void {
    const holderId = this.#activeLeaseHolderId;
    if (!holderId || !this.#daemon || this.#stopped) return;
    if (!isSkydiveDriveEligible(this.#latestRunning, this.#latestRawStatus)) {
      this.#releaseActiveLease("ineligible_on_reacquire");
      return;
    }
    const ttlMs =
      this.#leaseSource === "barrier"
        ? Math.max(0, this.#barrierLeaseUntilMs - Date.now())
        : this.#leaseTtlMs;
    if (ttlMs <= 0) {
      this.#releaseActiveLease("barrier_expired_on_reacquire");
      return;
    }
    this.#ctx?.log.info("hybrid_cua.lease_reacquire", { holderId, reason });
    this.#daemon.acquireForegroundLease({
      holderId,
      ownerKind: "skydive",
      mode: "drive",
      ttlMs,
      deferLocalUnifiedMemory: this.#platform === "darwin",
    });
  }

  #armBarrierExpiryTimer(holderId: string, expiresAtMs: number): void {
    this.#clearBarrierExpiryTimer();
    const delayMs = Math.max(0, expiresAtMs - Date.now());
    this.#barrierExpiryTimer = setTimeout(() => {
      this.#barrierExpiryTimer = undefined;
      if (
        this.#stopped ||
        this.#activeLeaseHolderId !== holderId ||
        this.#leaseSource !== "barrier"
      ) {
        return;
      }
      this.#releaseActiveLease("barrier_ttl_expired");
    }, delayMs);
    this.#barrierExpiryTimer.unref?.();
  }

  #clearBarrierExpiryTimer(): void {
    if (!this.#barrierExpiryTimer) return;
    clearTimeout(this.#barrierExpiryTimer);
    this.#barrierExpiryTimer = undefined;
  }

  #startLeaseHeartbeat(): void {
    if (this.#heartbeatTimer) return;
    this.#heartbeatTimer = setInterval(() => {
      if (
        this.#stopped ||
        !this.#activeLeaseHolderId ||
        !this.#daemon ||
        !isSkydiveDriveActive(this.#latestRunning, this.#latestRawStatus)
      ) {
        this.#clearLeaseHeartbeat();
        return;
      }
      this.#daemon.acquireForegroundLease({
        holderId: this.#activeLeaseHolderId,
        ownerKind: "skydive",
        mode: "drive",
        ttlMs: this.#leaseTtlMs,
        deferLocalUnifiedMemory: this.#platform === "darwin",
      });
    }, this.#heartbeatMs);
    this.#heartbeatTimer.unref?.();
  }

  #clearLeaseHeartbeat(): void {
    if (!this.#heartbeatTimer) return;
    clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = undefined;
  }

  #releaseActiveLease(_reason: string): void {
    this.#clearLeaseHeartbeat();
    this.#clearBarrierExpiryTimer();
    const holderId = this.#activeLeaseHolderId;
    this.#activeLeaseHolderId = undefined;
    this.#leaseSource = undefined;
    this.#leaseConfirmed = false;
    this.#barrierLeaseUntilMs = 0;
    if (holderId && this.#daemon) {
      // Always pass explicit holderId — never pass undefined (release_all).
      this.#daemon.releaseForegroundLease(holderId);
    }
  }

  #scheduleBackgroundStateSync(immediate = false): void {
    if (this.#stopped) return;
    if (this.#backgroundSyncTimer) {
      clearTimeout(this.#backgroundSyncTimer);
      this.#backgroundSyncTimer = undefined;
    }
    if (immediate || this.#backgroundSyncDebounceMs <= 0) {
      void this.#pushBackgroundStateNow();
      return;
    }
    this.#backgroundSyncTimer = setTimeout(() => {
      this.#backgroundSyncTimer = undefined;
      void this.#pushBackgroundStateNow();
    }, this.#backgroundSyncDebounceMs);
    this.#backgroundSyncTimer.unref?.();
  }

  async #pushBackgroundStateNow(): Promise<void> {
    if (this.#stopped || !this.#daemon || !this.#skydive?.isRunning()) return;
    if (!this.#hasFeature("background_state_v1")) return;

    const apps = this.#daemon.computerUseApps();
    const browserOps = this.#daemon.activeBrowserOps();
    const localCount = apps.length + browserOps;
    const contributed = this.#collectBackgroundContributions();
    const activeCount = Math.max(localCount, contributed.activeTaskCount);
    const summaryParts: string[] = [];
    if (apps.length > 0) {
      summaryParts.push(apps.map((a) => a.appName || a.bundleId).join(", "));
    }
    if (browserOps > 0) {
      summaryParts.push(
        browserOps === 1 ? "Browser" : `Browser (${String(browserOps)})`,
      );
    }
    for (const s of contributed.summaries) {
      summaryParts.push(s);
    }
    const payload: Record<string, unknown> = {
      activeCount,
      ...(contributed.awaitingApprovalCount > 0
        ? { awaitingApprovalCount: contributed.awaitingApprovalCount }
        : {}),
      ...(summaryParts.length > 0
        ? { summary: summaryParts.join(" · ").slice(0, 500) }
        : {}),
      ...(contributed.tasks.length > 0 ? { tasks: contributed.tasks } : {}),
    };
    const serialized = JSON.stringify(payload);
    if (serialized === this.#lastPushedBgJson) return;
    this.#lastPushedBgJson = serialized;
    await this.#skydive
      .callHybridRpc("host.update_background_state", payload)
      .catch(() => {
        // Reset dedup cache so next update retries.
        this.#lastPushedBgJson = undefined;
      });
  }

  #syncFallbackBrakeShortcut(): void {
    if (this.#stopped) {
      this.#unregisterFallbackBrake();
      return;
    }
    const bgActive = this.#activeBackgroundCount() > 0;
    const skydiveIdleOrLegacy =
      !this.#latestRunning ||
      !this.#hasFeature("global_brake_v1") ||
      !isSkydiveDriveActive(this.#latestRunning, this.#latestRawStatus);
    const shouldRegister = bgActive && skydiveIdleOrLegacy;
    if (shouldRegister && !this.#fallbackBrakeRegistered) {
      this.#registerFallbackBrake();
    } else if (!shouldRegister && this.#fallbackBrakeRegistered) {
      this.#unregisterFallbackBrake();
    }
  }

  #registerFallbackBrake(): void {
    if (this.#fallbackBrakeRegistered || !this.#fallbackBrakeAccelerator)
      return;
    try {
      const reg =
        this.#options.registerShortcut ??
        ((acc: string, cb: () => void) => globalShortcut.register(acc, cb));
      if (
        reg(this.#fallbackBrakeAccelerator, () => {
          void this.triggerDesktopGlobalBrake();
        })
      ) {
        this.#fallbackBrakeRegistered = true;
      } else {
        this.#ctx?.log.warn("hybrid_cua.fallback_brake_register_failed", {
          accelerator: this.#fallbackBrakeAccelerator,
          error: "globalShortcut.register returned false",
        });
      }
    } catch (error) {
      this.#ctx?.log.warn("hybrid_cua.fallback_brake_register_failed", {
        accelerator: this.#fallbackBrakeAccelerator,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #unregisterFallbackBrake(): void {
    if (!this.#fallbackBrakeRegistered) return;
    this.#fallbackBrakeRegistered = false;
    try {
      const unreg =
        this.#options.unregisterShortcut ??
        ((acc: string) => globalShortcut.unregister(acc));
      unreg(this.#fallbackBrakeAccelerator);
    } catch {
      // Ignore shortcut teardown errors.
    }
  }
}
