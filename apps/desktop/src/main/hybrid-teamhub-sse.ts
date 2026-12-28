import { isNonBlockingDecisionCard } from "./hybrid-decision-approval.js";
import {
  extractHandoffIdTag,
  summarizeAgentMessage,
  type BackgroundNotePayload,
  type TrackedHandoff,
} from "./hybrid-delegation-protocol.js";
import {
  TeamHubStreamError,
  type HybridTeamHub,
  type TeamHubMessage,
  type TeamHubRoomEvent,
} from "./imessage-teamhub.js";
import type { Logger } from "./log.js";

const SSE_RECONNECT_BASE_MS = 1_000;
const SSE_RECONNECT_MAX_MS = 15_000;
const MAX_PROCESSED_MESSAGE_IDS = 128;

export interface HybridSseWatcherHost {
  readonly teamhub: HybridTeamHub;
  readonly log: () => Logger | undefined;
  readonly isStopped: () => boolean;
  readonly sessionEpoch: () => number;
  readonly roomBindingEpoch: () => number;
  readonly brakeEpoch: () => number;
  readonly roomId: () => string | undefined;
  readonly roomSeq: () => number;
  readonly setRoomSeq: (seq: number) => void;
  readonly trackedHandoffs: Map<string, TrackedHandoff>;
  readonly activeRunIds: Set<string>;
  readonly canceledRunIds: Set<string>;
  readonly pendingDecisionMessageIds: Set<string>;
  readonly hasActiveWork: () => boolean;
  readonly onSessionReset: () => void;
  readonly onStateChanged: (immediate: boolean) => void;
  readonly onPendingDecisionCard?: (message: TeamHubMessage) => void;
  readonly injectNote: (payload: BackgroundNotePayload) => Promise<void>;
  readonly sseReconnectBaseMs?: number;
}

// Watches full-replay TeamHub SSE events for the active Skydive Channel Room,
// reducing run status transitions, approval cards, and agent replies into
// tracked handoff state and Skydive background notes.
export class HybridTeamHubSseWatcher {
  readonly #host: HybridSseWatcherHost;
  readonly #reconnectBaseMs: number;
  readonly #processedMessageIds = new Set<string>();
  readonly #decisionCardHandoffs = new Map<string, string>();
  #abort: AbortController | undefined;

  constructor(host: HybridSseWatcherHost) {
    this.#host = host;
    this.#reconnectBaseMs = host.sseReconnectBaseMs ?? SSE_RECONNECT_BASE_MS;
  }

  get isRunning(): boolean {
    return this.#abort !== undefined;
  }

  ensureRunning(): void {
    if (this.#host.isStopped() || this.#abort || !this.#host.roomId()) return;
    const abort = new AbortController();
    const sessionEpoch = this.#host.sessionEpoch();
    const bindingEpoch = this.#host.roomBindingEpoch();
    this.#abort = abort;
    void this.#runLoop(abort, sessionEpoch, bindingEpoch);
  }

  stop(): void {
    if (this.#abort) {
      const prev = this.#abort;
      this.#abort = undefined;
      prev.abort();
    }
  }

  resetCursorTracking(): void {
    this.#processedMessageIds.clear();
    this.#decisionCardHandoffs.clear();
  }

  #isStale(
    sessionEpoch: number,
    bindingEpoch: number,
    signal?: AbortSignal,
  ): boolean {
    return (
      this.#host.isStopped() ||
      Boolean(signal?.aborted) ||
      this.#host.sessionEpoch() !== sessionEpoch ||
      this.#host.roomBindingEpoch() !== bindingEpoch
    );
  }

