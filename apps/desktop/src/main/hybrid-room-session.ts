import { randomUUID } from "node:crypto";

import {
  SKYDIVE_CHANNEL_NAME,
  type TrackedHandoff,
} from "./hybrid-delegation-protocol.js";
import type { HybridTeamHub } from "./imessage-teamhub.js";
import type { Logger } from "./log.js";

const MAX_CANCELED_RUN_IDS = 64;

export type ResolveRoomOutcome =
  | {
      readonly ok: true;
      readonly roomId: string;
      readonly bindingEpoch: number;
    }
  | {
      readonly ok: false;
      readonly rejectionCode: string;
      readonly error: string;
    };

export interface HybridRoomSessionHost {
  readonly teamhub: HybridTeamHub;
  readonly log: () => Logger | undefined;
  readonly isStopped: () => boolean;
  readonly isSseRunning: () => boolean;
  readonly trackedHandoffs: Map<string, TrackedHandoff>;
  readonly activeRunIds: Set<string>;
  readonly canceledRunIds: Set<string>;
  readonly pendingDecisionMessageIds: Set<string>;
  readonly onGlobalBrake: () => void;
  readonly onRoomBoundCleared: () => void;
  readonly onSessionResetExtra: () => void;
  readonly onStateChanged: (immediate: boolean) => void;
}

function mapTeamHubError(
  status: number,
  fallbackCode: string,
  error: string,
): {
  readonly ok: false;
  readonly rejectionCode: string;
  readonly error: string;
} {
  return {
    ok: false,
    rejectionCode:
      status === 401 || status === 403 || status === 0
        ? "HOST_OFFLINE_OR_UNAUTHENTICATED"
        : fallbackCode,
    error,
  };
}

// Owns `(tenantId, actorId)` Channel Room binding, single-flight cursor
// refresh + 404 auto-reopen, lifecycle/brake epochs, and serialized Global
// Brake run cancellation for the Skydive background bridge.
export class HybridRoomSession {
  readonly #host: HybridRoomSessionHost;

  #sessionEpoch = 0;
  #roomBindingEpoch = 0;
  #brakeEpoch = 0;
  #brakeAbort = new AbortController();
  #brakeDrain: Promise<void> | undefined;
  readonly #activePostsByBrakeEpoch = new Map<number, number>();
  #boundTenantId: string | undefined;
  #boundActorId: string | undefined;
  #roomId: string | undefined;
  #roomSeq = 0;
  #resolvingRoom:
    | { readonly epoch: number; readonly promise: Promise<ResolveRoomOutcome> }
    | undefined;

  constructor(host: HybridRoomSessionHost) {
    this.#host = host;
  }

  get sessionEpoch(): number {
    return this.#sessionEpoch;
  }

  get roomBindingEpoch(): number {
    return this.#roomBindingEpoch;
  }

  get brakeEpoch(): number {
    return this.#brakeEpoch;
  }

  get brakeSignal(): AbortSignal {
    return this.#brakeAbort.signal;
  }

  get boundActorId(): string | undefined {
    return this.#boundActorId;
  }

  get roomId(): string | undefined {
    return this.#roomId;
  }

  get roomSeq(): number {
    return this.#roomSeq;
  }

  setRoomSeq(seq: number): void {
    this.#roomSeq = seq;
  }

  stop(): void {
    this.#sessionEpoch += 1;
    this.#roomBindingEpoch += 1;
    this.#brakeAbort.abort();
    this.#resolvingRoom = undefined;
    this.#boundTenantId = undefined;
    this.#boundActorId = undefined;
    this.#roomId = undefined;
    this.#roomSeq = 0;
    this.#activePostsByBrakeEpoch.clear();
  }

  resetSession(): void {
    this.#sessionEpoch += 1;
    this.#brakeAbort.abort();
    this.#brakeAbort = new AbortController();
    this.#resolvingRoom = undefined;
    this.clearBoundRoom();
    this.#host.onSessionResetExtra();
    this.#host.onStateChanged(true);
  }

