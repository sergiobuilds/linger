import {
  extractHandoffIdTag,
  summarizeAgentMessage,
  type BackgroundNotePayload,
  type TrackedHandoff,
} from "./hybrid-delegation-protocol.js";
import {
  TeamHubStreamError,
  type HybridTeamHub,
  type TeamHubDecisionCard,
  type TeamHubMessage,
  type TeamHubRoomEvent,
} from "./imessage-teamhub.js";
import type { Logger } from "./log.js";

const SSE_RECONNECT_BASE_MS = 1_000;
const SSE_RECONNECT_MAX_MS = 15_000;
const MAX_PROCESSED_MESSAGE_IDS = 128;

function handoffSourceMessageIds(handoff: TrackedHandoff): readonly string[] {
  if (handoff.sourceMessageIds && handoff.sourceMessageIds.length > 0) {
    return handoff.sourceMessageIds;
  }
  return handoff.messageId ? [handoff.messageId] : [];
}

const NON_BLOCKING_PROFILE_SETUP_KINDS = new Set<TeamHubDecisionCard["kind"]>([
  "profile_setup_apps",
  "profile_setup_web_search",
  "profile_setup_sources",
]);

// Non-blocking cards never pause a Skydive background Run and never wake an
// Agent when answered (`apps/teamhub/internal/typedcard/decisions.go:799-806`).
export function isNonBlockingDecisionCard(card: TeamHubDecisionCard): boolean {
  if (NON_BLOCKING_PROFILE_SETUP_KINDS.has(card.kind)) return true;
  if (
    card.kind === "search_key" &&
    (card.search_key?.reason === "setup_tip" ||
      card.search_key?.reason === "quota_tip")
  ) {
    return true;
  }
  return false;
}

// Matches TeamHub's `decisionRuns` / `decisionEnded` contract
// (`apps/teamhub/internal/typedcard/decisions.go:72,1042`): `pending` and
// `authorizing` are always open, while async-executed `connector_write` and
// `agent_change` cards also remain open through `approved` and `executing`
// until external execution emits the terminal transition + wake message.
export function isDecisionCardStillOpen(card: TeamHubDecisionCard): boolean {
  if (card.status === "pending" || card.status === "authorizing") {
    return true;
  }
  return (
    (card.kind === "connector_write" || card.kind === "agent_change") &&
    (card.status === "approved" || card.status === "executing")
  );
}

// Returns a failure summary when a resolved decision card will never wake an
// Agent in TeamHub (`room_creation` denied/expired, `question` expired,
// `expired` with `withdrawn_by_agent`/`stopped_by_user`, or 404).
export function nonWakingTerminalCardSummary(
  card: TeamHubDecisionCard | undefined,
  notFound: boolean,
): string | undefined {
  if (notFound) {
    return "Background approval request is no longer available.";
  }
  if (!card) return undefined;
  if (card.kind === "room_creation") {
    if (card.status === "denied") {
      return "Background room creation was declined.";
    }
    if (card.status === "expired") {
      return "Background room creation request expired.";
    }
  }
  if (card.kind === "question" && card.status === "expired") {
    return "Background question expired before being answered.";
  }
  if (card.status === "expired") {
    if (card.outcome_code === "stopped_by_user") {
      return "Background approval request was stopped.";
    }
    if (card.outcome_code === "withdrawn_by_agent") {
      return "Background approval request was withdrawn.";
    }
  }
  return undefined;
}

