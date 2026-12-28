import { randomUUID } from "node:crypto";

import type {
  HybridBackgroundStateContribution,
  HybridBackgroundTaskSummary,
  HybridCuaCoordinatorModule,
  HybridSkydiveControl,
} from "./hybrid-cua-coordinator.js";
import {
  MAX_HANDOFF_DEPTH,
  SKYDIVE_CHANNEL_NAME,
  formatDelegatedPrompt,
  parseDelegationRequest,
  toTeamHubIdempotencyKey,
  type BackgroundNotePayload,
  type DelegationOutcome,
  type ParsedDelegationRequest,
  type TrackedHandoff,
} from "./hybrid-delegation-protocol.js";
import {
  buildDecisionRequest,
  extractPendingDecisionPrompt,
  type DecisionPromptChoice,
  type PendingDecisionPrompt,
} from "./hybrid-decision-approval.js";
import { HybridTeamHubSseWatcher } from "./hybrid-teamhub-sse.js";
import type { HybridTeamHub, TeamHubMessage } from "./imessage-teamhub.js";
import type { Module, ModuleContext, StopReason } from "./modules.js";
import type { SkydiveHostSupervisorModule } from "./skydive-host-supervisor.js";

export type { HandoffPacketV1 } from "./hybrid-delegation-protocol.js";

const MAX_CANCELED_RUN_IDS = 64;
const MAX_PROMPTED_DECISIONS = 128;

type ResolveRoomOutcome =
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

export interface HybridTeamHubBridgeOptions {
  readonly teamhub: HybridTeamHub;
  readonly coordinator?: Pick<
    HybridCuaCoordinatorModule,
    | "registerDelegationHandler"
    | "registerExternalBrakeHandler"
    | "registerBackgroundStateContributor"
    | "requestBackgroundStateSync"
  >;
  readonly skydive?: HybridSkydiveControl;
  readonly promptDecision?: (
    prompt: PendingDecisionPrompt,
  ) => Promise<DecisionPromptChoice>;
  readonly nowMs?: () => number;
  readonly sseReconnectBaseMs?: number;
}

// Thin lifecycle coordinator bridging Skydive foreground IPC v2 and TeamHub's
// dedicated "skydive" Channel Room for forward delegation, live completion and
// approval feedback, and 3-way Global Brake cancellation.
export class HybridTeamHubBridgeModule implements Module {
  readonly name = "HybridTeamHubBridge";
  readonly dependsOn = [
    "ComputerDaemon",
    "Skydive",
    "HybridCuaCoordinator",
  ] as const;

  readonly #options: HybridTeamHubBridgeOptions;
  readonly #nowMs: () => number;

  #ctx: ModuleContext | undefined;
  #coordinator:
    | Pick<
        HybridCuaCoordinatorModule,
        | "registerDelegationHandler"
        | "registerExternalBrakeHandler"
        | "registerBackgroundStateContributor"
        | "requestBackgroundStateSync"
      >
    | undefined;
  #skydive: HybridSkydiveControl | undefined;
  #stopped = false;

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

  readonly #inFlightHandoffs = new Map<string, Promise<DelegationOutcome>>();
  readonly #trackedHandoffs = new Map<string, TrackedHandoff>();
  readonly #activeRunIds = new Set<string>();
  readonly #canceledRunIds = new Set<string>();
  readonly #pendingDecisionMessageIds = new Set<string>();
  readonly #promptedDecisionMessageIds = new Set<string>();
  #decisionPromptChain: Promise<void> = Promise.resolve();
  readonly #unsubscribe: Array<() => void> = [];
  readonly #sse: HybridTeamHubSseWatcher;

