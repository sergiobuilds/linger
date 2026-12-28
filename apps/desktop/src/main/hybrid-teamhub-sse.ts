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
const RESYNC_MESSAGE_LIMIT = 20;
const MAX_PROCESSED_MESSAGE_IDS = 128;

export interface HybridSseWatcherHost {
  readonly teamhub: HybridTeamHub;
  readonly log: () => Logger | undefined;
  readonly isStopped: () => boolean;
  readonly sessionEpoch: () => number;
  readonly roomBindingEpoch: () => number;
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
  readonly injectNote: (payload: BackgroundNotePayload) => Promise<void>;
  readonly sseReconnectBaseMs?: number;
}

// Watches TeamHub SSE events for the active Skydive Channel Room, reducing run
// status transitions, approval cards, and agent replies into tracked handoff
// state and Skydive background notes (including full gap reconciliation on
// `room.resync`).
export class HybridTeamHubSseWatcher {
  readonly #host: HybridSseWatcherHost;
  readonly #reconnectBaseMs: number;
  readonly #processedMessageIds = new Set<string>();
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
            if (rawEvent.event === "room.resync") {
              await this.#reconcileResync(
                roomId,
                sessionEpoch,
                bindingEpoch,
                signal,
                rawEvent.data,
              );
              continue;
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

