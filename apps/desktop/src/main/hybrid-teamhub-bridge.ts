import type {
  HybridBackgroundStateContribution,
  HybridBackgroundTaskSummary,
  HybridCuaCoordinatorModule,
  HybridSkydiveControl,
} from "./hybrid-cua-coordinator.js";
import {
  HybridDecisionPromptQueue,
  type DecisionPromptChoice,
  type PendingDecisionPrompt,
} from "./hybrid-decision-approval.js";
import {
  MAX_HANDOFF_DEPTH,
  formatDelegatedPrompt,
  parseDelegationRequest,
  toTeamHubIdempotencyKey,
  type BackgroundNotePayload,
  type DelegationOutcome,
  type ParsedDelegationRequest,
  type TrackedHandoff,
} from "./hybrid-delegation-protocol.js";
import { HybridRoomSession } from "./hybrid-room-session.js";
import { HybridTeamHubSseWatcher } from "./hybrid-teamhub-sse.js";
import type { HybridTeamHub } from "./imessage-teamhub.js";
import type { Module, ModuleContext, StopReason } from "./modules.js";
import type { SkydiveHostSupervisorModule } from "./skydive-host-supervisor.js";

export type { HandoffPacketV1 } from "./hybrid-delegation-protocol.js";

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
  readonly decisionRetryDelayMs?: number;
  readonly nowMs?: () => number;
  readonly sseReconnectBaseMs?: number;
}