  constructor(options: HybridTeamHubBridgeOptions) {
    this.#options = options;
    this.#nowMs = options.nowMs ?? Date.now;
    this.#sse = new HybridTeamHubSseWatcher({
      teamhub: options.teamhub,
      log: () => this.#ctx?.log,
      isStopped: () => this.#stopped,
      sessionEpoch: () => this.#sessionEpoch,
      roomBindingEpoch: () => this.#roomBindingEpoch,
      brakeEpoch: () => this.#brakeEpoch,
      roomId: () => this.#roomId,
      roomSeq: () => this.#roomSeq,
      setRoomSeq: (seq) => {
        this.#roomSeq = seq;
      },
      trackedHandoffs: this.#trackedHandoffs,
      activeRunIds: this.#activeRunIds,
      canceledRunIds: this.#canceledRunIds,
      pendingDecisionMessageIds: this.#pendingDecisionMessageIds,
      hasActiveWork: () => this.#hasActiveWork(),
      onSessionReset: () => this.#resetRoomSession(),
      onStateChanged: (immediate) => {
        this.#coordinator?.requestBackgroundStateSync(immediate);
      },
      onPendingDecisionCard: (message) => {
        this.#enqueueDecisionPrompt(message);
      },
      injectNote: (payload) => this.#injectNote(payload),
      ...(options.sseReconnectBaseMs !== undefined
        ? { sseReconnectBaseMs: options.sseReconnectBaseMs }
        : {}),
    });
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopped = false;
    this.#coordinator =
      this.#options.coordinator ??
      ctx.get<HybridCuaCoordinatorModule>("HybridCuaCoordinator");
    this.#skydive =
      this.#options.skydive ?? ctx.get<SkydiveHostSupervisorModule>("Skydive");

    this.#unsubscribe.push(
      this.#coordinator.registerDelegationHandler((data) =>
        this.#handleDelegationEvent(data),
      ),
      this.#coordinator.registerExternalBrakeHandler(() =>
        this.#handleGlobalBrake(),
      ),
      this.#coordinator.registerBackgroundStateContributor(() =>
        this.#backgroundStateContribution(),
      ),
      ctx.bus.on("server.changed", () => {
        this.#resetRoomSession();
      }),
      ctx.bus.on("server.moved", () => {
        if (this.#sse.isRunning && this.#roomId) {
          this.#sse.stop();
          this.#sse.ensureRunning();
        }
      }),
    );
  }

  async stop(_reason: StopReason): Promise<void> {
    this.#stopped = true;
    this.#sessionEpoch += 1;
    this.#roomBindingEpoch += 1;
    this.#brakeAbort.abort();
    this.#resolvingRoom = undefined;
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#sse.stop();
    this.#sse.resetCursorTracking();
    this.#boundTenantId = undefined;
    this.#boundActorId = undefined;
    this.#roomId = undefined;
    this.#roomSeq = 0;
    this.#inFlightHandoffs.clear();
    this.#activePostsByBrakeEpoch.clear();
    this.#trackedHandoffs.clear();
    this.#activeRunIds.clear();
    this.#canceledRunIds.clear();
    this.#pendingDecisionMessageIds.clear();
    this.#promptedDecisionMessageIds.clear();
  }

  #resetRoomSession(): void {
    this.#sessionEpoch += 1;
    this.#brakeAbort.abort();
    this.#brakeAbort = new AbortController();
    this.#resolvingRoom = undefined;
    this.#clearBoundRoomState();
    this.#inFlightHandoffs.clear();
    this.#coordinator?.requestBackgroundStateSync(true);
  }

  #clearBoundRoomState(): void {
    this.#roomBindingEpoch += 1;
    this.#sse.stop();
    this.#sse.resetCursorTracking();
    this.#boundTenantId = undefined;
    this.#boundActorId = undefined;
    this.#roomId = undefined;
    this.#roomSeq = 0;
    this.#trackedHandoffs.clear();
    this.#activeRunIds.clear();
    this.#canceledRunIds.clear();
    this.#pendingDecisionMessageIds.clear();
    this.#promptedDecisionMessageIds.clear();
  }

  #rememberPromptedDecision(messageId: string): void {
    this.#promptedDecisionMessageIds.add(messageId);
    while (this.#promptedDecisionMessageIds.size > MAX_PROMPTED_DECISIONS) {
      const oldest = this.#promptedDecisionMessageIds.values().next().value;
      if (oldest === undefined) break;
      this.#promptedDecisionMessageIds.delete(oldest);
    }
  }

  #enqueueDecisionPrompt(message: TeamHubMessage): void {
    const promptDecision = this.#options.promptDecision;
    if (!promptDecision || this.#stopped) return;
    const prompt = extractPendingDecisionPrompt(message, this.#boundActorId);
    if (!prompt || prompt.mode === "unsupported") return;
    if (this.#promptedDecisionMessageIds.has(prompt.messageId)) return;
    this.#rememberPromptedDecision(prompt.messageId);

    const sessionEpoch = this.#sessionEpoch;
    const bindingEpoch = this.#roomBindingEpoch;
    const brakeEpoch = this.#brakeEpoch;
    const isCurrent = (): boolean =>
      !this.#stopped &&
      this.#sessionEpoch === sessionEpoch &&
      this.#roomBindingEpoch === bindingEpoch &&
      this.#brakeEpoch === brakeEpoch &&
      this.#pendingDecisionMessageIds.has(prompt.messageId);

    this.#decisionPromptChain = this.#decisionPromptChain
      .catch(() => {})
      .then(async () => {
        if (!isCurrent()) return;
        let choice: DecisionPromptChoice;
        try {
          choice = await promptDecision(prompt);
        } catch (error) {
          this.#ctx?.log.warn("hybrid_teamhub.decision_prompt_failed", {
            decision_id: prompt.decisionId,
            error: String(error),
          });
          return;
        }
        if (!isCurrent()) return;
        const body = buildDecisionRequest(prompt, choice);
        if (!body) return;
        const res = await this.#options.teamhub.decide(prompt.decisionId, body);
        if (
          this.#stopped ||
          this.#sessionEpoch !== sessionEpoch ||
          this.#roomBindingEpoch !== bindingEpoch
        ) {
          return;
        }
        if (res.ok) {
          this.#ctx?.log.info("hybrid_teamhub.decision_submitted", {
            decision_id: prompt.decisionId,
            kind: prompt.kind,
            decision: body.decision,
          });
          return;
        }
        if (res.status === 401 || res.status === 403) {
          this.#resetRoomSession();
          return;
        }
        this.#ctx?.log.warn("hybrid_teamhub.decision_submit_failed", {
          decision_id: prompt.decisionId,
          kind: prompt.kind,
          status: res.status,
          ...(res.code ? { code: res.code } : {}),
        });
      });
  }

  #hasActiveTrackedOrRunState(): boolean {
    if (this.#activeRunIds.size > 0) return true;
    for (const h of this.#trackedHandoffs.values()) {
      if (h.status === "running" || h.status === "awaiting_approval") {
        return true;
      }
    }
    return false;
  }

  #hasActiveWork(): boolean {
    return (
      this.#inFlightHandoffs.size > 0 || this.#hasActiveTrackedOrRunState()
    );
  }

  #hasAnyActivePosts(): boolean {
    for (const count of this.#activePostsByBrakeEpoch.values()) {
      if (count > 0) return true;
    }
    return false;
  }

  #hasWorkAtOrAfterBrakeEpoch(minBrakeEpoch: number): boolean {
    for (const [epoch, count] of this.#activePostsByBrakeEpoch.entries()) {
      if (epoch >= minBrakeEpoch && count > 0) return true;
    }
    for (const h of this.#trackedHandoffs.values()) {
      if (
        (h.status === "running" || h.status === "awaiting_approval") &&
        (h.brakeEpoch ?? 0) >= minBrakeEpoch
      ) {
        return true;
      }
    }
    return false;
  }

  #backgroundStateContribution(): HybridBackgroundStateContribution {
    const tasks: HybridBackgroundTaskSummary[] = [];
    let activeTaskCount = 0;
    for (const h of this.#trackedHandoffs.values()) {
      if (h.status === "running" || h.status === "awaiting_approval") {
        activeTaskCount += 1;
      }
      if (tasks.length < 32) {
        tasks.push({
          handoffId: h.handoffId,
          ...(h.targetAppOrUrl ? { appOrDomain: h.targetAppOrUrl } : {}),
          status: h.status,
          summary: h.goal.slice(0, 120),
        });
      }
    }
    const awaitingApprovalCount = this.#pendingDecisionMessageIds.size;
    return {
      activeTaskCount: Math.max(activeTaskCount, this.#activeRunIds.size),
      ...(awaitingApprovalCount > 0 ? { awaitingApprovalCount } : {}),
      ...(tasks.length > 0 ? { tasks } : {}),
    };
  }

  async #resolveSkydiveRoom(
    expectedEpoch: number,
  ): Promise<ResolveRoomOutcome> {
    if (this.#resolvingRoom && this.#resolvingRoom.epoch === expectedEpoch) {
      return await this.#resolvingRoom.promise;
    }

    const promise = (async (): Promise<ResolveRoomOutcome> => {
      // Verify the live signed-in identity on every room lookup so tenant or
      // account switches on the same server never post into a stale Room.
      const me = await this.#options.teamhub.me();
      if (this.#stopped || this.#sessionEpoch !== expectedEpoch) {
        return {
          ok: false,
          rejectionCode: "HOST_SESSION_RESET",
          error: "Host session changed while resolving background room.",
        };
      }
      if (!me.ok) {
        if (me.status === 401 || me.status === 403) {
          this.#clearBoundRoomState();
          this.#coordinator?.requestBackgroundStateSync(true);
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
        const cachedRoomId = this.#roomId;
        const bindingEpoch = this.#roomBindingEpoch;
        // If SSE is idle on an already-cached Room with no active tasks or
        // in-flight posts, advance #roomSeq inside this single-flight room
        // resolution so concurrent delegations all wait on the refreshed
        // cursor before posting and stale idle replies never replay.
        if (
          !this.#sse.isRunning &&
          !this.#hasActiveTrackedOrRunState() &&
          !this.#hasAnyActivePosts()
        ) {
          const seqRes =
            await this.#options.teamhub.latestRoomSeq(cachedRoomId);
          if (
            this.#stopped ||
            this.#sessionEpoch !== expectedEpoch ||
            this.#roomBindingEpoch !== bindingEpoch ||
            this.#roomId !== cachedRoomId
          ) {
            return {
              ok: false,
              rejectionCode: "HOST_SESSION_RESET",
              error:
                "Host session changed while reading background room cursor.",
            };
          }
          if (!seqRes.ok) {
            if (seqRes.status === 404) {
              // The cached Channel Room was deleted while idle: clear bound
              // state and fall through to openChannelRoom below.
              this.#clearBoundRoomState();
              this.#coordinator?.requestBackgroundStateSync(true);
            } else {
              if (seqRes.status === 401 || seqRes.status === 403) {
                this.#clearBoundRoomState();
                this.#coordinator?.requestBackgroundStateSync(true);
              }
              return {
                ok: false,
                rejectionCode:
                  seqRes.status === 401 ||
                  seqRes.status === 403 ||
                  seqRes.status === 0
                    ? "HOST_OFFLINE_OR_UNAUTHENTICATED"
                    : "CHANNEL_ROOM_UNAVAILABLE",
                error: `Could not read Skydive background room cursor (status=${String(seqRes.status)}).`,
              };
            }
          } else {
            if (seqRes.value > this.#roomSeq) {
              this.#roomSeq = seqRes.value;
            }
            return { ok: true, roomId: cachedRoomId, bindingEpoch };
          }
        } else {
          return { ok: true, roomId: cachedRoomId, bindingEpoch };
        }
      }

      if (this.#roomId) {
        this.#ctx?.log.info("hybrid_teamhub.account_rebound", {
          actor_changed: this.#boundActorId !== actorId,
          tenant_changed: this.#boundTenantId !== tenantId,
        });
        this.#clearBoundRoomState();
        this.#coordinator?.requestBackgroundStateSync(true);
      }

      const bindingEpochAfterClear = this.#roomBindingEpoch;
      const opened = await this.#options.teamhub.openChannelRoom(
        SKYDIVE_CHANNEL_NAME,
        tenantId,
      );
      if (
        this.#stopped ||
        this.#sessionEpoch !== expectedEpoch ||
        this.#roomBindingEpoch !== bindingEpochAfterClear
      ) {
        return {
          ok: false,
          rejectionCode: "HOST_SESSION_RESET",
          error: "Host session changed while opening background room.",
        };
      }
      if (!opened.ok) {
        return {
          ok: false,
          rejectionCode:
            opened.status === 401 ||
            opened.status === 403 ||
            opened.status === 0
              ? "HOST_OFFLINE_OR_UNAUTHENTICATED"
              : "CHANNEL_ROOM_UNAVAILABLE",
          error: `Could not open Skydive background room (status=${String(opened.status)}).`,
        };
      }
      const seqRes = await this.#options.teamhub.latestRoomSeq(
        opened.value.roomId,
      );
      if (
        this.#stopped ||
        this.#sessionEpoch !== expectedEpoch ||
        this.#roomBindingEpoch !== bindingEpochAfterClear
      ) {
        return {
          ok: false,
          rejectionCode: "HOST_SESSION_RESET",
          error: "Host session changed while reading background room cursor.",
        };
      }
      if (!seqRes.ok) {
        return {
          ok: false,
          rejectionCode:
            seqRes.status === 401 ||
            seqRes.status === 403 ||
            seqRes.status === 0
              ? "HOST_OFFLINE_OR_UNAUTHENTICATED"
              : "CHANNEL_ROOM_UNAVAILABLE",
          error: `Could not read Skydive background room cursor (status=${String(seqRes.status)}).`,
        };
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
    })().finally(() => {
      if (this.#resolvingRoom?.promise === promise) {
        this.#resolvingRoom = undefined;
      }
    });

    this.#resolvingRoom = { epoch: expectedEpoch, promise };
    return await promise;
  }

  async #handleDelegationEvent(raw: unknown): Promise<void> {
    if (this.#stopped || !this.#skydive?.isRunning()) return;
    const validated = this.#validateDelegationEvent(raw);
    if (!validated.ok) {
      if (validated.requestId) {
        await this.#resolveDelegation(validated.requestId, validated.outcome);
      }
      return;
    }

    const req = validated.request;
    const existingInFlight = this.#inFlightHandoffs.get(req.packet.handoffId);
    if (existingInFlight) {
      // Mirror the actual in-flight outcome (e.g. 401 rejection or brake abort)
      // instead of optimistically ACKing accepted: true before enqueue succeeds.
      const outcome = await existingInFlight;
      await this.#resolveDelegation(req.requestId, outcome);
      return;
    }

    const tracked = this.#trackedHandoffs.get(req.packet.handoffId);
    if (tracked) {
      if (
        tracked.status === "running" ||
        tracked.status === "awaiting_approval"
      ) {
        await this.#resolveDelegation(req.requestId, {
          ok: true,
          accepted: true,
          handoffId: req.packet.handoffId,
        });
      } else {
        await this.#resolveDelegation(req.requestId, {
          ok: false,
          accepted: false,
          handoffId: req.packet.handoffId,
          rejectionCode:
            tracked.status === "failed"
              ? "HANDOFF_ALREADY_FAILED"
              : "HANDOFF_ALREADY_COMPLETED",
          error:
            tracked.status === "failed"
              ? "Handoff was already cancelled or failed; use a fresh handoffId to retry."
              : "Handoff already completed.",
        });
      }
      return;
    }

    const sessionEpochAtStart = this.#sessionEpoch;
    const brakeEpochAtStart = this.#brakeEpoch;
    const execution = this.#executeDelegation(
      req,
      sessionEpochAtStart,
      brakeEpochAtStart,
    ).finally(() => {
      if (this.#inFlightHandoffs.get(req.packet.handoffId) === execution) {
        this.#inFlightHandoffs.delete(req.packet.handoffId);
      }
    });
    this.#inFlightHandoffs.set(req.packet.handoffId, execution);

    const outcome = await execution;
    await this.#resolveDelegation(req.requestId, outcome);
  }

  #validateDelegationEvent(raw: unknown):
    | { readonly ok: true; readonly request: ParsedDelegationRequest }
    | {
        readonly ok: false;
        readonly requestId?: string;
        readonly outcome: DelegationOutcome;
      } {
    const req = parseDelegationRequest(raw);
    if (!req) {
      const requestId =
        raw &&
        typeof raw === "object" &&
        typeof (raw as { requestId?: unknown }).requestId === "string"
          ? (raw as { requestId: string }).requestId.trim()
          : "";
      return {
        ok: false,
        ...(requestId ? { requestId } : {}),
        outcome: {
          ok: false,
          accepted: false,
          rejectionCode: "INVALID_HANDOFF_PACKET",
          error: "Malformed delegation event payload.",
        },
      };
    }

    if (
      req.packet.originEngine !== "skydive" ||
      req.packet.handoffDepth > MAX_HANDOFF_DEPTH
    ) {
      return {
        ok: false,
        requestId: req.requestId,
        outcome: {
          ok: false,
          accepted: false,
          handoffId: req.packet.handoffId,
          rejectionCode: "HANDOFF_DEPTH_EXCEEDED",
          error: "Handoff depth exceeds maximum of 1.",
        },
      };
    }

    return { ok: true, request: req };
  }

  #abortedOutcome(
    handoffId: string,
    brakeEpochAtStart: number,
  ): DelegationOutcome {
    return {
      ok: false,
      accepted: false,
      handoffId,
      rejectionCode:
        this.#brakeEpoch !== brakeEpochAtStart
          ? "GLOBAL_BRAKE_ABORTED"
          : "HOST_SESSION_RESET",
      error:
        "Delegation aborted before enqueueing due to brake or session reset.",
    };
  }

  async #executeDelegation(
    req: ParsedDelegationRequest,
    sessionEpochAtStart: number,
    brakeEpochAtStart: number,
  ): Promise<DelegationOutcome> {
    while (this.#brakeDrain) {
      await this.#brakeDrain;
    }
    if (
      this.#stopped ||
      this.#sessionEpoch !== sessionEpochAtStart ||
      this.#brakeEpoch !== brakeEpochAtStart
    ) {
      return this.#abortedOutcome(req.packet.handoffId, brakeEpochAtStart);
    }
    const room = await this.#resolveSkydiveRoom(sessionEpochAtStart);
    while (this.#brakeDrain) {
      await this.#brakeDrain;
    }
    if (
      this.#stopped ||
      this.#sessionEpoch !== sessionEpochAtStart ||
      this.#brakeEpoch !== brakeEpochAtStart
    ) {
      return this.#abortedOutcome(req.packet.handoffId, brakeEpochAtStart);
    }
    if (!room.ok) {
      return {
        ok: false,
        accepted: false,
        handoffId: req.packet.handoffId,
        rejectionCode: room.rejectionCode,
        error: room.error,
      };
    }
    return await this.#postAndCommitDelegation(
      req,
      room.roomId,
      room.bindingEpoch,
      sessionEpochAtStart,
      brakeEpochAtStart,
    );
  }

  async #postAndCommitDelegation(
    req: ParsedDelegationRequest,
    roomId: string,
    bindingEpoch: number,
    sessionEpochAtStart: number,
    brakeEpochAtStart: number,
  ): Promise<DelegationOutcome> {
    const prompt = formatDelegatedPrompt(req);
    const idempotencyKey = toTeamHubIdempotencyKey(req.packet.handoffId);
    const postSignal = this.#brakeAbort.signal;
    this.#activePostsByBrakeEpoch.set(
      brakeEpochAtStart,
      (this.#activePostsByBrakeEpoch.get(brakeEpochAtStart) ?? 0) + 1,
    );
    let posted;
    try {
      posted = await this.#options.teamhub.postMessage(
        roomId,
        idempotencyKey,
        prompt,
        { signal: postSignal },
      );
    } finally {
      const nextCount =
        (this.#activePostsByBrakeEpoch.get(brakeEpochAtStart) ?? 1) - 1;
      if (nextCount <= 0) {
        this.#activePostsByBrakeEpoch.delete(brakeEpochAtStart);
      } else {
        this.#activePostsByBrakeEpoch.set(brakeEpochAtStart, nextCount);
      }
    }

    if (this.#brakeEpoch !== brakeEpochAtStart) {
      if (
        posted.ok &&
        !this.#stopped &&
        this.#sessionEpoch === sessionEpochAtStart &&
        this.#roomBindingEpoch === bindingEpoch &&
        this.#roomId === roomId
      ) {
        const minPostBrakeEpoch = brakeEpochAtStart + 1;
        if (!this.#hasWorkAtOrAfterBrakeEpoch(minPostBrakeEpoch)) {
          // No post-brake work has started yet: serialize cleanup onto
          // #brakeDrain so any upcoming post-brake delegation waits until the
          // late pre-brake run is canceled.
          void this.#runSerializedBrakeCancel(() =>
            this.#cancelLiveRoomRuns(roomId, {
              knownRunIds: new Set<string>(),
              sessionEpoch: sessionEpochAtStart,
              bindingEpoch,
              minPostBrakeEpoch,
            }),
          );
        } else {
          // Post-brake work is already active or posting: TeamHub does not
          // attribute unfinished runs to individual message IDs, so never
          // sweep or add unowned active runs to #canceledRunIds.
          this.#ctx?.log.warn("hybrid_teamhub.late_pre_brake_post_unowned", {
            roomId,
            handoffId: req.packet.handoffId,
          });
        }
      }
      return {
        ok: false,
        accepted: false,
        handoffId: req.packet.handoffId,
        rejectionCode: "GLOBAL_BRAKE_ABORTED",
        error: "Delegation cancelled by global brake.",
      };
    }
    if (
      this.#stopped ||
      this.#sessionEpoch !== sessionEpochAtStart ||
      this.#roomBindingEpoch !== bindingEpoch ||
      this.#roomId !== roomId
    ) {
      return {
        ok: false,
        accepted: false,
        handoffId: req.packet.handoffId,
        rejectionCode: "HOST_SESSION_RESET",
        error: "Host session changed while posting background task.",
      };
    }

    if (!posted.ok) {
      if (
        posted.status === 401 ||
        posted.status === 403 ||
        posted.status === 404
      ) {
        this.#resetRoomSession();
      }
      return {
        ok: false,
        accepted: false,
        handoffId: req.packet.handoffId,
        rejectionCode:
          posted.status === 401 || posted.status === 403 || posted.status === 0
            ? "HOST_OFFLINE_OR_UNAUTHENTICATED"
            : "DELEGATION_POST_FAILED",
        error: `Failed to enqueue background task in TeamHub (status=${String(posted.status)}).`,
      };
    }

    const messageId =
      posted.value && typeof posted.value === "object"
        ? posted.value.messageId
        : undefined;
    this.#trackedHandoffs.set(req.packet.handoffId, {
      handoffId: req.packet.handoffId,
      tier: req.tier,
      goal: req.packet.goal,
      ...(req.packet.targetAppOrUrl
        ? { targetAppOrUrl: req.packet.targetAppOrUrl }
        : {}),
      ...(messageId ? { messageId, sourceMessageIds: [messageId] } : {}),
      brakeEpoch: brakeEpochAtStart,
      status: "running",
      createdAtMs: this.#nowMs(),
    });
    this.#pruneTrackedHandoffs();
    this.#coordinator?.requestBackgroundStateSync(true);
    this.#sse.ensureRunning();

    return {
      ok: true,
      accepted: true,
      handoffId: req.packet.handoffId,
    };
  }

  async #resolveDelegation(
    requestId: string,
    body: DelegationOutcome,
  ): Promise<void> {
    if (!this.#skydive?.isRunning()) return;
    await this.#skydive
      .callHybridRpc("host.resolve_delegation", {
        requestId,
        ok: body.ok,
        accepted: body.accepted,
        ...(body.handoffId ? { handoffId: body.handoffId } : {}),
        ...(body.rejectionCode ? { rejectionCode: body.rejectionCode } : {}),
        ...(body.error ? { error: body.error } : {}),
      })
      .catch(() => {});
  }

  #rememberCanceledRunId(runId: string): void {
    this.#canceledRunIds.add(runId);
    while (this.#canceledRunIds.size > MAX_CANCELED_RUN_IDS) {
      const oldest = this.#canceledRunIds.values().next().value;
      if (oldest === undefined) break;
      this.#canceledRunIds.delete(oldest);
    }
  }

  #runSerializedBrakeCancel(task: () => Promise<void>): Promise<void> {
    const prev = this.#brakeDrain ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(task)
      .finally(() => {
        if (this.#brakeDrain === next) {
          this.#brakeDrain = undefined;
        }
      });
    this.#brakeDrain = next;
    return next;
  }

  async #handleGlobalBrake(): Promise<void> {
    this.#brakeEpoch += 1;
    const minPostBrakeEpoch = this.#brakeEpoch;
    this.#brakeAbort.abort();
    this.#brakeAbort = new AbortController();
    const sessionEpoch = this.#sessionEpoch;
    const bindingEpoch = this.#roomBindingEpoch;
    const roomId = this.#roomId;
    const runIdsToCancel = new Set<string>(this.#activeRunIds);
    for (const runId of runIdsToCancel) {
      this.#rememberCanceledRunId(runId);
    }
    this.#activeRunIds.clear();
    this.#pendingDecisionMessageIds.clear();
    for (const h of this.#trackedHandoffs.values()) {
      if (h.status === "running" || h.status === "awaiting_approval") {
        h.status = "failed";
      }
    }
    this.#coordinator?.requestBackgroundStateSync(true);

    if (!roomId) return;
    await this.#runSerializedBrakeCancel(() =>
      this.#cancelLiveRoomRuns(roomId, {
        knownRunIds: runIdsToCancel,
        sessionEpoch,
        bindingEpoch,
        minPostBrakeEpoch,
      }),
    );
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
    const liveStatuses = await this.#options.teamhub
      .listRoomRunStatuses(roomId)
      .catch(() => undefined);

    // Fence against session reset or tenant/account rebind while awaiting:
    // never mutate #canceledRunIds or cancel runs belonging to a newer room.
    if (
      this.#stopped ||
      this.#sessionEpoch !== fence.sessionEpoch ||
      this.#roomBindingEpoch !== fence.bindingEpoch ||
      this.#roomId !== roomId
    ) {
      return;
    }

    // Post-brake delegations serialize behind #brakeDrain before calling
    // postMessage, while any still-settling pre-brake post has epoch <
    // minPostBrakeEpoch. Only sweep room-wide active runs when no post-brake
    // work (>= minPostBrakeEpoch) is active or posting.
    const postBrakeWorkActive = this.#hasWorkAtOrAfterBrakeEpoch(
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
      if (this.#activeRunIds.delete(runId)) {
        removedActiveRun = true;
      }
    }
    if (removedActiveRun) {
      this.#coordinator?.requestBackgroundStateSync(true);
    }

    const results = await Promise.allSettled(
      [...runIdsToCancel].map((runId) =>
        this.#options.teamhub.cancelRoomRun(roomId, runId, randomUUID()),
      ),
    );
    for (const res of results) {
      if (res.status === "rejected") {
        this.#ctx?.log.warn("hybrid_teamhub.cancel_run_failed", {
          roomId,
          error: String(res.reason),
        });
      } else if (!res.value.ok) {
        this.#ctx?.log.warn("hybrid_teamhub.cancel_run_rejected", {
          roomId,
          status: res.value.status,
          ...(res.value.code ? { code: res.value.code } : {}),
        });
      }
    }
  }

  async #injectNote(payload: BackgroundNotePayload): Promise<void> {
    if (this.#stopped || !this.#skydive?.isRunning()) return;
    await this.#skydive
      .callHybridRpc("session.inject_background_note", {
        ...(payload.handoffId ? { handoffId: payload.handoffId } : {}),
        kind: payload.kind,
        summary: payload.summary,
        ...(payload.speak !== undefined ? { speak: payload.speak } : {}),
      })
      .catch(() => {});
  }

  #pruneTrackedHandoffs(): void {
    while (this.#trackedHandoffs.size > 32) {
      const oldest = this.#trackedHandoffs.keys().next().value;
      if (oldest === undefined) break;
      this.#trackedHandoffs.delete(oldest);
    }
  }
}