  async #reconcileResync(
    roomId: string,
    sessionEpoch: number,
    bindingEpoch: number,
    signal: AbortSignal,
    rawData: string,
  ): Promise<void> {
    // Advance #roomSeq from the room.resync frame's `room_seq` (or fetch
    // latestRoomSeq strictly BEFORE listing messages/runs) so #roomSeq never
    // overtakes the reconciled snapshot and drops the next post-resync event.
    let resyncSeq: number | undefined;
    try {
      const parsed = JSON.parse(rawData) as {
        room_id?: unknown;
        room_seq?: unknown;
      };
      if (
        (parsed.room_id === undefined || parsed.room_id === roomId) &&
        typeof parsed.room_seq === "number" &&
        Number.isFinite(parsed.room_seq)
      ) {
        resyncSeq = Math.trunc(parsed.room_seq);
      }
    } catch {
      // Fallback to latestRoomSeq below.
    }
    if (resyncSeq === undefined) {
      const seqRes = await this.#host.teamhub.latestRoomSeq(roomId);
      if (this.#isStale(sessionEpoch, bindingEpoch, signal)) return;
      if (seqRes.ok) {
        resyncSeq = seqRes.value;
      }
    }
    if (resyncSeq !== undefined && resyncSeq > this.#host.roomSeq()) {
      this.#host.setRoomSeq(resyncSeq);
    }

    const [runsRes, messagesRes] = await Promise.all([
      this.#host.teamhub.listRoomRunStatuses(roomId),
      this.#host.teamhub.listMessages(roomId, RESYNC_MESSAGE_LIMIT),
    ]);
    if (this.#isStale(sessionEpoch, bindingEpoch, signal)) return;

    if (messagesRes.ok && this.#activeHandoffs().length > 0) {
      const relevant = this.#selectPostAnchorMessages(messagesRes.value);
      for (const message of relevant) {
        if (this.#isStale(sessionEpoch, bindingEpoch, signal)) return;
        await this.#reconcileMessage(message);
      }
    }

    if (runsRes.ok) {
      const prevActiveRunIds = new Set(this.#host.activeRunIds);
      this.#host.activeRunIds.clear();
      const activeHandoffs = this.#activeHandoffs();
      const earliestActiveCreatedAt =
        activeHandoffs.length > 0
          ? Math.min(...activeHandoffs.map((h) => h.createdAtMs))
          : Number.POSITIVE_INFINITY;
      let sawRecentAborted = false;
      for (const run of runsRes.value.items) {
        if (run.run_id && this.#host.canceledRunIds.has(run.run_id)) {
          continue;
        }
        if (run.status === "active" && run.run_id) {
          this.#host.activeRunIds.add(run.run_id);
        } else if (run.status === "aborted") {
          // TeamHub retains aborted runs for 24 hours: only treat an aborted
          // run as belonging to current delegations if we previously saw it
          // active or its timestamp is at/after the earliest active handoff.
          const runTs = Date.parse(run.updated_at || run.created_at || "");
          if (
            (run.run_id && prevActiveRunIds.has(run.run_id)) ||
            (Number.isFinite(runTs) && runTs >= earliestActiveCreatedAt - 5_000)
          ) {
            sawRecentAborted = true;
          }
        }
      }
      if (
        this.#host.activeRunIds.size === 0 &&
        this.#host.pendingDecisionMessageIds.size === 0
      ) {
        if (
          activeHandoffs.length > 0 &&
          (sawRecentAborted || prevActiveRunIds.size > 0)
        ) {
          if (sawRecentAborted) {
            await this.#failHandoffs(
              activeHandoffs,
              "Background task was cancelled.",
            );
          } else {
            await this.#completeSilentHandoffs(
              activeHandoffs.filter((h) => h.status === "running"),
            );
          }
        }
      }
    }

    this.#host.onStateChanged(this.#host.activeRunIds.size === 0);
  }

  #selectPostAnchorMessages(
    messages: readonly TeamHubMessage[],
  ): TeamHubMessage[] {
    const ordered = [...messages].sort((a, b) => {
      const ta = a.created_at ? Date.parse(a.created_at) : Number.NaN;
      const tb = b.created_at ? Date.parse(b.created_at) : Number.NaN;
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
        return ta - tb;
      }
      return 0;
    });
    const active = this.#activeHandoffs();
    const anchorIds = new Set(
      active.map((h) => h.messageId).filter((id): id is string => Boolean(id)),
    );
    if (anchorIds.size > 0) {
      const firstAnchorIdx = ordered.findIndex((m) => anchorIds.has(m.id));
      if (firstAnchorIdx >= 0) {
        return ordered.slice(firstAnchorIdx + 1);
      }
    }
    const earliestCreatedAt = Math.min(...active.map((h) => h.createdAtMs));
    return ordered.filter((m) => {
      const ts = m.created_at ? Date.parse(m.created_at) : Number.NaN;
      return !Number.isFinite(ts) || ts >= earliestCreatedAt - 5_000;
    });
  }

  async #reconcileMessage(message: TeamHubMessage): Promise<void> {
    if (message.card?.intent === "decision_requested") {
      if (message.card.status === "pending") {
        if (!this.#host.pendingDecisionMessageIds.has(message.id)) {
          await this.#handlePendingDecisionCard(message);
        }
      } else if (this.#host.pendingDecisionMessageIds.delete(message.id)) {
        if (this.#host.pendingDecisionMessageIds.size === 0) {
          for (const h of this.#host.trackedHandoffs.values()) {
            if (h.status === "awaiting_approval") {
              h.status = "running";
            }
          }
        }
      }
      return;
    }

    if (message.message_kind && message.message_kind !== "conversation") {
      return;
    }
    if (
      message.author?.kind === "agent" &&
      !message.card &&
      message.continues !== true &&
      !this.#processedMessageIds.has(message.id)
    ) {
      await this.#handleAgentFinalMessage(message);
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
    // post-brake delegation.
    if (this.#host.canceledRunIds.has(run.run_id)) {
      return;
    }

    if (run.status === "active") {
      this.#host.activeRunIds.add(run.run_id);
      this.#host.onStateChanged(false);
      return;
    }

    this.#host.activeRunIds.delete(run.run_id);
    if (run.status === "aborted" || run.status === "completed") {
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
          signal,
        );
        if (matched === undefined) return;
        if (matched.length > 0) {
          if (run.status === "aborted") {
            const summary = run.stop_reason
              ? `Background task stopped (${run.stop_reason}).`
              : "Background task was cancelled.";
            await this.#failHandoffs(matched, summary);
          } else {
            await this.#completeSilentHandoffs(matched);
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
    signal: AbortSignal,
  ): Promise<TrackedHandoff[] | undefined> {
    const withMessageId = candidates.filter((h) => Boolean(h.messageId));
    const withoutMessageId = candidates.filter((h) => !h.messageId);
    const matched: TrackedHandoff[] = [];

    if (withMessageId.length > 0) {
      const results = await Promise.all(
        withMessageId.map(async (handoff) => ({
          handoff,
          res: await this.#host.teamhub
            .listRoomRuntimePresentationRuns(roomId, {
              messageIds: [handoff.messageId!],
            })
            .catch(() => undefined),
        })),
      );
      if (this.#isStale(sessionEpoch, bindingEpoch, signal)) return undefined;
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
      if (this.#isStale(sessionEpoch, bindingEpoch, signal)) return undefined;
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
      await this.#handlePendingDecisionCard(message);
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
    if (active) active.status = "awaiting_approval";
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
    const fetched = await this.#host.teamhub.getMessage(roomId, messageId);
    if (this.#isStale(sessionEpoch, bindingEpoch, signal)) return;
    const resolved =
      (fetched.ok &&
        fetched.value.card?.intent === "decision_requested" &&
        fetched.value.card.status !== "pending") ||
      (!fetched.ok && fetched.status === 404);
    if (resolved) {
      this.#host.pendingDecisionMessageIds.delete(messageId);
      if (this.#host.pendingDecisionMessageIds.size === 0) {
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
  ): Promise<void> {
    for (const target of handoffs) {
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
  ): Promise<void> {
    for (const target of handoffs) {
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
    for (const h of this.#host.trackedHandoffs.values()) {
      if (h.status === "running" || h.status === "awaiting_approval") {
        return h;
      }
    }
    return undefined;
  }
}