export interface HybridSseWatcherHost {
  readonly teamhub: HybridTeamHub;
  readonly log: () => Logger | undefined;
  readonly isStopped: () => boolean;
  readonly sessionEpoch: () => number;
  readonly roomBindingEpoch: () => number;
  readonly brakeEpoch: () => number;
  readonly roomId: () => string | undefined;
  readonly boundActorId?: () => string | undefined;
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
      await this.#handleMessageCreated(
        roomId,
        sessionEpoch,
        bindingEpoch,
        signal,
        env.payload,
      );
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
      const ids = handoffSourceMessageIds(handoff);
      const latestSourceId = ids[ids.length - 1];
      if (latestSourceId) {
        // Query only the latest source message ID so a pre-approval run linked
        // solely to an earlier prompt never settles a handoff that already has
        // a newer post-approval `agent_runtime` continuation wake message.
        withSourceIds.push({ handoff, messageIds: [latestSourceId] });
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

  async #handleMessageCreated(
    roomId: string,
    sessionEpoch: number,
    bindingEpoch: number,
    signal: AbortSignal,
    rawPayload: unknown,
  ): Promise<void> {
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
      if (this.#activeHandoffs().length === 0) {
        return;
      }
      const brakeEpoch = this.#host.brakeEpoch();
      if (
        (await this.#shouldDropCanceledMessage(
          roomId,
          message,
          sessionEpoch,
          bindingEpoch,
          brakeEpoch,
          signal,
        )) !== "keep"
      ) {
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
        const ids = [...handoffSourceMessageIds(handoff)];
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
      if (this.#activeHandoffs().length === 0) return;
      const brakeEpoch = this.#host.brakeEpoch();
      if (
        (await this.#shouldDropCanceledMessage(
          roomId,
          message,
          sessionEpoch,
          bindingEpoch,
          brakeEpoch,
          signal,
        )) !== "keep"
      ) {
        return;
      }
      const match = this.#matchHandoffForMessage(message);
      if (match.kind !== "matched") {
        // Drop replies tagging an already-terminal handoff or arriving when no
        // handoff is active so late pre-brake messages never overwrite failed
        // state or falsely settle a newer handoff.
        return;
      }
      if (message.continues === true) {
        this.#rememberProcessedMessage(message.id);
        await this.#host.injectNote({
          handoffId: match.handoff.handoffId,
          kind: "progress",
          summary: summarizeAgentMessage(message),
          speak: false,
        });
        return;
      }
      await this.#handleAgentFinalMessage(message, match.handoff);
    }
  }

  // Drops messages explicitly replying to a terminal handoff or authored by a
  // run already recorded in canceledRunIds (resolved via TeamHub's
  // runtime-presentation-runs?message_id= contract, fenced by epochs).
  async #shouldDropCanceledMessage(
    roomId: string,
    message: TeamHubMessage,
    sessionEpoch: number,
    bindingEpoch: number,
    brakeEpoch: number,
    signal: AbortSignal,
  ): Promise<"keep" | "drop"> {
    if (message.reply_to_message_id) {
      let matchedActive = false;
      let matchedTerminal = false;
      for (const h of this.#host.trackedHandoffs.values()) {
        if (!handoffSourceMessageIds(h).includes(message.reply_to_message_id)) {
          continue;
        }
        if (h.status === "running" || h.status === "awaiting_approval") {
          matchedActive = true;
        } else {
          matchedTerminal = true;
        }
      }
      if (matchedTerminal && !matchedActive) {
        return "drop";
      }
    }

    if (this.#host.canceledRunIds.size === 0 || !message.id) {
      return "keep";
    }
    const res = await this.#host.teamhub
      .listRoomRuntimePresentationRuns(roomId, { messageIds: [message.id] })
      .catch(() => undefined);
    if (
      this.#isStale(sessionEpoch, bindingEpoch, signal) ||
      this.#host.brakeEpoch() !== brakeEpoch
    ) {
      return "drop";
    }
    if (!res?.ok) {
      return "keep";
    }
    let hasCanceledTerminalLink = false;
    let hasCanceledActive = false;
    let hasUncanceledActive = false;
    for (const item of res.value.items) {
      if (!item.run_id) continue;
      const isCanceled = this.#host.canceledRunIds.has(item.run_id);
      if (item.status === "active") {
        // A queued run has never started executing and cannot have authored
        // this message; ignore it so an overlapping winding-down canceled run
        // is still recognized as the sole active author.
        if (item.queued === true) continue;
        if (isCanceled) {
          hasCanceledActive = true;
        } else {
          hasUncanceledActive = true;
        }
      } else if (isCanceled) {
        // Terminal runs appear in runtime-presentation-runs if and only if
        // message.id is a source or published message of that exact run.
        hasCanceledTerminalLink = true;
      }
    }
    if (hasCanceledTerminalLink) {
      return "drop";
    }
    if (hasCanceledActive && !hasUncanceledActive) {
      return "drop";
    }
    return "keep";
  }

  async #handlePendingDecisionCard(message: TeamHubMessage): Promise<void> {
    const boundActorId = this.#host.boundActorId?.();
    const decisionOwnerId =
      message.card?.intent === "decision_requested"
        ? message.card.decision_owner?.id
        : undefined;
    if (boundActorId && decisionOwnerId && decisionOwnerId !== boundActorId) {
      return;
    }
    const active = this.#oldestActiveHandoff();
    if (!active) return;
    this.#host.pendingDecisionMessageIds.add(message.id);
    active.status = "awaiting_approval";
    this.#rememberDecisionCardHandoff(message.id, active.handoffId);
    this.#host.onStateChanged(true);
    const title =
      message.card?.intent === "decision_requested"
        ? message.card.title.slice(0, 200)
        : "Approval required";
    await this.#host.injectNote({
      handoffId: active.handoffId,
      kind: "approval_needed",
      summary: `Background task needs your approval: ${title}`,
      speak: true,
    });
    this.#host.onPendingDecisionCard?.(message);
  }

  async #handleAgentFinalMessage(
    message: TeamHubMessage,
    matched: TrackedHandoff,
  ): Promise<void> {
    this.#rememberProcessedMessage(message.id);
    matched.status = "completed";
    if (!this.#host.hasActiveWork()) {
      this.#host.pendingDecisionMessageIds.clear();
    }
    this.#host.onStateChanged(true);
    await this.#host.injectNote({
      handoffId: matched.handoffId,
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
    // Keep open cards (`pending`, `authorizing`, and async-executed
    // `connector_write`/`agent_change` in `approved`/`executing`) tracked until
    // the terminal card outcome arrives so pre-approval runs cannot settle early.
    const isStillOpen =
      resolvedCard !== undefined && isDecisionCardStillOpen(resolvedCard);
    const notFound = !fetched.ok && fetched.status === 404;
    const resolved = (resolvedCard !== undefined && !isStillOpen) || notFound;
    if (resolved) {
      await this.#applyResolvedDecisionCard(
        roomId,
        messageId,
        resolvedCard,
        notFound,
        sessionEpoch,
        bindingEpoch,
        brakeEpoch,
        signal,
      );
      return;
    }
    if (fetched.ok && resolvedCard?.status === "pending") {
      // TeamHub may rewrite a still-pending card (e.g., blocking search_key)
      // and bump card.version; forward the refreshed snapshot so the native
      // prompt queue uses the latest expected_version.
      this.#host.onPendingDecisionCard?.(fetched.value);
    }
  }

  // Called when a native decision submit learns via 409 re-fetch that the card
  // was already resolved (or deleted) before the card.changed SSE arrived.
  async resolveDecisionCard(
    messageId: string,
    resolvedCard: TeamHubDecisionCard | undefined,
  ): Promise<void> {
    const roomId = this.#host.roomId();
    if (!roomId || !this.#host.pendingDecisionMessageIds.has(messageId)) {
      return;
    }
    await this.#applyResolvedDecisionCard(
      roomId,
      messageId,
      resolvedCard,
      resolvedCard === undefined,
      this.#host.sessionEpoch(),
      this.#host.roomBindingEpoch(),
      this.#host.brakeEpoch(),
      undefined,
    );
  }

  // Called when a hidden-room native decision prompt or submission fails
  // unrecoverably so the handoff settles cleanly instead of wedging in
  // awaiting_approval forever.
  async failDecisionCard(messageId: string, summary: string): Promise<void> {
    if (!this.#host.pendingDecisionMessageIds.delete(messageId)) {
      return;
    }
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
          owner.status = "failed";
          this.#host.onStateChanged(true);
          await this.#host.injectNote({
            handoffId: owner.handoffId,
            kind: "failed",
            summary,
            speak: false,
          });
          return;
        }
      }
    } else if (this.#host.pendingDecisionMessageIds.size === 0) {
      const stranded: TrackedHandoff[] = [];
      for (const h of this.#host.trackedHandoffs.values()) {
        if (h.status === "awaiting_approval") {
          h.status = "failed";
          stranded.push(h);
        }
      }
      if (stranded.length > 0) {
        this.#host.onStateChanged(true);
        for (const h of stranded) {
          await this.#host.injectNote({
            handoffId: h.handoffId,
            kind: "failed",
            summary,
            speak: false,
          });
        }
        return;
      }
    }
    this.#host.onStateChanged(true);
  }

  async #applyResolvedDecisionCard(
    roomId: string,
    messageId: string,
    resolvedCard: TeamHubDecisionCard | undefined,
    notFound: boolean,
    sessionEpoch: number,
    bindingEpoch: number,
    brakeEpoch: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (!this.#host.pendingDecisionMessageIds.delete(messageId)) {
      return;
    }
    const nonWakingSummary = nonWakingTerminalCardSummary(
      resolvedCard,
      notFound,
    );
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
          if (nonWakingSummary) {
            const ownerRunState = await this.#inspectOwnerRunActivity(
              roomId,
              owner,
              messageId,
              sessionEpoch,
              bindingEpoch,
              brakeEpoch,
              signal,
            );
            if (ownerRunState === "stale") return;
            if (owner.status !== "awaiting_approval") return;
            if (ownerRunState === "inactive") {
              // TeamHub never wakes an Agent on non-waking terminal outcomes
              // (room_creation denied/expired, question expired, withdrawn/
              // stopped expiry, or 404); settle cleanly instead of stranding
              // the handoff in "running".
              owner.status = "failed";
              this.#host.onStateChanged(true);
              await this.#host.injectNote({
                handoffId: owner.handoffId,
                kind: "failed",
                summary: nonWakingSummary,
                speak: false,
              });
              return;
            }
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

  // Checks whether `owner`'s own originating/continuation run has already
  // ended using TeamHub's runtime-presentation-runs contract: unfinished runs
  // always appear, whereas a terminal run appears if and only if it is linked
  // to the queried latest source or card message ID.
  async #inspectOwnerRunActivity(
    roomId: string,
    owner: TrackedHandoff,
    cardMessageId: string,
    sessionEpoch: number,
    bindingEpoch: number,
    brakeEpoch: number,
    signal: AbortSignal | undefined,
  ): Promise<"active" | "inactive" | "stale"> {
    const sourceIds = handoffSourceMessageIds(owner);
    const latestSourceId = sourceIds[sourceIds.length - 1];
    const messageIds =
      latestSourceId && latestSourceId !== cardMessageId
        ? [latestSourceId, cardMessageId]
        : [cardMessageId];
    const res = await this.#host.teamhub
      .listRoomRuntimePresentationRuns(roomId, { messageIds })
      .catch(() => undefined);
    if (
      this.#isStale(sessionEpoch, bindingEpoch, signal) ||
      this.#host.brakeEpoch() !== brakeEpoch
    ) {
      return "stale";
    }
    if (!res?.ok) {
      return this.#host.activeRunIds.size === 0 ? "inactive" : "active";
    }
    let hasActiveRun = false;
    let hasLinkedTerminalRun = false;
    for (const item of res.value.items) {
      if (
        item.status === "active" &&
        item.run_id &&
        !this.#host.canceledRunIds.has(item.run_id)
      ) {
        this.#host.activeRunIds.add(item.run_id);
        hasActiveRun = true;
      } else if (item.status === "completed" || item.status === "aborted") {
        hasLinkedTerminalRun = true;
      }
    }
    return !hasActiveRun || hasLinkedTerminalRun ? "inactive" : "active";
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

  #matchHandoffForMessage(
    message: TeamHubMessage,
  ):
    | { readonly kind: "matched"; readonly handoff: TrackedHandoff }
    | { readonly kind: "terminal" }
    | { readonly kind: "none" } {
    const taggedId = extractHandoffIdTag(message.raw_message ?? "");
    if (taggedId) {
      const tagged = this.#host.trackedHandoffs.get(taggedId);
      if (tagged) {
        return tagged.status === "running" ||
          tagged.status === "awaiting_approval"
          ? { kind: "matched", handoff: tagged }
          : { kind: "terminal" };
      }
    }
    if (message.reply_to_message_id) {
      for (const h of this.#host.trackedHandoffs.values()) {
        if (h.status !== "running" && h.status !== "awaiting_approval") {
          continue;
        }
        if (handoffSourceMessageIds(h).includes(message.reply_to_message_id)) {
          return { kind: "matched", handoff: h };
        }
      }
    }
    const active = this.#oldestActiveHandoff();
    return active ? { kind: "matched", handoff: active } : { kind: "none" };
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