// Thin lifecycle coordinator bridging Skydive foreground IPC v2 and TeamHub's
// hidden internal `"skydive"` Channel Room for forward delegation, live SSE
// feedback, native decision prompts, and 3-way Global Brake cancellation.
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

  readonly #inFlightHandoffs = new Map<string, Promise<DelegationOutcome>>();
  readonly #trackedHandoffs = new Map<string, TrackedHandoff>();
  readonly #activeRunIds = new Set<string>();
  readonly #canceledRunIds = new Set<string>();
  readonly #pendingDecisionMessageIds = new Set<string>();
  readonly #unsubscribe: Array<() => void> = [];
  readonly #session: HybridRoomSession;
  readonly #decisions: HybridDecisionPromptQueue;
  readonly #sse: HybridTeamHubSseWatcher;

  constructor(options: HybridTeamHubBridgeOptions) {
    this.#options = options;
    this.#nowMs = options.nowMs ?? Date.now;
    this.#session = new HybridRoomSession({
      teamhub: options.teamhub,
      log: () => this.#ctx?.log,
      isStopped: () => this.#stopped,
      isSseRunning: () => this.#sse.isRunning,
      trackedHandoffs: this.#trackedHandoffs,
      activeRunIds: this.#activeRunIds,
      canceledRunIds: this.#canceledRunIds,
      pendingDecisionMessageIds: this.#pendingDecisionMessageIds,
      onGlobalBrake: () => {
        this.#sse.stop();
      },
      onRoomBoundCleared: () => {
        this.#sse.stop();
        this.#sse.resetCursorTracking();
        this.#decisions.clear();
      },
      onSessionResetExtra: () => {
        this.#inFlightHandoffs.clear();
      },
      onStateChanged: (immediate) => {
        this.#coordinator?.requestBackgroundStateSync(immediate);
      },
    });
    this.#decisions = new HybridDecisionPromptQueue({
      teamhub: options.teamhub,
      log: () => this.#ctx?.log,
      isStopped: () => this.#stopped,
      sessionEpoch: () => this.#session.sessionEpoch,
      roomBindingEpoch: () => this.#session.roomBindingEpoch,
      brakeEpoch: () => this.#session.brakeEpoch,
      roomId: () => this.#session.roomId,
      boundActorId: () => this.#session.boundActorId,
      pendingDecisionMessageIds: this.#pendingDecisionMessageIds,
      ...(options.promptDecision
        ? { promptDecision: options.promptDecision }
        : {}),
      ...(options.decisionRetryDelayMs !== undefined
        ? { transientRetryDelayMs: options.decisionRetryDelayMs }
        : {}),
      onUnauthorized: () => this.#session.resetSession(),
      onDecisionAlreadyResolved: (messageId, card) =>
        this.#sse.resolveDecisionCard(messageId, card),
      onDecisionUnrecoverable: (messageId, summary) =>
        this.#sse.failDecisionCard(messageId, summary),
    });
    this.#sse = new HybridTeamHubSseWatcher({
      teamhub: options.teamhub,
      log: () => this.#ctx?.log,
      isStopped: () => this.#stopped,
      sessionEpoch: () => this.#session.sessionEpoch,
      roomBindingEpoch: () => this.#session.roomBindingEpoch,
      brakeEpoch: () => this.#session.brakeEpoch,
      roomId: () => this.#session.roomId,
      boundActorId: () => this.#session.boundActorId,
      roomSeq: () => this.#session.roomSeq,
      setRoomSeq: (seq) => {
        this.#session.setRoomSeq(seq);
      },
      trackedHandoffs: this.#trackedHandoffs,
      activeRunIds: this.#activeRunIds,
      canceledRunIds: this.#canceledRunIds,
      pendingDecisionMessageIds: this.#pendingDecisionMessageIds,
      hasActiveWork: () => this.#hasActiveWork(),
      onSessionReset: () => this.#session.resetSession(),
      onStateChanged: (immediate) => {
        this.#coordinator?.requestBackgroundStateSync(immediate);
      },
      onPendingDecisionCard: (message) => {
        this.#decisions.enqueue(message);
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
        this.#session.handleGlobalBrake(),
      ),
      this.#coordinator.registerBackgroundStateContributor(() =>
        this.#backgroundStateContribution(),
      ),
      ctx.bus.on("server.changed", () => {
        this.#session.resetSession();
      }),
      ctx.bus.on("server.moved", () => {
        if (this.#sse.isRunning && this.#session.roomId) {
          this.#sse.stop();
          this.#sse.ensureRunning();
        }
      }),
    );
  }

  async stop(_reason: StopReason): Promise<void> {
    this.#stopped = true;
    this.#session.stop();
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#sse.stop();
    this.#sse.resetCursorTracking();
    this.#decisions.clear();
    this.#inFlightHandoffs.clear();
    this.#trackedHandoffs.clear();
    this.#activeRunIds.clear();
    this.#canceledRunIds.clear();
    this.#pendingDecisionMessageIds.clear();
  }

  #hasActiveWork(): boolean {
    return (
      this.#inFlightHandoffs.size > 0 ||
      this.#session.hasActiveTrackedOrRunState()
    );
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
      const outcome = await existingInFlight;
      await this.#resolveDelegation(req.requestId, outcome);
      return;
    }

    const tracked = this.#trackedHandoffs.get(req.packet.handoffId);
    if (tracked) {
      await this.#resolveDelegation(
        req.requestId,
        tracked.status === "running" || tracked.status === "awaiting_approval"
          ? { ok: true, accepted: true, handoffId: req.packet.handoffId }
          : {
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
            },
      );
      return;
    }

    const sessionEpochAtStart = this.#session.sessionEpoch;
    const brakeEpochAtStart = this.#session.brakeEpoch;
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
        this.#session.brakeEpoch !== brakeEpochAtStart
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
    await this.#session.waitForBrakeDrain();
    if (
      this.#stopped ||
      this.#session.sessionEpoch !== sessionEpochAtStart ||
      this.#session.brakeEpoch !== brakeEpochAtStart
    ) {
      return this.#abortedOutcome(req.packet.handoffId, brakeEpochAtStart);
    }
    const room = await this.#session.resolveSkydiveRoom(sessionEpochAtStart);
    await this.#session.waitForBrakeDrain();
    if (
      this.#stopped ||
      this.#session.sessionEpoch !== sessionEpochAtStart ||
      this.#session.brakeEpoch !== brakeEpochAtStart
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
    const postSignal = this.#session.brakeSignal;
    this.#session.trackPostStart(brakeEpochAtStart);
    let posted;
    try {
      posted = await this.#options.teamhub.postMessage(
        roomId,
        idempotencyKey,
        prompt,
        { signal: postSignal },
      );
    } finally {
      this.#session.trackPostEnd(brakeEpochAtStart);
    }

    if (this.#session.brakeEpoch !== brakeEpochAtStart) {
      if (
        posted.ok &&
        this.#session.isRoomCurrent(sessionEpochAtStart, bindingEpoch, roomId)
      ) {
        const minPostBrakeEpoch = brakeEpochAtStart + 1;
        if (!this.#session.hasWorkAtOrAfterBrakeEpoch(minPostBrakeEpoch)) {
          void this.#session.enqueueBrakeCancel(roomId, {
            knownRunIds: new Set<string>(),
            sessionEpoch: sessionEpochAtStart,
            bindingEpoch,
            minPostBrakeEpoch,
          });
        } else {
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
      !this.#session.isRoomCurrent(sessionEpochAtStart, bindingEpoch, roomId)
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
        this.#session.resetSession();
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

    return { ok: true, accepted: true, handoffId: req.packet.handoffId };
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