  clearBoundRoom(): void {
    this.#roomBindingEpoch += 1;
    this.#boundTenantId = undefined;
    this.#boundActorId = undefined;
    this.#roomId = undefined;
    this.#roomSeq = 0;
    this.#host.trackedHandoffs.clear();
    this.#host.activeRunIds.clear();
    this.#host.canceledRunIds.clear();
    this.#host.pendingDecisionMessageIds.clear();
    this.#host.onRoomBoundCleared();
  }

  async waitForBrakeDrain(): Promise<void> {
    while (this.#brakeDrain) {
      await this.#brakeDrain;
    }
  }

  trackPostStart(brakeEpoch: number): void {
    this.#activePostsByBrakeEpoch.set(
      brakeEpoch,
      (this.#activePostsByBrakeEpoch.get(brakeEpoch) ?? 0) + 1,
    );
  }

  trackPostEnd(brakeEpoch: number): void {
    const next = (this.#activePostsByBrakeEpoch.get(brakeEpoch) ?? 1) - 1;
    if (next <= 0) {
      this.#activePostsByBrakeEpoch.delete(brakeEpoch);
    } else {
      this.#activePostsByBrakeEpoch.set(brakeEpoch, next);
    }
  }

  hasActiveTrackedOrRunState(): boolean {
    if (this.#host.activeRunIds.size > 0) return true;
    for (const h of this.#host.trackedHandoffs.values()) {
      if (h.status === "running" || h.status === "awaiting_approval") {
        return true;
      }
    }
    return false;
  }

  hasAnyActivePosts(): boolean {
    for (const count of this.#activePostsByBrakeEpoch.values()) {
      if (count > 0) return true;
    }
    return false;
  }

  hasWorkAtOrAfterBrakeEpoch(minBrakeEpoch: number): boolean {
    for (const [epoch, count] of this.#activePostsByBrakeEpoch.entries()) {
      if (epoch >= minBrakeEpoch && count > 0) return true;
    }
    for (const h of this.#host.trackedHandoffs.values()) {
      if (
        (h.status === "running" || h.status === "awaiting_approval") &&
        (h.brakeEpoch ?? 0) >= minBrakeEpoch
      ) {
        return true;
      }
    }
    return false;
  }

  isRoomCurrent(
    sessionEpoch: number,
    bindingEpoch: number,
    roomId: string,
  ): boolean {
    return (
      !this.#host.isStopped() &&
      this.#sessionEpoch === sessionEpoch &&
      this.#roomBindingEpoch === bindingEpoch &&
      this.#roomId === roomId
    );
  }

  async resolveSkydiveRoom(expectedEpoch: number): Promise<ResolveRoomOutcome> {
    if (this.#resolvingRoom && this.#resolvingRoom.epoch === expectedEpoch) {
      return await this.#resolvingRoom.promise;
    }
    const promise = this.#resolveRoomInner(expectedEpoch).finally(() => {
      if (this.#resolvingRoom?.promise === promise) {
        this.#resolvingRoom = undefined;
      }
    });
    this.#resolvingRoom = { epoch: expectedEpoch, promise };
    return await promise;
  }

  async #resolveRoomInner(expectedEpoch: number): Promise<ResolveRoomOutcome> {
    const stale = (reason: string): ResolveRoomOutcome => ({
      ok: false,
      rejectionCode: "HOST_SESSION_RESET",
      error: reason,
    });

    // Verify live signed-in identity on every lookup so tenant/account switches
    // on the same server never post into a stale Room.
    const me = await this.#host.teamhub.me();
    if (this.#host.isStopped() || this.#sessionEpoch !== expectedEpoch) {
      return stale("Host session changed while resolving background room.");
    }
    if (!me.ok) {
      if (me.status === 401 || me.status === 403) {
        this.clearBoundRoom();
        this.#host.onStateChanged(true);
      }
      return {
        ok: false,
        rejectionCode: "HOST_OFFLINE_OR_UNAUTHENTICATED",
        error:
          me.status === 401 || me.status === 403
            ? "Sign in to Linger before delegating background tasks."
            : "Linger TeamHub is currently unreachable.",
      };
    }