  #rememberProcessedMessage(messageId: string): void {
    this.#processedMessageIds.add(messageId);
    while (this.#processedMessageIds.size > MAX_PROCESSED_MESSAGE_IDS) {
      const oldest = this.#processedMessageIds.values().next().value;
      if (oldest === undefined) break;
      this.#processedMessageIds.delete(oldest);
    }
  }

  #rememberDecisionCardHandoff(cardMessageId: string, handoffId: string): void {
    this.#decisionCardHandoffs.set(cardMessageId, handoffId);
    while (this.#decisionCardHandoffs.size > MAX_PROCESSED_MESSAGE_IDS) {
      const oldest = this.#decisionCardHandoffs.keys().next().value;
      if (oldest === undefined) break;
      this.#decisionCardHandoffs.delete(oldest);
    }
  }

  async #runLoop(
    abort: AbortController,
    sessionEpoch: number,
    bindingEpoch: number,
  ): Promise<void> {
    const signal = abort.signal;
    let backoffMs = this.#reconnectBaseMs;
    try {
      while (
        !this.#isStale(sessionEpoch, bindingEpoch, signal) &&
        this.#host.roomId()
      ) {
        const roomId = this.#host.roomId()!;
        try {
          for await (const rawEvent of this.#host.teamhub.events(
            roomId,
            this.#host.roomSeq(),
            signal,
          )) {
            if (this.#isStale(sessionEpoch, bindingEpoch, signal)) return;
            backoffMs = this.#reconnectBaseMs;
            if (rawEvent.event === "session.expired") {
              this.#host.log()?.warn("hybrid_teamhub.sse_session_expired");
              this.#host.onSessionReset();
              return;
            }
            // Ignore non-room.event frames (e.g. resource.invalidated for other
            // Rooms) so foreign room_seq values never corrupt this Room's cursor.
            if (rawEvent.event !== "room.event") {
              continue;
            }
            await this.#handleRoomEvent(
              roomId,
              sessionEpoch,
              bindingEpoch,
              signal,
              rawEvent.data,
            );
          }
        } catch (error) {
          if (this.#isStale(sessionEpoch, bindingEpoch, signal)) return;
          if (
            error instanceof TeamHubStreamError &&
            (error.status === 401 ||
              error.status === 403 ||
              error.status === 404)
          ) {
            this.#host.log()?.warn("hybrid_teamhub.sse_auth_stopped", {
              status: error.status,
            });
            this.#host.onSessionReset();
            return;
          }
          this.#host.log()?.warn("hybrid_teamhub.sse_error", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (
          !this.#host.hasActiveWork() &&
          this.#host.pendingDecisionMessageIds.size === 0
        ) {
          return;
        }
        if (signal.aborted) return;
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          }, backoffMs);
          timer.unref?.();
          signal.addEventListener("abort", onAbort, { once: true });
        });
        backoffMs = Math.min(SSE_RECONNECT_MAX_MS, backoffMs * 2);
      }
    } finally {
      // Clear #abort synchronously on loop exit before the returned promise
      // settles, so a concurrent postMessage microtask calling ensureRunning()
      // immediately observes that the idle stream has ended and opens a new one.
      if (this.#abort === abort) {
        this.#abort = undefined;
      }
    }
  }

  async #handleRoomEvent(
    roomId: string,
    sessionEpoch: number,
    bindingEpoch: number,
    signal: AbortSignal,
    rawData: string,
  ): Promise<void> {
    let env: TeamHubRoomEvent;
    try {
      env = JSON.parse(rawData) as TeamHubRoomEvent;
    } catch {
      return;
    }
    if (env.room_id !== roomId) return;
    if (
      typeof env.room_seq !== "number" ||
      env.room_seq <= this.#host.roomSeq()
    ) {
      return;
    }
    this.#host.setRoomSeq(env.room_seq);

    if (env.event_type === "agent_run.status_changed") {
      await this.#handleRunStatusChanged(
        roomId,
        sessionEpoch,
        bindingEpoch,
        signal,
        env.payload,
      );
      return;
    }
    if (env.event_type === "message.created") {
      await this.#handleMessageCreated(env.payload);
      return;
    }
    if (env.event_type === "card.changed") {
      await this.#handleCardChanged(
        roomId,
        sessionEpoch,
        bindingEpoch,
        signal,
        env.payload,
      );
    }
  }

  async #handleRunStatusChanged(
    roomId: string,
    sessionEpoch: number,
    bindingEpoch: number,
    signal: AbortSignal,
    rawPayload: unknown,
  ): Promise<void> {
    const payload = rawPayload as {
      run?: { run_id?: string; status?: string; stop_reason?: string };
    };
    const run = payload?.run;
    if (!run?.run_id) return;

    // Ignore late presentation/abort events from runs already canceled by
    // Global Brake so they can never re-enter activeRunIds or kill a newer
    // post-brake delegation. Defensively prune any stale activeRunIds entry.
    if (this.#host.canceledRunIds.has(run.run_id)) {
      if (this.#host.activeRunIds.delete(run.run_id)) {
        this.#host.onStateChanged(this.#host.activeRunIds.size === 0);
      }
      return;
    }

    if (run.status === "active") {
      this.#host.activeRunIds.add(run.run_id);
      this.#host.onStateChanged(false);
      return;
    }

    this.#host.activeRunIds.delete(run.run_id);
    if (run.status === "aborted" || run.status === "completed") {
      const brakeEpoch = this.#host.brakeEpoch();
      const candidates =
        run.status === "aborted"
          ? this.#activeHandoffs()
          : this.#activeHandoffs().filter((h) => h.status === "running");

      if (candidates.length > 0) {
        const matched = await this.#resolveHandoffsOwnedByTerminalRun(
          roomId,
          run.run_id,
          run.status,
          candidates,
          sessionEpoch,
          bindingEpoch,
          brakeEpoch,
          signal,
        );
        if (matched === undefined) return;
        const stillEligible = matched.filter((h) =>
          run.status === "aborted"
            ? h.status === "running" || h.status === "awaiting_approval"
            : h.status === "running",
        );
        if (stillEligible.length > 0) {
          const fence = { sessionEpoch, bindingEpoch, brakeEpoch, signal };
          if (run.status === "aborted") {
            const summary = run.stop_reason
              ? `Background task stopped (${run.stop_reason}).`
              : "Background task was cancelled.";
            await this.#failHandoffs(stillEligible, summary, fence);
          } else {
            await this.#completeSilentHandoffs(stillEligible, fence);
          }
          if (
            this.#isStale(sessionEpoch, bindingEpoch, signal) ||
            this.#host.brakeEpoch() !== brakeEpoch
          ) {
            return;
          }
        }
      }
    }

    if (this.#host.activeRunIds.size === 0 && !this.#host.hasActiveWork()) {
      this.#host.pendingDecisionMessageIds.clear();
    }
    this.#host.onStateChanged(this.#host.activeRunIds.size === 0);
  }

  // Uses TeamHub's GET /v0/rooms/:roomId/runtime-presentation-runs?message_id=
  // contract: unfinished runs always appear, whereas a terminal run appears if
  // and only if the queried message_id is a source or published message of that
  // exact run. This resolves exact run <-> handoff ownership without mis-failing
  // or prematurely completing newer back-to-back / steering / queued handoffs.
  async #resolveHandoffsOwnedByTerminalRun(
    roomId: string,
    terminalRunId: string,
    terminalStatus: "aborted" | "completed",
    candidates: readonly TrackedHandoff[],
    sessionEpoch: number,
    bindingEpoch: number,
    brakeEpoch: number,
    signal: AbortSignal,
  ): Promise<TrackedHandoff[] | undefined> {
    const withSourceIds: Array<{
      readonly handoff: TrackedHandoff;
      readonly messageIds: readonly string[];
    }> = [];
    const withoutMessageId: TrackedHandoff[] = [];
    for (const handoff of candidates) {
      const ids =
        handoff.sourceMessageIds && handoff.sourceMessageIds.length > 0
          ? handoff.sourceMessageIds
          : handoff.messageId
            ? [handoff.messageId]
            : [];
      if (ids.length > 0) {
        withSourceIds.push({ handoff, messageIds: ids });
      } else {
        withoutMessageId.push(handoff);
      }
    }
    const matched: TrackedHandoff[] = [];

    if (withSourceIds.length > 0) {
      const results = await Promise.all(
        withSourceIds.map(async ({ handoff, messageIds }) => ({
          handoff,
          res: await this.#host.teamhub
            .listRoomRuntimePresentationRuns(roomId, { messageIds })
            .catch(() => undefined),
        })),
      );
      if (
        this.#isStale(sessionEpoch, bindingEpoch, signal) ||
        this.#host.brakeEpoch() !== brakeEpoch
      ) {
        return undefined;
      }
      for (const { handoff, res } of results) {
        if (!res?.ok) continue;
        for (const item of res.value.items) {
          if (
            item.status === "active" &&
            item.run_id &&
            !this.#host.canceledRunIds.has(item.run_id)
          ) {
            this.#host.activeRunIds.add(item.run_id);
          }
        }
        const linked = res.value.items.some(
          (item) =>
            item.run_id === terminalRunId && item.status === terminalStatus,
        );
        if (linked) {
          matched.push(handoff);
        }
      }
    }

    if (withoutMessageId.length > 0 && this.#host.activeRunIds.size === 0) {
      const liveRuns = await this.#host.teamhub
        .listRoomRuntimePresentationRuns(roomId)
        .catch(() => undefined);
      if (
        this.#isStale(sessionEpoch, bindingEpoch, signal) ||
        this.#host.brakeEpoch() !== brakeEpoch
      ) {
        return undefined;
      }
      if (liveRuns?.ok) {
        for (const item of liveRuns.value.items) {
          if (
            item.status === "active" &&
            item.run_id &&
            !this.#host.canceledRunIds.has(item.run_id)
          ) {
            this.#host.activeRunIds.add(item.run_id);
          }
        }
        if (this.#host.activeRunIds.size === 0) {
          matched.push(...withoutMessageId);
        }
      }
    }

    return matched;
  }

  async #handleMessageCreated(rawPayload: unknown): Promise<void> {
    const payload = rawPayload as { message?: TeamHubMessage };
    const message = payload?.message;
    if (!message) return;

    if (
      message.card?.intent === "decision_requested" &&
      message.card.status === "pending"
    ) {
      if (isNonBlockingDecisionCard(message.card)) {
        return;
      }
      await this.#handlePendingDecisionCard(message);
      return;
    }

    // Track hidden agent_runtime messages emitted when a resolved decision card
    // wakes a continuation run so terminal run ownership lookup matches both
    // the original prompt message and post-approval continuation runs.
    if (
      message.message_kind === "agent_runtime" &&
      message.card_context_message_id
    ) {
      const handoffId = this.#decisionCardHandoffs.get(
        message.card_context_message_id,
      );
      const handoff = handoffId
        ? this.#host.trackedHandoffs.get(handoffId)
        : undefined;
      if (handoff && message.id) {
        const ids =
          handoff.sourceMessageIds ??
          (handoff.messageId ? [handoff.messageId] : []);
        if (!ids.includes(message.id)) {
          ids.push(message.id);
        }
        handoff.sourceMessageIds = ids;
      }
      return;
    }

    // Ignore room_notice (e.g. web_site_access) and non-conversation messages
    // so system notices never prematurely complete a running task.
    if (message.message_kind && message.message_kind !== "conversation") {
      return;
    }

    if (message.author?.kind === "agent" && !message.card) {
      if (this.#processedMessageIds.has(message.id)) return;
      if (message.continues === true) {
        this.#rememberProcessedMessage(message.id);
        const matched = this.#matchHandoffForMessage(message);
        await this.#host.injectNote({
          ...(matched ? { handoffId: matched.handoffId } : {}),
          kind: "progress",
          summary: summarizeAgentMessage(message),
          speak: false,
        });
        return;
      }
      await this.#handleAgentFinalMessage(message);
    }
  }

  async #handlePendingDecisionCard(message: TeamHubMessage): Promise<void> {
    this.#host.pendingDecisionMessageIds.add(message.id);
    const active = this.#oldestActiveHandoff();
    if (active) {
      active.status = "awaiting_approval";
      this.#rememberDecisionCardHandoff(message.id, active.handoffId);
    }
    this.#host.onStateChanged(true);
    const title =
      message.card?.intent === "decision_requested"
        ? message.card.title.slice(0, 200)
        : "Approval required";
    await this.#host.injectNote({
      ...(active ? { handoffId: active.handoffId } : {}),
      kind: "approval_needed",
      summary: `Background task needs your approval: ${title}`,
      speak: true,
    });
    this.#host.onPendingDecisionCard?.(message);
  }

  async #handleAgentFinalMessage(message: TeamHubMessage): Promise<void> {
    this.#rememberProcessedMessage(message.id);
    const matched = this.#matchHandoffForMessage(message);
    if (matched) {
      matched.status = "completed";
    }
    if (!this.#host.hasActiveWork()) {
      this.#host.pendingDecisionMessageIds.clear();
    }
    this.#host.onStateChanged(true);
    await this.#host.injectNote({
      ...(matched ? { handoffId: matched.handoffId } : {}),
      kind: "completed",
      summary: summarizeAgentMessage(message),
      speak: true,
    });
  }

  async #handleCardChanged(
    roomId: string,
    sessionEpoch: number,
    bindingEpoch: number,
    signal: AbortSignal,
    rawPayload: unknown,
  ): Promise<void> {
    const payload = rawPayload as { message_id?: string };
    const messageId = payload?.message_id;
    if (!messageId || !this.#host.pendingDecisionMessageIds.has(messageId)) {
      return;
    }
    const brakeEpoch = this.#host.brakeEpoch();
    const fetched = await this.#host.teamhub.getMessage(roomId, messageId);
    if (
      this.#isStale(sessionEpoch, bindingEpoch, signal) ||
      this.#host.brakeEpoch() !== brakeEpoch
    ) {
      return;
    }
    const resolvedCard =
      fetched.ok && fetched.value.card?.intent === "decision_requested"
        ? fetched.value.card
        : undefined;
    const resolved =
      (resolvedCard !== undefined && resolvedCard.status !== "pending") ||
      (!fetched.ok && fetched.status === 404);
    if (resolved) {
      this.#host.pendingDecisionMessageIds.delete(messageId);
      const isNonWakingDenial =
        resolvedCard?.kind === "room_creation" &&
        resolvedCard.status === "denied";
      const ownerHandoffId = this.#decisionCardHandoffs.get(messageId);
      if (ownerHandoffId) {
        let ownerHasOtherPendingCard = false;
        for (const pendingId of this.#host.pendingDecisionMessageIds) {
          if (this.#decisionCardHandoffs.get(pendingId) === ownerHandoffId) {
            ownerHasOtherPendingCard = true;
            break;
          }
        }
        if (!ownerHasOtherPendingCard) {
          const owner = this.#host.trackedHandoffs.get(ownerHandoffId);
          if (owner?.status === "awaiting_approval") {
            if (isNonWakingDenial && this.#host.activeRunIds.size === 0) {
              // TeamHub never wakes an Agent on room_creation denial; settle
              // the handoff cleanly instead of stranding it in "running".
              owner.status = "failed";
              this.#host.onStateChanged(true);
              await this.#host.injectNote({
                handoffId: owner.handoffId,
                kind: "failed",
                summary: "Background room creation was declined.",
                speak: false,
              });
              return;
            }
            owner.status = "running";
          }
        }
      } else if (this.#host.pendingDecisionMessageIds.size === 0) {
        for (const h of this.#host.trackedHandoffs.values()) {
          if (h.status === "awaiting_approval") {
            h.status = "running";
          }
        }
      }
      this.#host.onStateChanged(true);
    }
  }

  async #failHandoffs(
    handoffs: readonly TrackedHandoff[],
    summary: string,
    fence: {
      readonly sessionEpoch: number;
      readonly bindingEpoch: number;
      readonly brakeEpoch: number;
      readonly signal: AbortSignal;
    },
  ): Promise<void> {
    for (const target of handoffs) {
      if (
        this.#isStale(fence.sessionEpoch, fence.bindingEpoch, fence.signal) ||
        this.#host.brakeEpoch() !== fence.brakeEpoch
      ) {
        return;
      }
      if (
        target.status !== "running" &&
        target.status !== "awaiting_approval"
      ) {
        continue;
      }
      target.status = "failed";
      await this.#host.injectNote({
        handoffId: target.handoffId,
        kind: "failed",
        summary,
        speak: false,
      });
    }
  }

  async #completeSilentHandoffs(
    handoffs: readonly TrackedHandoff[],
    fence: {
      readonly sessionEpoch: number;
      readonly bindingEpoch: number;
      readonly brakeEpoch: number;
      readonly signal: AbortSignal;
    },
  ): Promise<void> {
    for (const target of handoffs) {
      if (
        this.#isStale(fence.sessionEpoch, fence.bindingEpoch, fence.signal) ||
        this.#host.brakeEpoch() !== fence.brakeEpoch
      ) {
        return;
      }
      if (target.status !== "running") {
        continue;
      }
      target.status = "completed";
      await this.#host.injectNote({
        handoffId: target.handoffId,
        kind: "completed",
        summary: `Background task completed: ${target.goal.slice(0, 200)}`,
        speak: true,
      });
    }
  }

  #matchHandoffForMessage(message: TeamHubMessage): TrackedHandoff | undefined {
    const taggedId = extractHandoffIdTag(message.raw_message ?? "");
    return (
      (taggedId ? this.#host.trackedHandoffs.get(taggedId) : undefined) ??
      this.#oldestActiveHandoff()
    );
  }

  #activeHandoffs(): TrackedHandoff[] {
    const result: TrackedHandoff[] = [];
    for (const h of this.#host.trackedHandoffs.values()) {
      if (h.status === "running" || h.status === "awaiting_approval") {
        result.push(h);
      }
    }
    return result;
  }

  #oldestActiveHandoff(): TrackedHandoff | undefined {
    let awaitingFallback: TrackedHandoff | undefined;
    for (const h of this.#host.trackedHandoffs.values()) {
      if (h.status === "running") {
        return h;
      }
      if (!awaitingFallback && h.status === "awaiting_approval") {
        awaitingFallback = h;
      }
    }
    return awaitingFallback;
  }
}