    const { actorId, tenantId } = me.value;
    if (
      this.#roomId &&
      this.#boundActorId === actorId &&
      this.#boundTenantId === tenantId
    ) {
      const cachedOutcome = await this.#refreshIdleCachedRoom(
        this.#roomId,
        this.#roomBindingEpoch,
        expectedEpoch,
      );
      if (cachedOutcome) return cachedOutcome;
    }

    if (this.#roomId) {
      this.#host.log()?.info("hybrid_teamhub.account_rebound", {
        actor_changed: this.#boundActorId !== actorId,
        tenant_changed: this.#boundTenantId !== tenantId,
      });
      this.clearBoundRoom();
      this.#host.onStateChanged(true);
    }

    const bindingEpochAfterClear = this.#roomBindingEpoch;
    const opened = await this.#host.teamhub.openChannelRoom(
      SKYDIVE_CHANNEL_NAME,
      tenantId,
    );
    if (
      this.#host.isStopped() ||
      this.#sessionEpoch !== expectedEpoch ||
      this.#roomBindingEpoch !== bindingEpochAfterClear
    ) {
      return stale("Host session changed while opening background room.");
    }
    if (!opened.ok) {
      return mapTeamHubError(
        opened.status,
        "CHANNEL_ROOM_UNAVAILABLE",
        `Could not open Skydive background room (status=${String(opened.status)}).`,
      );
    }

    const seqRes = await this.#host.teamhub.latestRoomSeq(opened.value.roomId);
    if (
      this.#host.isStopped() ||
      this.#sessionEpoch !== expectedEpoch ||
      this.#roomBindingEpoch !== bindingEpochAfterClear
    ) {
      return stale(
        "Host session changed while reading background room cursor.",
      );
    }
    if (!seqRes.ok) {
      return mapTeamHubError(
        seqRes.status,
        "CHANNEL_ROOM_UNAVAILABLE",
        `Could not read Skydive background room cursor (status=${String(seqRes.status)}).`,
      );
    }

    this.#boundActorId = actorId;
    this.#boundTenantId = tenantId;
    this.#roomId = opened.value.roomId;
    this.#roomSeq = seqRes.value;
    return {
      ok: true,
      roomId: this.#roomId,
      bindingEpoch: this.#roomBindingEpoch,
    };
  }

  // Returns an outcome when the cached room remains valid or fails closed, or
  // `undefined` when an idle 404 cleared bound state so the caller reopens it.
  async #refreshIdleCachedRoom(
    cachedRoomId: string,
    bindingEpoch: number,
    expectedEpoch: number,
  ): Promise<ResolveRoomOutcome | undefined> {
    if (
      this.#host.isSseRunning() ||
      this.hasActiveTrackedOrRunState() ||
      this.hasAnyActivePosts()
    ) {
      return { ok: true, roomId: cachedRoomId, bindingEpoch };
    }
    const seqRes = await this.#host.teamhub.latestRoomSeq(cachedRoomId);
    if (!this.isRoomCurrent(expectedEpoch, bindingEpoch, cachedRoomId)) {
      return {
        ok: false,
        rejectionCode: "HOST_SESSION_RESET",
        error: "Host session changed while reading background room cursor.",
      };
    }
    if (!seqRes.ok) {
      if (seqRes.status === 404) {
        this.clearBoundRoom();
        this.#host.onStateChanged(true);
        return undefined;
      }
      if (seqRes.status === 401 || seqRes.status === 403) {
        this.clearBoundRoom();
        this.#host.onStateChanged(true);
      }
      return mapTeamHubError(
        seqRes.status,
        "CHANNEL_ROOM_UNAVAILABLE",
        `Could not read Skydive background room cursor (status=${String(seqRes.status)}).`,
      );
    }
    if (seqRes.value > this.#roomSeq) {
      this.#roomSeq = seqRes.value;
    }
    return { ok: true, roomId: cachedRoomId, bindingEpoch };
  }

  async handleGlobalBrake(): Promise<void> {
    this.#brakeEpoch += 1;
    const minPostBrakeEpoch = this.#brakeEpoch;
    this.#brakeAbort.abort();
    this.#brakeAbort = new AbortController();
    const sessionEpoch = this.#sessionEpoch;
    const bindingEpoch = this.#roomBindingEpoch;
    const roomId = this.#roomId;
    const runIdsToCancel = new Set<string>(this.#host.activeRunIds);
    for (const runId of runIdsToCancel) {
      this.#rememberCanceledRunId(runId);
    }
    this.#host.activeRunIds.clear();
    this.#host.pendingDecisionMessageIds.clear();
    for (const h of this.#host.trackedHandoffs.values()) {
      if (h.status === "running" || h.status === "awaiting_approval") {
        h.status = "failed";
      }
    }
    // Stop SSE immediately so pre-brake messages/cards cannot land while idle
    // or during drain; the next post-brake delegation refreshes latestRoomSeq
    // before opening a fresh stream.
    this.#host.onGlobalBrake();
    this.#host.onStateChanged(true);

    if (!roomId) return;
    await this.enqueueBrakeCancel(roomId, {
      knownRunIds: runIdsToCancel,
      sessionEpoch,
      bindingEpoch,
      minPostBrakeEpoch,
    });
  }

  enqueueBrakeCancel(
    roomId: string,
    fence: {
      readonly knownRunIds: Set<string>;
      readonly sessionEpoch: number;
      readonly bindingEpoch: number;
      readonly minPostBrakeEpoch: number;
    },
  ): Promise<void> {
    const prev = this.#brakeDrain ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => this.#cancelLiveRoomRuns(roomId, fence))
      .finally(() => {
        if (this.#brakeDrain === next) {
          this.#brakeDrain = undefined;
        }
      });
    this.#brakeDrain = next;
    return next;
  }

  #rememberCanceledRunId(runId: string): void {
    this.#host.canceledRunIds.add(runId);
    while (this.#host.canceledRunIds.size > MAX_CANCELED_RUN_IDS) {
      const oldest = this.#host.canceledRunIds.values().next().value;
      if (oldest === undefined) break;
      this.#host.canceledRunIds.delete(oldest);
    }
  }

  async #cancelLiveRoomRuns(
    roomId: string,
    fence: {
      readonly knownRunIds: Set<string>;
      readonly sessionEpoch: number;
      readonly bindingEpoch: number;
      readonly minPostBrakeEpoch: number;
    },
  ): Promise<void> {
    const runIdsToCancel = new Set<string>(fence.knownRunIds);
    const liveStatuses = await this.#host.teamhub
      .listRoomRunStatuses(roomId)
      .catch(() => undefined);

    if (!this.isRoomCurrent(fence.sessionEpoch, fence.bindingEpoch, roomId)) {
      return;
    }

    const postBrakeWorkActive = this.hasWorkAtOrAfterBrakeEpoch(
      fence.minPostBrakeEpoch,
    );
    if (liveStatuses?.ok && !postBrakeWorkActive) {
      for (const run of liveStatuses.value.items) {
        if (run.status === "active" && run.run_id) {
          runIdsToCancel.add(run.run_id);
        }
      }
    }
    if (runIdsToCancel.size === 0) return;

    let removedActiveRun = false;
    for (const runId of runIdsToCancel) {
      this.#rememberCanceledRunId(runId);
      if (this.#host.activeRunIds.delete(runId)) {
        removedActiveRun = true;
      }
    }
    if (removedActiveRun) {
      this.#host.onStateChanged(true);
    }

    const results = await Promise.allSettled(
      [...runIdsToCancel].map((runId) =>
        this.#host.teamhub.cancelRoomRun(roomId, runId, randomUUID()),
      ),
    );
    for (const res of results) {
      if (res.status === "rejected") {
        this.#host.log()?.warn("hybrid_teamhub.cancel_run_failed", {
          roomId,
          error: String(res.reason),
        });
      } else if (!res.value.ok) {
        this.#host.log()?.warn("hybrid_teamhub.cancel_run_rejected", {
          roomId,
          status: res.value.status,
          ...(res.value.code ? { code: res.value.code } : {}),
        });
      }
    }
  }
}
