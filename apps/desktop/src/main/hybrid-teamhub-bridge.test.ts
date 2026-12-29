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
import type {
  DecisionPromptChoice,
  PendingDecisionPrompt,
} from "./hybrid-decision-approval.js";
import { HybridTeamHubBridgeModule } from "./hybrid-teamhub-bridge.js";
import {
  IMessageTeamHubClient,
  type HybridTeamHub,
  type SseEvent,
  type TeamHubDecisionRequest,
  type TeamHubMessage,
  type TeamHubResult,
  type TeamHubRoomChannel,
  type TeamHubRoomRunCancelResult,
  type TeamHubRoomRunStatuses,
} from "./imessage-teamhub.js";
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

class FakeDaemon implements HybridDaemonControl {
  apps: ComputerUseApp[] = [];
  browserOps = 0;
  stopAllCalls = 0;

  computerUseApps(): readonly ComputerUseApp[] {
    return this.apps;
  }

  activeBrowserOps(): number {
    return this.browserOps;
  }

  acquireForegroundLease(_options: ForegroundLeaseAcquireOptions): void {}

  async acquireForegroundLeaseAsync(): Promise<ForegroundLeaseAckResult> {
    return { ok: true };
  }

  releaseForegroundLease(): void {}

  stopAllComputerUse(): void {
    this.stopAllCalls += 1;
  }
}

class FakeSkydive implements HybridSkydiveControl {
  running = true;
  pid: number | undefined = 7777;
  status: HostIpcStatusFromChild | undefined = {
    hostIpcProtocolVersion: 2,
    hostIpcFeatures: [
      "oob_control_v1",
      "client_hello_v1",
      "global_brake_v1",
      "foreground_lease_barrier_v1",
      "delegate_background_v1",
      "background_state_v1",
    ],
    mode: "drive",
    buddyState: "idle",
    state: "idle",
    enabled: true,
    companionConnected: true,
  };
  readonly rpcCalls: Array<{
    method: string;
    params: Record<string, unknown>;
    timeoutMs?: number;
  }> = [];
  rpcHook?: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<void> | void;
  readonly stopCalls: Array<unknown> = [];

  readonly #statusListeners = new Set<
    (snap: {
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
    listener: (snap: {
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
    if (this.rpcHook) {
      await this.rpcHook(method, params);
    }
    return { ok: true };
  }

  async stopSession(options?: unknown): Promise<unknown> {
    this.stopCalls.push(options);
    return { ok: true };
  }

  emitHybridEvent(event: string, data: unknown): void {
    for (const cb of this.#hybridListeners) {
      cb(event, data);
    }
  }
}

class FakeHybridTeamHub implements HybridTeamHub {
  meResult: TeamHubResult<{ actorId: string; tenantId: string }> = {
    ok: true,
    value: { actorId: "human_1", tenantId: "tenant_1" },
  };
  meHook?: () => Promise<TeamHubResult<{ actorId: string; tenantId: string }>>;
  openRoomResults = new Map<string, TeamHubResult<{ roomId: string }>>([
    ["tenant_1", { ok: true, value: { roomId: "room_skydive_1" } }],
  ]);
  latestSeq = 10;
  latestSeqResultOverride?: TeamHubResult<number>;
  postResult: TeamHubResult<{ readonly messageId?: string }> = {
    ok: true,
    value: { messageId: "msg_user_1" },
  };
  postHook?: (options?: {
    readonly signal?: AbortSignal;
  }) => Promise<TeamHubResult<{ readonly messageId?: string }>>;
  runStatusesHook?: () => Promise<TeamHubResult<TeamHubRoomRunStatuses>>;
  runtimePresentationRunsHook?: () => Promise<void>;
  runStatusesResult: TeamHubResult<TeamHubRoomRunStatuses> = {
    ok: true,
    value: { items: [] } as TeamHubRoomRunStatuses,
  };
  runtimePresentationRunsByMessageId = new Map<
    string,
    TeamHubRoomRunStatuses["items"]
  >();
  runtimePresentationRunsCalls: Array<{
    roomId: string;
    messageIds?: readonly string[];
    runId?: string;
  }> = [];
  messagesById = new Map<string, TeamHubMessage>();

  readonly openChannelCalls: Array<{
    channel: TeamHubRoomChannel;
    tenantId?: string;
  }> = [];
  readonly postCalls: Array<{
    roomId: string;
    idempotencyKey: string;
    text: string;
    signal?: AbortSignal;
  }> = [];
  readonly getMessageCalls: Array<{
    roomId: string;
    messageId: string;
  }> = [];
  readonly cancelCalls: Array<{
    roomId: string;
    runId: string;
    requestId: string;
  }> = [];
  readonly decideCalls: Array<{
    decisionId: string;
    body: TeamHubDecisionRequest;
  }> = [];
  decideResult: TeamHubResult<void> = { ok: true, value: undefined };
  decideHook?: (
    decisionId: string,
    body: TeamHubDecisionRequest,
  ) => Promise<TeamHubResult<void>>;
  readonly eventsCalls: Array<{ roomId: string; roomSeq: number }> = [];

  readonly #sseQueue: SseEvent[] = [];
  #sseWake: (() => void) | undefined;
  #sseEndRequested = false;
  sseRunning = false;

  pushSse(event: SseEvent): void {
    this.#sseQueue.push(event);
    const wake = this.#sseWake;
    this.#sseWake = undefined;
    wake?.();
  }

  endSseStream(): void {
    this.#sseEndRequested = true;
    const wake = this.#sseWake;
    this.#sseWake = undefined;
    wake?.();
  }

  async me(): Promise<TeamHubResult<{ actorId: string; tenantId: string }>> {
    if (this.meHook) return await this.meHook();
    return this.meResult;
  }

  async openChannelRoom(
    channel: TeamHubRoomChannel,
    tenantId?: string,
  ): Promise<TeamHubResult<{ roomId: string }>> {
    this.openChannelCalls.push({ channel, tenantId });
    return (
      this.openRoomResults.get(tenantId ?? "tenant_1") ?? {
        ok: true,
        value: { roomId: `room_skydive_${tenantId ?? "default"}` },
      }
    );
  }

  async latestRoomSeq(): Promise<TeamHubResult<number>> {
    if (this.latestSeqResultOverride) return this.latestSeqResultOverride;
    return { ok: true, value: this.latestSeq };
  }

  async postMessage(
    roomId: string,
    idempotencyKey: string,
    text: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<TeamHubResult<{ readonly messageId?: string }>> {
    this.postCalls.push({
      roomId,
      idempotencyKey,
      text,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (this.postHook) return await this.postHook(options);
    return this.postResult;
  }

  async getMessage(
    roomId: string,
    messageId: string,
  ): Promise<TeamHubResult<TeamHubMessage>> {
    this.getMessageCalls.push({ roomId, messageId });
    const found = this.messagesById.get(messageId);
    return found ? { ok: true, value: found } : { ok: false, status: 404 };
  }

  async listRoomRunStatuses(): Promise<TeamHubResult<TeamHubRoomRunStatuses>> {
    if (this.runStatusesHook) return await this.runStatusesHook();
    return this.runStatusesResult;
  }

  async listRoomRuntimePresentationRuns(
    roomId: string,
    options?: {
      readonly messageIds?: readonly string[];
      readonly runId?: string;
    },
  ): Promise<TeamHubResult<TeamHubRoomRunStatuses>> {
    this.runtimePresentationRunsCalls.push({
      roomId,
      ...(options?.messageIds ? { messageIds: options.messageIds } : {}),
      ...(options?.runId ? { runId: options.runId } : {}),
    });
    if (this.runtimePresentationRunsHook) {
      await this.runtimePresentationRunsHook();
    }
    if (options?.messageIds && options.messageIds.length > 0) {
      const items: TeamHubRoomRunStatuses["items"] = [];
      for (const id of options.messageIds) {
        const mapped = this.runtimePresentationRunsByMessageId.get(id);
        if (mapped) items.push(...mapped);
      }
      return { ok: true, value: { items } };
    }
    return this.runStatusesResult;
  }

  async cancelRoomRun(
    roomId: string,
    runId: string,
    requestId: string,
  ): Promise<TeamHubResult<TeamHubRoomRunCancelResult>> {
    this.cancelCalls.push({ roomId, runId, requestId });
    return {
      ok: true,
      value: {
        run_id: runId,
        agent_actor_id: "agent_1",
        message_ids: [],
        status: "cancel_requested",
      },
    };
  }

  async decide(
    decisionId: string,
    body: TeamHubDecisionRequest,
  ): Promise<TeamHubResult<void>> {
    this.decideCalls.push({ decisionId, body });
    if (this.decideHook) {
      return await this.decideHook(decisionId, body);
    }
    return this.decideResult;
  }

  async *events(
    roomId: string,
    roomSeq: number,
    signal: AbortSignal,
  ): AsyncGenerator<SseEvent> {
    this.eventsCalls.push({ roomId, roomSeq });
    this.#sseEndRequested = false;
    this.sseRunning = true;
    try {
      while (!signal.aborted && !this.#sseEndRequested) {
        while (this.#sseQueue.length > 0) {
          yield this.#sseQueue.shift()!;
        }
        if (this.#sseEndRequested) break;
        await new Promise<void>((resolve) => {
          this.#sseWake = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    } finally {
      this.sseRunning = false;
    }
  }
}

function delegationPayload(overrides: {
  requestId?: string;
  handoffId?: string;
  goal?: string;
  handoffDepth?: number;
  originEngine?: "skydive" | "linger_cua";
  tier?: "browser" | "cua" | "pi";
  targetAppOrUrl?: string;
}) {
  return {
    requestId: overrides.requestId ?? "req_1",
    tier: overrides.tier ?? "browser",
    packet: {
      schemaVersion: 1,
      handoffId: overrides.handoffId ?? "handoff_0001",
      originEngine: overrides.originEngine ?? "skydive",
      handoffDepth: overrides.handoffDepth ?? 1,
      goal: overrides.goal ?? "Check ticket prices on example.com",
      ...(overrides.targetAppOrUrl
        ? { targetAppOrUrl: overrides.targetAppOrUrl }
        : { targetAppOrUrl: "https://example.com" }),
      createdAtMs: Date.now(),
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("HybridTeamHubBridgeModule (WHI-2019)", () => {
  it("opens skydive Channel Room, streams approvals/interim progress/completions, ignores room_notice, and verifies card.changed resolution", async () => {
    const bus = new EventBus();
    const daemon = new FakeDaemon();
    const skydive = new FakeSkydive();
    const teamhub = new FakeHybridTeamHub();
    const coordinator = new HybridCuaCoordinatorModule({
      backgroundSyncDebounceMs: 0,
      daemon,
      skydive,
    });
    const bridge = new HybridTeamHubBridgeModule({
      teamhub,
      coordinator,
      skydive,
      sseReconnectBaseMs: 5,
    });
    const ctx = makeFakeContext(bus);
    await coordinator.start(ctx);
    await bridge.start(ctx);

    try {
      skydive.emitHybridEvent("event.delegate_background_task", {
        ...delegationPayload({
          requestId: "del_req_1",
          handoffId: "handoff_0001",
          goal: "Compare flight prices on kayak.com",
          targetAppOrUrl: "https://kayak.com",
        }),
      });

      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find((c) => c.method === "host.resolve_delegation")
            ?.params,
        ).toMatchObject({
          requestId: "del_req_1",
          ok: true,
          accepted: true,
          handoffId: "handoff_0001",
        });
      });

      expect(teamhub.openChannelCalls).toEqual([
        { channel: "skydive", tenantId: "tenant_1" },
      ]);
      expect(teamhub.postCalls).toHaveLength(1);
      expect(teamhub.postCalls[0]!.idempotencyKey).toBe("handoff_0001");
      expect(teamhub.postCalls[0]!.text).toContain("handoffId=handoff_0001");

      // Active run started + pending approval card emitted
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 11,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_1", status: "active" } },
        }),
      });
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 12,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_card_1",
              card: {
                intent: "decision_requested",
                status: "pending",
                title: "Allow payment checkout",
              },
            },
          },
        }),
      });

      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.kind === "approval_needed",
          )?.params,
        ).toMatchObject({
          handoffId: "handoff_0001",
          speak: true,
        });
      });

      // Card resolved verified via getMessage
      teamhub.messagesById.set("msg_card_1", {
        id: "msg_card_1",
        card: {
          intent: "decision_requested",
          status: "approved",
          title: "Allow payment checkout",
        },
      } as TeamHubMessage);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 13,
          event_type: "card.changed",
          payload: { message_id: "msg_card_1" },
        }),
      });

      // room_notice and interim continues:true progress must NOT mark completed
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 14,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_notice_1",
              message_kind: "room_notice",
              author: { kind: "agent" },
              raw_message: "Web site access approved",
            },
          },
        }),
      });
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 15,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_progress_1",
              message_kind: "conversation",
              continues: true,
              author: { kind: "agent" },
              raw_message: "Searching 3 airlines now...",
            },
          },
        }),
      });

      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.kind === "progress" &&
              c.params.speak === false,
          ),
        ).toBe(true);
      });
      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.kind === "completed",
        ),
      ).toBe(false);

      // Final agent conversation reply marks handoff completed
      skydive.rpcCalls.length = 0;
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 16,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_final_1",
              message_kind: "conversation",
              author: { kind: "agent" },
              raw_message: "Cheapest flight is $420 (handoffId=handoff_0001).",
            },
          },
        }),
      });
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 17,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_1", status: "completed" } },
        }),
      });

      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.update_background_state" &&
              c.params.activeCount === 0,
          ),
        ).toBe(true);
      });

      const completedNotes = skydive.rpcCalls.filter(
        (c) =>
          c.method === "session.inject_background_note" &&
          c.params.kind === "completed",
      );
      expect(completedNotes).toHaveLength(1);
      expect(completedNotes[0]!.params).toMatchObject({
        handoffId: "handoff_0001",
        speak: true,
      });
    } finally {
      await bridge.stop("quit");
      await coordinator.stop("quit");
    }
  });

  it("mirrors real in-flight failure on concurrent duplicate handoffId and never falsely accepts terminal failed/completed handoffs", async () => {
    const bus = new EventBus();
    const daemon = new FakeDaemon();
    const skydive = new FakeSkydive();
    const teamhub = new FakeHybridTeamHub();
    const coordinator = new HybridCuaCoordinatorModule({
      backgroundSyncDebounceMs: 0,
      daemon,
      skydive,
    });
    const bridge = new HybridTeamHubBridgeModule({
      teamhub,
      coordinator,
      skydive,
      sseReconnectBaseMs: 5,
    });
    const ctx = makeFakeContext(bus);
    await coordinator.start(ctx);
    await bridge.start(ctx);

    try {
      let releaseMe!: (
        res: TeamHubResult<{ actorId: string; tenantId: string }>,
      ) => void;
      teamhub.meHook = () =>
        new Promise((resolve) => {
          releaseMe = resolve;
        });

      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({ requestId: "req_a", handoffId: "handoff_race_1" }),
      );
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({ requestId: "req_b", handoffId: "handoff_race_1" }),
      );
      await vi.waitFor(() => expect(releaseMe).toBeDefined());

      releaseMe({ ok: false, status: 401 });

      await vi.waitFor(() => {
        const resolvedRace = skydive.rpcCalls
          .filter((c) => c.method === "host.resolve_delegation")
          .map((c) => c.params);
        expect(resolvedRace).toEqual([
          expect.objectContaining({
            requestId: "req_a",
            ok: false,
            accepted: false,
            rejectionCode: "HOST_OFFLINE_OR_UNAUTHENTICATED",
          }),
          expect.objectContaining({
            requestId: "req_b",
            ok: false,
            accepted: false,
            rejectionCode: "HOST_OFFLINE_OR_UNAUTHENTICATED",
          }),
        ]);
      });

      teamhub.meHook = undefined;
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_ok",
          handoffId: "handoff_brake_1",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_ok" &&
              c.params.accepted === true,
          ),
        ).toBe(true);
      });

      // Active retry while running IS idempotently accepted
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_ok_dup",
          handoffId: "handoff_brake_1",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_ok_dup",
          )?.params,
        ).toMatchObject({
          ok: true,
          accepted: true,
          handoffId: "handoff_brake_1",
        });
      });

      // Global brake marks handoff_brake_1 failed -> subsequent retry must reject
      await coordinator.triggerDesktopGlobalBrake();
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_after_brake",
          handoffId: "handoff_brake_1",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_after_brake",
          )?.params,
        ).toMatchObject({
          ok: false,
          accepted: false,
          handoffId: "handoff_brake_1",
          rejectionCode: "HANDOFF_ALREADY_FAILED",
        });
      });
    } finally {
      await bridge.stop("quit");
      await coordinator.stop("quit");
    }
  });

  it("replays completions across SSE reconnect at last room_seq, fails all batched handoffs on abort, and emits completed note on card-only completion", async () => {
    const bus = new EventBus();
    const daemon = new FakeDaemon();
    const skydive = new FakeSkydive();
    const teamhub = new FakeHybridTeamHub();
    const coordinator = new HybridCuaCoordinatorModule({
      backgroundSyncDebounceMs: 0,
      daemon,
      skydive,
    });
    const bridge = new HybridTeamHubBridgeModule({
      teamhub,
      coordinator,
      skydive,
      sseReconnectBaseMs: 5,
    });
    const ctx = makeFakeContext(bus);
    await coordinator.start(ctx);
    await bridge.start(ctx);

    try {
      // Case 1: SSE stream drop reconnects at the preserved room_seq cursor
      // and delivers replayed completion events without loss.
      teamhub.latestSeq = 40;
      teamhub.postResult = { ok: true, value: { messageId: "msg_u1" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_resync",
          handoffId: "handoff_resync_1",
          goal: "Fetch report",
        }),
      );
      await vi.waitFor(() => expect(teamhub.eventsCalls).toHaveLength(1));
      expect(teamhub.eventsCalls[0]?.roomSeq).toBe(40);

      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 41,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_interim_41",
              message_kind: "conversation",
              author: { kind: "agent" },
              continues: true,
              raw_message: "Fetching report (handoffId=handoff_resync_1)...",
            },
          },
        }),
      });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_resync_1" &&
              c.params.kind === "progress",
          ),
        ).toBe(true);
      });

      teamhub.endSseStream();
      await vi.waitFor(() => expect(teamhub.eventsCalls).toHaveLength(2));
      expect(teamhub.eventsCalls[1]?.roomSeq).toBe(41);

      skydive.rpcCalls.length = 0;
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 42,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_a1",
              created_at: "2026-12-28T10:00:05Z",
              message_kind: "conversation",
              author: { kind: "agent" },
              raw_message: "Report ready (handoffId=handoff_resync_1).",
            },
          },
        }),
      });

      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_resync_1" &&
              c.params.kind === "completed",
          )?.params,
        ).toMatchObject({
          summary: "Report ready (handoffId=handoff_resync_1).",
          speak: true,
        });
      });

      // Case 2: Two concurrent batched handoffs share one run; abort fails BOTH
      teamhub.postResult = { ok: true, value: { messageId: "msg_u2" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_batch_1",
          handoffId: "handoff_batch_1",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_batch_1" &&
              c.params.accepted === true,
          ),
        ).toBe(true);
      });
      teamhub.postResult = { ok: true, value: { messageId: "msg_u3" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_batch_2",
          handoffId: "handoff_batch_2",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_batch_2" &&
              c.params.accepted === true,
          ),
        ).toBe(true);
      });

      skydive.rpcCalls.length = 0;
      const batchedAbortedRun = {
        run_id: "run_batched",
        room_id: "room_skydive_1",
        status: "aborted" as const,
        replied: false,
        event_ordinal: 1,
        created_at: "2026-12-28T10:01:00Z",
        updated_at: "2026-12-28T10:01:05Z",
        agent: { id: "a1", kind: "agent" as const, display_name: "Another Me" },
      };
      teamhub.runtimePresentationRunsByMessageId.set("msg_u2", [
        batchedAbortedRun,
      ]);
      teamhub.runtimePresentationRunsByMessageId.set("msg_u3", [
        batchedAbortedRun,
      ]);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 43,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_batched", status: "active" } },
        }),
      });
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 44,
          event_type: "agent_run.status_changed",
          payload: {
            run: {
              run_id: "run_batched",
              status: "aborted",
              stop_reason: "timeout",
            },
          },
        }),
      });

      await vi.waitFor(() => {
        const failedIds = skydive.rpcCalls
          .filter(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.kind === "failed",
          )
          .map((c) => c.params.handoffId);
        expect(failedIds).toEqual(["handoff_batch_1", "handoff_batch_2"]);
      });

      // Case 3: Card-only completion emits completed note when run finishes with no plain-text reply
      skydive.rpcCalls.length = 0;
      teamhub.postResult = { ok: true, value: { messageId: "msg_u4" } };
      teamhub.runtimePresentationRunsByMessageId.set("msg_u4", [
        {
          run_id: "run_card",
          room_id: "room_skydive_1",
          status: "completed",
          replied: true,
          event_ordinal: 2,
          created_at: "2026-12-28T10:02:00Z",
          updated_at: "2026-12-28T10:02:05Z",
          agent: { id: "a1", kind: "agent", display_name: "Another Me" },
        },
      ]);
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_card_only",
          handoffId: "handoff_card_only_1",
          goal: "Generate summary card",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_card_only" &&
              c.params.accepted === true,
          ),
        ).toBe(true);
      });

      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 45,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_card", status: "active" } },
        }),
      });
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 46,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_info_card",
              message_kind: "conversation",
              author: { kind: "agent" },
              card: { intent: "info", status: "published", title: "Summary" },
            },
          },
        }),
      });
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 47,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_card", status: "completed" } },
        }),
      });

      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_card_only_1" &&
              c.params.kind === "completed",
          )?.params,
        ).toMatchObject({
          speak: true,
          summary: expect.stringContaining("Generate summary card"),
        });
      });
    } finally {
      await bridge.stop("quit");
      await coordinator.stop("quit");
    }
  });

  it("rebinds cached roomId on tenant or account switch on the same server and cancels live runs on 3-way global brake", async () => {
    const bus = new EventBus();
    const daemon = new FakeDaemon();
    const skydive = new FakeSkydive();
    const teamhub = new FakeHybridTeamHub();
    teamhub.openRoomResults.set("tenant_2", {
      ok: true,
      value: { roomId: "room_skydive_2" },
    });
    const coordinator = new HybridCuaCoordinatorModule({
      backgroundSyncDebounceMs: 0,
      daemon,
      skydive,
    });
    const bridge = new HybridTeamHubBridgeModule({
      teamhub,
      coordinator,
      skydive,
      sseReconnectBaseMs: 5,
    });
    const ctx = makeFakeContext(bus);
    await coordinator.start(ctx);
    await bridge.start(ctx);

    try {
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_t1",
          handoffId: "handoff_t1_0001",
        }),
      );
      await vi.waitFor(() =>
        expect(teamhub.postCalls.at(-1)?.roomId).toBe("room_skydive_1"),
      );

      // Switch tenant on the same server -> must rebind and post to room_skydive_2
      teamhub.meResult = {
        ok: true,
        value: { actorId: "human_1", tenantId: "tenant_2" },
      };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_t2",
          handoffId: "handoff_t2_0001",
        }),
      );
      await vi.waitFor(() =>
        expect(teamhub.postCalls.at(-1)?.roomId).toBe("room_skydive_2"),
      );

      // Switch account within tenant_2 -> must rebind again
      teamhub.meResult = {
        ok: true,
        value: { actorId: "human_2", tenantId: "tenant_2" },
      };
      teamhub.openRoomResults.set("tenant_2", {
        ok: true,
        value: { roomId: "room_skydive_2_human2" },
      });
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_h2",
          handoffId: "handoff_h2_0001",
        }),
      );
      await vi.waitFor(() =>
        expect(teamhub.postCalls.at(-1)?.roomId).toBe("room_skydive_2_human2"),
      );

      // 3-way global brake cancels both SSE-tracked and server-listed active runs
      teamhub.runStatusesResult = {
        ok: true,
        value: {
          items: [{ run_id: "run_live_9", status: "active" }],
        } as TeamHubRoomRunStatuses,
      };
      skydive.emitHybridEvent("event.global_brake", {
        reason: "double_escape",
        origin: "skydive",
        timestampMs: Date.now(),
        activeHandoffIds: [],
      });
      await vi.waitFor(() => {
        expect(daemon.stopAllCalls).toBe(1);
        expect(teamhub.cancelCalls).toEqual([
          expect.objectContaining({
            roomId: "room_skydive_2_human2",
            runId: "run_live_9",
          }),
        ]);
      });

      // Rejects handoffDepth > 1 and invalid packets
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_depth2",
          handoffId: "handoff_depth2",
          handoffDepth: 2,
        }),
      );
      skydive.emitHybridEvent("event.delegate_background_task", {
        requestId: "req_bad",
        packet: { schemaVersion: 99 },
      });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find((c) => c.params.requestId === "req_depth2")
            ?.params,
        ).toMatchObject({
          ok: false,
          accepted: false,
          rejectionCode: "HANDOFF_DEPTH_EXCEEDED",
        });
        expect(
          skydive.rpcCalls.find((c) => c.params.requestId === "req_bad")
            ?.params,
        ).toMatchObject({
          ok: false,
          accepted: false,
          rejectionCode: "INVALID_HANDOFF_PACKET",
        });
      });
    } finally {
      await bridge.stop("quit");
      await coordinator.stop("quit");
    }
  });

  it("supports getMessage, listRoomRunStatuses, and cancelRoomRun on the shared IMessageTeamHubClient", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const client = new IMessageTeamHubClient({
      serverUrl: () => "https://teamhub.local",
      tenantId: () => "tenant_1",
      cookie: async () => "session=abc",
      fetch: async (input, init) => {
        const url = String(input);
        calls.push({
          url,
          method: init?.method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        if (url.endsWith("/messages/msg_1")) {
          return new Response(JSON.stringify({ id: "msg_1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (
          url.endsWith("/run-statuses") ||
          url.includes("/runtime-presentation-runs")
        ) {
          return new Response(
            JSON.stringify({ items: [{ run_id: "r1", status: "active" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            run_id: "r1",
            agent_actor_id: "agent_1",
            message_ids: [],
            status: "canceled",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const msg = await client.getMessage("room_1", "msg_1");
    expect(msg).toEqual({ ok: true, value: { id: "msg_1" } });

    const runs = await client.listRoomRunStatuses("room_1");
    expect(runs).toEqual({
      ok: true,
      value: { items: [{ run_id: "r1", status: "active" }] },
    });

    const presRuns = await client.listRoomRuntimePresentationRuns("room_1", {
      messageIds: ["msg_1"],
    });
    expect(presRuns.ok).toBe(true);
    expect(calls[2]!.url).toBe(
      "https://teamhub.local/v0/rooms/room_1/runtime-presentation-runs?message_id=msg_1",
    );

    const cancelled = await client.cancelRoomRun("room_1", "r1", "req_cancel");
    expect(cancelled).toEqual({
      ok: true,
      value: {
        run_id: "r1",
        agent_actor_id: "agent_1",
        message_ids: [],
        status: "canceled",
      },
    });
    expect(calls[3]).toEqual({
      url: "https://teamhub.local/v0/rooms/room_1/runs/r1/cancel",
      method: "POST",
      body: JSON.stringify({ request_id: "req_cancel" }),
    });
  });

  it("fences in-flight posts across tenant/account rebind, ignores foreign non-room.event SSE frames, and refreshes idle cursor for concurrent delegations", async () => {
    const bus = new EventBus();
    const daemon = new FakeDaemon();
    const skydive = new FakeSkydive();
    const teamhub = new FakeHybridTeamHub();
    teamhub.openRoomResults.set("tenant_2", {
      ok: true,
      value: { roomId: "room_skydive_2" },
    });
    const now = Date.parse("2026-12-28T12:00:00Z");
    const coordinator = new HybridCuaCoordinatorModule({
      backgroundSyncDebounceMs: 0,
      daemon,
      skydive,
    });
    const bridge = new HybridTeamHubBridgeModule({
      teamhub,
      coordinator,
      skydive,
      nowMs: () => now,
      sseReconnectBaseMs: 5,
    });
    const ctx = makeFakeContext(bus);
    await coordinator.start(ctx);
    await bridge.start(ctx);

    try {
      // 1) In-flight post to tenant_1 while tenant_2 rebinds must not corrupt or
      // wipe tenant_2 even when the old post finishes with 403.
      let finishOldPost!: (
        res: TeamHubResult<{ readonly messageId?: string }>,
      ) => void;
      let interceptedOld = false;
      teamhub.postHook = () => {
        if (!interceptedOld) {
          interceptedOld = true;
          return new Promise((resolve) => {
            finishOldPost = resolve;
          });
        }
        return Promise.resolve({ ok: true, value: { messageId: "msg_t2" } });
      };

      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_old_tenant",
          handoffId: "handoff_old_tenant",
        }),
      );
      await vi.waitFor(() => expect(finishOldPost).toBeDefined());

      // Rebind to tenant_2 while old post is suspended
      teamhub.meResult = {
        ok: true,
        value: { actorId: "human_1", tenantId: "tenant_2" },
      };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_new_tenant",
          handoffId: "handoff_new_tenant",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_new_tenant" &&
              c.params.accepted === true,
          ),
        ).toBe(true);
      });

      // Old post now fails with 403 -> must resolve HOST_SESSION_RESET and NOT wipe tenant_2
      finishOldPost({ ok: false, status: 403 });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find((c) => c.params.requestId === "req_old_tenant")
            ?.params,
        ).toMatchObject({
          ok: false,
          accepted: false,
          rejectionCode: "HOST_SESSION_RESET",
        });
      });

      // tenant_2's handoff is still active (retry returns accepted: true)
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_new_tenant_dup",
          handoffId: "handoff_new_tenant",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find(
            (c) => c.params.requestId === "req_new_tenant_dup",
          )?.params,
        ).toMatchObject({
          ok: true,
          accepted: true,
          handoffId: "handoff_new_tenant",
        });
      });

      // 2) Non-room.event SSE frames (e.g. resource.invalidated with higher
      // foreign room_seq) must NOT corrupt #roomSeq, so seq 501 delivers cleanly.
      skydive.rpcCalls.length = 0;
      teamhub.pushSse({
        event: "resource.invalidated",
        data: JSON.stringify({
          room_id: "room_skydive_2",
          room_seq: 9999,
        }),
      });
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_2",
          room_seq: 501,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_post_resync_501",
              message_kind: "conversation",
              author: { kind: "agent" },
              raw_message:
                "Finished post-resync (handoffId=handoff_new_tenant).",
            },
          },
        }),
      });

      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_new_tenant" &&
              c.params.kind === "completed",
          )?.params,
        ).toMatchObject({
          summary: "Finished post-resync (handoffId=handoff_new_tenant).",
          speak: true,
        });
      });
      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.kind === "failed",
        ),
      ).toBe(false);

      // 3) Concurrent delegations on an ALREADY-CACHED idle room advance
      // #roomSeq before posting and open a fresh SSE stream.
      teamhub.postHook = undefined;
      teamhub.runStatusesResult = {
        ok: true,
        value: { items: [] } as TeamHubRoomRunStatuses,
      };
      teamhub.endSseStream();
      await vi.waitFor(() => expect(teamhub.sseRunning).toBe(false));
      teamhub.latestSeq = 750;
      teamhub.eventsCalls.length = 0;
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_c1",
          handoffId: "handoff_conc_1",
        }),
      );
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_c2",
          handoffId: "handoff_conc_2",
        }),
      );
      await vi.waitFor(() => {
        expect(teamhub.eventsCalls.at(-1)).toEqual({
          roomId: "room_skydive_2",
          roomSeq: 750,
        });
      });
    } finally {
      await bridge.stop("quit");
      await coordinator.stop("quit");
    }
  });

  it("guards back-to-back queued runs, ignores late braked/untracked run events, and fails closed when latestRoomSeq fails", async () => {
    const bus = new EventBus();
    const daemon = new FakeDaemon();
    const skydive = new FakeSkydive();
    const teamhub = new FakeHybridTeamHub();
    const coordinator = new HybridCuaCoordinatorModule({
      backgroundSyncDebounceMs: 0,
      daemon,
      skydive,
    });
    const bridge = new HybridTeamHubBridgeModule({
      teamhub,
      coordinator,
      skydive,
      sseReconnectBaseMs: 5,
    });
    const ctx = makeFakeContext(bus);
    await coordinator.start(ctx);
    await bridge.start(ctx);

    try {
      // 1) latestRoomSeq failure on initial room open must fail closed without
      // binding #roomSeq = 0 or calling postMessage.
      teamhub.latestSeqResultOverride = { ok: false, status: 503 };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_seq_fail",
          handoffId: "handoff_seq_fail",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find((c) => c.params.requestId === "req_seq_fail")
            ?.params,
        ).toMatchObject({
          ok: false,
          accepted: false,
          rejectionCode: "CHANNEL_ROOM_UNAVAILABLE",
        });
      });
      expect(teamhub.postCalls).toHaveLength(0);

      // Recover latestRoomSeq and open room cleanly
      teamhub.latestSeqResultOverride = undefined;
      teamhub.latestSeq = 100;
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_b2b_1",
          handoffId: "handoff_b2b_1",
          goal: "First task",
        }),
      );
      await vi.waitFor(() => expect(teamhub.eventsCalls).toHaveLength(1));

      // 2) Back-to-back delegation: handoff_1 completes on message.created while
      // run_1 is still finishing; handoff_2 is queued as run_2 in TeamHub.
      // When run_1 emits status=completed, handoff_2 MUST NOT be prematurely completed.
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 101,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_1", status: "active" } },
        }),
      });
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 102,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_b2b_1",
              message_kind: "conversation",
              author: { kind: "agent" },
              raw_message: "First done (handoffId=handoff_b2b_1).",
            },
          },
        }),
      });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_b2b_1" &&
              c.params.kind === "completed",
          ),
        ).toBe(true);
      });

      // Dispatch handoff_2 while run_1 hasn't emitted terminal completed yet
      // (steering window: run_2 does not even exist yet, and msg_b2b_2 is NOT
      // linked to run_1 in runtime-presentation-runs).
      teamhub.postResult = { ok: true, value: { messageId: "msg_b2b_2" } };
      teamhub.runtimePresentationRunsByMessageId.set("msg_b2b_2", []);
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_b2b_2",
          handoffId: "handoff_b2b_2",
          goal: "Second steering task",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_b2b_2" &&
              c.params.accepted === true,
          ),
        ).toBe(true);
      });

      // run_1 finishes -> runtime-presentation-runs?message_id=msg_b2b_2 does
      // NOT contain run_1, so handoff_b2b_2 stays running (deterministically
      // verified after the lookup settles and via duplicate retry -> accepted: true).
      const callsBeforeRun1Complete =
        teamhub.runtimePresentationRunsCalls.length;
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 103,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_1", status: "completed" } },
        }),
      });
      await vi.waitFor(() => {
        expect(teamhub.runtimePresentationRunsCalls.length).toBeGreaterThan(
          callsBeforeRun1Complete,
        );
      });
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_b2b_2_dup",
          handoffId: "handoff_b2b_2",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find((c) => c.params.requestId === "req_b2b_2_dup")
            ?.params,
        ).toMatchObject({
          ok: true,
          accepted: true,
          handoffId: "handoff_b2b_2",
        });
      });
      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.handoffId === "handoff_b2b_2",
        ),
      ).toBe(false);

      // 3) Queued-run abort with NO prior `active` SSE event must still fail
      // its linked handoff (msg_b2b_2 linked to run_queued_2).
      teamhub.runtimePresentationRunsByMessageId.set("msg_b2b_2", [
        {
          run_id: "run_queued_2",
          room_id: "room_skydive_1",
          status: "aborted",
          replied: false,
          event_ordinal: 0,
          created_at: "2026-12-28T12:00:00Z",
          updated_at: "2026-12-28T12:00:01Z",
          agent: { id: "a1", kind: "agent", display_name: "Another Me" },
        },
      ]);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 104,
          event_type: "agent_run.status_changed",
          payload: {
            run: {
              run_id: "run_queued_2",
              status: "aborted",
              stop_reason: "canceled",
            },
          },
        }),
      });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_b2b_2" &&
              c.params.kind === "failed",
          ),
        ).toBe(true);
      });

      // 4) Global Brake aborts in-flight postMessage signal, serializes fresh
      // post-brake delegations behind #brakeDrain (listRoomRunStatuses + cancel),
      // and even under cross-host clock skew (server created_at behind Desktop)
      // a late pre-brake post never cancels or suppresses post-brake run_post_3.
      let finishSlowPreBrake!: (
        res: TeamHubResult<{ readonly messageId?: string }>,
      ) => void;
      let slowPreSignal: AbortSignal | undefined;
      teamhub.postHook = (opts) => {
        slowPreSignal = opts?.signal;
        return new Promise((resolve) => {
          finishSlowPreBrake = resolve;
        });
      };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_slow_pre",
          handoffId: "handoff_slow_pre",
          goal: "Slow pre-brake task",
        }),
      );
      await vi.waitFor(() => expect(finishSlowPreBrake).toBeDefined());
      expect(slowPreSignal?.aborted).toBe(false);

      let releaseBrakeListStatuses!: (
        res: TeamHubResult<TeamHubRoomRunStatuses>,
      ) => void;
      teamhub.runStatusesHook = () =>
        new Promise((resolve) => {
          releaseBrakeListStatuses = resolve;
        });

      const brakePromise = coordinator.triggerDesktopGlobalBrake();
      await vi.waitFor(() => expect(releaseBrakeListStatuses).toBeDefined());
      // Brake immediately aborts the pre-brake postMessage AbortSignal!
      expect(slowPreSignal?.aborted).toBe(true);

      // Dispatch fresh post-brake handoff_post_brake_3 while brake's
      // listRoomRunStatuses is still in flight: it MUST wait on #brakeDrain
      // before calling postMessage!
      teamhub.postHook = undefined;
      teamhub.postResult = { ok: true, value: { messageId: "msg_post_3" } };
      const postCallsBeforeDrain = teamhub.postCalls.length;
      teamhub.cancelCalls.length = 0;
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_post_brake_3",
          handoffId: "handoff_post_brake_3",
          goal: "Fresh task after brake",
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(teamhub.postCalls.length).toBe(postCallsBeforeDrain);

      // Now finish brake's listRoomRunStatuses -> run_2 canceled -> post-brake
      // delegation unblocks and posts cleanly.
      teamhub.runStatusesHook = undefined;
      releaseBrakeListStatuses({
        ok: true,
        value: {
          items: [
            {
              run_id: "run_2",
              room_id: "room_skydive_1",
              status: "active",
              replied: false,
              event_ordinal: 0,
              created_at: "2026-12-28T11:59:00Z",
              updated_at: "2026-12-28T11:59:00Z",
              agent: { id: "a1", kind: "agent", display_name: "Another Me" },
            },
          ],
        } as TeamHubRoomRunStatuses,
      });
      await brakePromise;
      await vi.waitFor(() => {
        expect(teamhub.cancelCalls.some((c) => c.runId === "run_2")).toBe(true);
      });

      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_post_brake_3" &&
              c.params.accepted === true,
          ),
        ).toBe(true);
      });

      // Even if a slow pre-brake postMessage still resolves after post-brake
      // work started AND the remote server's clock is behind Desktop Date.now()
      // (2020-01-01), run_post_3 must NEVER be canceled or added to canceledRunIds!
      const skewedPastIso = "2020-01-01T00:00:00Z";
      teamhub.runtimePresentationRunsByMessageId.set("msg_slow_pre", [
        {
          run_id: "run_post_3",
          room_id: "room_skydive_1",
          status: "active",
          replied: false,
          event_ordinal: 0,
          created_at: skewedPastIso,
          updated_at: skewedPastIso,
          agent: { id: "a1", kind: "agent", display_name: "Another Me" },
        },
      ]);
      finishSlowPreBrake({ ok: true, value: { messageId: "msg_slow_pre" } });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_slow_pre" &&
              c.params.rejectionCode === "GLOBAL_BRAKE_ABORTED",
          ),
        ).toBe(true);
      });
      expect(teamhub.cancelCalls.some((c) => c.runId === "run_post_3")).toBe(
        false,
      );

      // Delayed active + aborted events from braked run_2 and unrelated run_unknown
      teamhub.runtimePresentationRunsByMessageId.set("msg_post_3", []);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 105,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_2", status: "active" } },
        }),
      });
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 106,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_2", status: "aborted" } },
        }),
      });
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 107,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_unknown", status: "aborted" } },
        }),
      });
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 108,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_post_brake_3",
              message_kind: "conversation",
              author: { kind: "agent" },
              raw_message: "Post-brake done (handoffId=handoff_post_brake_3).",
            },
          },
        }),
      });

      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_post_brake_3" &&
              c.params.kind === "completed",
          ),
        ).toBe(true);
      });
      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.kind === "failed",
        ),
      ).toBe(false);

      // 5) Idle cached room returning 404 on latestRoomSeq must clear bound
      // state and automatically reopen the skydive Channel Room cleanly.
      teamhub.endSseStream();
      await vi.waitFor(() => expect(teamhub.sseRunning).toBe(false));
      let seqAttempts = 0;
      const origLatestSeq = teamhub.latestRoomSeq.bind(teamhub);
      teamhub.latestRoomSeq = async () => {
        seqAttempts += 1;
        if (seqAttempts === 1) return { ok: false, status: 404 };
        return await origLatestSeq();
      };
      teamhub.openRoomResults.set("tenant_1", {
        ok: true,
        value: { roomId: "room_skydive_reopened" },
      });
      teamhub.latestSeq = 200;
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_reopen_404",
          handoffId: "handoff_reopen_404",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find((c) => c.params.requestId === "req_reopen_404")
            ?.params,
        ).toMatchObject({
          ok: true,
          accepted: true,
          handoffId: "handoff_reopen_404",
        });
      });
      expect(teamhub.postCalls.at(-1)?.roomId).toBe("room_skydive_reopened");

      // 6) Global Brake firing while listRoomRuntimePresentationRuns is in
      // flight on a `completed` run event must NOT overwrite the braked
      // `"failed"` handoff back to `"completed"` or emit a completed note.
      let releaseOwnershipLookup!: () => void;
      teamhub.runtimePresentationRunsHook = () =>
        new Promise<void>((resolve) => {
          releaseOwnershipLookup = resolve;
        });
      teamhub.runtimePresentationRunsByMessageId.set("msg_post_3", [
        {
          run_id: "run_reopened_1",
          room_id: "room_skydive_reopened",
          status: "completed",
          replied: false,
          event_ordinal: 1,
          created_at: "2026-12-28T12:10:00Z",
          updated_at: "2026-12-28T12:10:05Z",
          agent: { id: "a1", kind: "agent", display_name: "Another Me" },
        },
      ]);
      skydive.rpcCalls.length = 0;
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_reopened",
          room_seq: 201,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_reopened_1", status: "completed" } },
        }),
      });
      await vi.waitFor(() => expect(releaseOwnershipLookup).toBeDefined());

      await coordinator.triggerDesktopGlobalBrake();
      skydive.rpcCalls.length = 0;
      teamhub.runtimePresentationRunsHook = undefined;
      releaseOwnershipLookup();

      // Re-dispatching handoff_reopen_404 must report HANDOFF_ALREADY_FAILED
      // (proving it was NOT overwritten to HANDOFF_ALREADY_COMPLETED) and emit
      // zero completion notes.
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_reopen_404_check",
          handoffId: "handoff_reopen_404",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find(
            (c) => c.params.requestId === "req_reopen_404_check",
          )?.params,
        ).toMatchObject({
          ok: false,
          accepted: false,
          handoffId: "handoff_reopen_404",
          rejectionCode: "HANDOFF_ALREADY_FAILED",
        });
      });
      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.handoffId === "handoff_reopen_404" &&
            c.params.kind === "completed",
        ),
      ).toBe(false);
    } finally {
      await bridge.stop("quit");
      await coordinator.stop("quit");
    }
  });

  it("prunes canceled pre-brake runs from activeRunIds, tracks post-approval continuation runs, and stops mid-batch completion on brake", async () => {
    const bus = new EventBus();
    const daemon = new FakeDaemon();
    const skydive = new FakeSkydive();
    const teamhub = new FakeHybridTeamHub();
    const coordinator = new HybridCuaCoordinatorModule({
      backgroundSyncDebounceMs: 0,
      daemon,
      skydive,
    });
    const bridge = new HybridTeamHubBridgeModule({
      teamhub,
      coordinator,
      skydive,
      sseReconnectBaseMs: 5,
    });
    const ctx = makeFakeContext(bus);
    await coordinator.start(ctx);
    await bridge.start(ctx);

    try {
      // 1) Pre-brake run whose SSE `active` arrives while brake's
      // listRoomRunStatuses is in flight must be removed from #activeRunIds
      // once canceled so activeCount drops cleanly back to 0.
      teamhub.latestSeq = 300;
      teamhub.postResult = { ok: true, value: { messageId: "msg_pre_active" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_pre_active",
          handoffId: "handoff_pre_active",
        }),
      );
      await vi.waitFor(() => expect(teamhub.eventsCalls).toHaveLength(1));

      let releaseBrakeRuns!: (
        res: TeamHubResult<TeamHubRoomRunStatuses>,
      ) => void;
      teamhub.runStatusesHook = () =>
        new Promise((resolve) => {
          releaseBrakeRuns = resolve;
        });
      const brakePromise = coordinator.triggerDesktopGlobalBrake();
      await vi.waitFor(() => expect(releaseBrakeRuns).toBeDefined());
      // Global Brake stops SSE immediately so pre-brake frames cannot land
      // while brake cancellation drains.
      expect(teamhub.sseRunning).toBe(false);

      skydive.rpcCalls.length = 0;
      teamhub.runStatusesHook = undefined;
      releaseBrakeRuns({
        ok: true,
        value: {
          items: [
            {
              run_id: "run_pre_late",
              room_id: "room_skydive_1",
              status: "active",
              replied: false,
              event_ordinal: 0,
              created_at: "2026-12-28T13:00:00Z",
              updated_at: "2026-12-28T13:00:00Z",
              agent: { id: "a1", kind: "agent", display_name: "Another Me" },
            },
          ],
        } as TeamHubRoomRunStatuses,
      });
      await brakePromise;
      await vi.waitFor(() => {
        expect(
          teamhub.cancelCalls.some((c) => c.runId === "run_pre_late"),
        ).toBe(true);
      });

      // 2) Post-approval continuation run triggered by hidden agent_runtime
      // message (carrying card_context_message_id) matches handoff ownership
      // when completing silently without plain-text reply.
      teamhub.latestSeq = 300;
      teamhub.postResult = {
        ok: true,
        value: { messageId: "msg_approve_src" },
      };
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_post_approve",
          handoffId: "handoff_post_approve",
          goal: "Submit approved expense",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_post_approve" &&
              c.params.accepted === true,
          ),
        ).toBe(true);
      });

      // Delayed active/aborted frames for canceled run_pre_late arriving on the
      // new SSE stream must remain ignored without resurrecting state.
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 301,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_pre_late", status: "active" } },
        }),
      });
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 302,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_pre_late", status: "aborted" } },
        }),
      });

      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 303,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_decision_card_1",
              card: {
                intent: "decision_requested",
                status: "pending",
                title: "Approve expense submission",
              },
            },
          },
        }),
      });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_post_approve" &&
              c.params.kind === "approval_needed",
          ),
        ).toBe(true);
      });

      teamhub.messagesById.set("msg_decision_card_1", {
        id: "msg_decision_card_1",
        card: {
          intent: "decision_requested",
          status: "approved",
          title: "Approve expense submission",
        },
      } as TeamHubMessage);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 304,
          event_type: "card.changed",
          payload: { message_id: "msg_decision_card_1" },
        }),
      });
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 305,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_runtime_cont_1",
              message_kind: "agent_runtime",
              card_context_message_id: "msg_decision_card_1",
              author: { kind: "human" },
              raw_message: "@Another Me approved",
            },
          },
        }),
      });

      // Continuation run is linked ONLY to msg_runtime_cont_1 (not msg_approve_src).
      teamhub.runtimePresentationRunsByMessageId.set("msg_approve_src", []);
      teamhub.runtimePresentationRunsByMessageId.set("msg_runtime_cont_1", [
        {
          run_id: "run_cont_after_approve",
          room_id: "room_skydive_1",
          status: "completed",
          replied: false,
          event_ordinal: 1,
          created_at: "2026-12-28T13:01:00Z",
          updated_at: "2026-12-28T13:01:05Z",
          agent: { id: "a1", kind: "agent", display_name: "Another Me" },
        },
      ]);
      skydive.rpcCalls.length = 0;
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 306,
          event_type: "agent_run.status_changed",
          payload: {
            run: { run_id: "run_cont_after_approve", status: "completed" },
          },
        }),
      });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_post_approve" &&
              c.params.kind === "completed",
          ),
        ).toBe(true);
      });
      expect(
        teamhub.runtimePresentationRunsCalls.some(
          (c) =>
            c.messageIds?.length === 1 &&
            c.messageIds[0] === "msg_runtime_cont_1",
        ),
      ).toBe(true);

      // 3) Mid-batch Global Brake firing during the first injectNote of
      // #completeSilentHandoffs must NOT overwrite the second batched handoff
      // from "failed" back to "completed".
      teamhub.postResult = { ok: true, value: { messageId: "msg_mid_1" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_mid_1",
          handoffId: "handoff_mid_1",
          goal: "First batched task",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_mid_1" &&
              c.params.accepted === true,
          ),
        ).toBe(true);
      });
      teamhub.postResult = { ok: true, value: { messageId: "msg_mid_2" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_mid_2",
          handoffId: "handoff_mid_2",
          goal: "Second batched task",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_mid_2" &&
              c.params.accepted === true,
          ),
        ).toBe(true);
      });

      const sharedRun = {
        run_id: "run_mid_batch",
        room_id: "room_skydive_1",
        status: "completed" as const,
        replied: false,
        event_ordinal: 1,
        created_at: "2026-12-28T13:02:00Z",
        updated_at: "2026-12-28T13:02:05Z",
        agent: { id: "a1", kind: "agent" as const, display_name: "Another Me" },
      };
      teamhub.runtimePresentationRunsByMessageId.set("msg_mid_1", [sharedRun]);
      teamhub.runtimePresentationRunsByMessageId.set("msg_mid_2", [sharedRun]);

      skydive.rpcCalls.length = 0;
      let triggeredMidBatchBrake = false;
      skydive.rpcHook = async (method, params) => {
        if (
          !triggeredMidBatchBrake &&
          method === "session.inject_background_note" &&
          params.handoffId === "handoff_mid_1" &&
          params.kind === "completed"
        ) {
          triggeredMidBatchBrake = true;
          await coordinator.triggerDesktopGlobalBrake();
        }
      };

      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 307,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_mid_batch", status: "completed" } },
        }),
      });
      await vi.waitFor(() => expect(triggeredMidBatchBrake).toBe(true));
      skydive.rpcHook = undefined;

      // Re-dispatching handoff_mid_2 must report HANDOFF_ALREADY_FAILED (not
      // HANDOFF_ALREADY_COMPLETED) and emit zero completed note for it.
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_mid_2_check",
          handoffId: "handoff_mid_2",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find((c) => c.params.requestId === "req_mid_2_check")
            ?.params,
        ).toMatchObject({
          ok: false,
          accepted: false,
          handoffId: "handoff_mid_2",
          rejectionCode: "HANDOFF_ALREADY_FAILED",
        });
      });
      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.handoffId === "handoff_mid_2" &&
            c.params.kind === "completed",
        ),
      ).toBe(false);
    } finally {
      await bridge.stop("quit");
      await coordinator.stop("quit");
    }
  });

  it("prefers running handoffs over awaiting_approval for replies/cards and unblocks resolved cards per handoff", async () => {
    const bus = new EventBus();
    const daemon = new FakeDaemon();
    const skydive = new FakeSkydive();
    const teamhub = new FakeHybridTeamHub();
    const coordinator = new HybridCuaCoordinatorModule({
      backgroundSyncDebounceMs: 0,
      daemon,
      skydive,
    });
    const bridge = new HybridTeamHubBridgeModule({
      teamhub,
      coordinator,
      skydive,
      sseReconnectBaseMs: 5,
    });
    const ctx = makeFakeContext(bus);
    await coordinator.start(ctx);
    await bridge.start(ctx);

    try {
      // H1 starts and blocks on decision card C1.
      teamhub.latestSeq = 400;
      teamhub.postResult = { ok: true, value: { messageId: "msg_h1" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_h1",
          handoffId: "handoff_h1",
          goal: "Task H1",
        }),
      );
      await vi.waitFor(() => expect(teamhub.eventsCalls).toHaveLength(1));

      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 401,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_card_c1",
              card: {
                intent: "decision_requested",
                status: "pending",
                title: "Approve H1",
              },
            },
          },
        }),
      });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_h1" &&
              c.params.kind === "approval_needed",
          ),
        ).toBe(true);
      });

      // H2 starts while H1 is awaiting_approval and replies WITHOUT a handoffId tag:
      // must match H2 (running), NOT H1 (awaiting_approval).
      teamhub.postResult = { ok: true, value: { messageId: "msg_h2" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_h2",
          handoffId: "handoff_h2",
          goal: "Task H2",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_h2" &&
              c.params.accepted === true,
          ),
        ).toBe(true);
      });

      skydive.rpcCalls.length = 0;
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 402,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_reply_h2",
              message_kind: "conversation",
              author: { kind: "agent" },
              raw_message: "H2 plain-text answer without explicit tag.",
            },
          },
        }),
      });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_h2" &&
              c.params.kind === "completed",
          ),
        ).toBe(true);
      });
      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.handoffId === "handoff_h1" &&
            c.params.kind === "completed",
        ),
      ).toBe(false);

      // H3 starts while H1 is still awaiting C1, and posts decision card C3:
      // C3 must bind to H3 (running), so Run 3 completing while C3 is pending
      // does NOT prematurely complete H3.
      teamhub.postResult = { ok: true, value: { messageId: "msg_h3" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_h3",
          handoffId: "handoff_h3",
          goal: "Task H3",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_h3" &&
              c.params.accepted === true,
          ),
        ).toBe(true);
      });

      skydive.rpcCalls.length = 0;
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 403,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_card_c3",
              card: {
                intent: "decision_requested",
                status: "pending",
                title: "Approve H3",
              },
            },
          },
        }),
      });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_h3" &&
              c.params.kind === "approval_needed",
          ),
        ).toBe(true);
      });

      // Run 3 finishes while H3 is awaiting approval on C3: must NOT complete H3.
      teamhub.runtimePresentationRunsByMessageId.set("msg_h3", [
        {
          run_id: "run_h3_initial",
          room_id: "room_skydive_1",
          status: "completed",
          replied: false,
          event_ordinal: 1,
          created_at: "2026-12-28T14:20:00Z",
          updated_at: "2026-12-28T14:20:05Z",
          agent: { id: "a1", kind: "agent", display_name: "Another Me" },
        },
      ]);
      skydive.rpcCalls.length = 0;
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 404,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_h3_initial", status: "completed" } },
        }),
      });

      // Approve H1's card C1 while H3's card C3 is STILL pending: H1 must
      // unblock to running independently, so H1's silent continuation run
      // completes H1 while H3 stays awaiting_approval.
      teamhub.messagesById.set("msg_card_c1", {
        id: "msg_card_c1",
        card: {
          intent: "decision_requested",
          status: "approved",
          title: "Approve H1",
        },
      } as TeamHubMessage);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 405,
          event_type: "card.changed",
          payload: { message_id: "msg_card_c1" },
        }),
      });
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 406,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_runtime_h1_cont",
              message_kind: "agent_runtime",
              card_context_message_id: "msg_card_c1",
              author: { kind: "human" },
              raw_message: "@Another Me approved H1",
            },
          },
        }),
      });
      teamhub.runtimePresentationRunsByMessageId.set("msg_h1", []);
      teamhub.runtimePresentationRunsByMessageId.set("msg_runtime_h1_cont", [
        {
          run_id: "run_h1_cont",
          room_id: "room_skydive_1",
          status: "completed",
          replied: false,
          event_ordinal: 1,
          created_at: "2026-12-28T14:21:00Z",
          updated_at: "2026-12-28T14:21:05Z",
          agent: { id: "a1", kind: "agent", display_name: "Another Me" },
        },
      ]);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 407,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_h1_cont", status: "completed" } },
        }),
      });

      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_h1" &&
              c.params.kind === "completed",
          ),
        ).toBe(true);
      });
      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.handoffId === "handoff_h3" &&
            c.params.kind === "completed",
        ),
      ).toBe(false);

      // Re-dispatching H3 confirms H3 is still active (awaiting_approval), NOT completed.
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_h3_dup",
          handoffId: "handoff_h3",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find((c) => c.params.requestId === "req_h3_dup")
            ?.params,
        ).toMatchObject({
          ok: true,
          accepted: true,
          handoffId: "handoff_h3",
        });
      });
    } finally {
      await bridge.stop("quit");
      await coordinator.stop("quit");
    }
  });

  it("ignores non-blocking search_key tips and settles denied room_creation for H1 even while H2 has an active run", async () => {
    const bus = new EventBus();
    const daemon = new FakeDaemon();
    const skydive = new FakeSkydive();
    const teamhub = new FakeHybridTeamHub();
    const coordinator = new HybridCuaCoordinatorModule({
      backgroundSyncDebounceMs: 0,
      daemon,
      skydive,
    });
    const bridge = new HybridTeamHubBridgeModule({
      teamhub,
      coordinator,
      skydive,
      sseReconnectBaseMs: 5,
    });
    const ctx = makeFakeContext(bus);
    await coordinator.start(ctx);
    await bridge.start(ctx);
    try {
      // H1 starts and posts msg_h1, then emits a non-blocking search_key tip
      // followed by a blocking room_creation decision card, and its run ends.
      teamhub.latestSeq = 500;
      teamhub.postResult = { ok: true, value: { messageId: "msg_h1" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_rc_1",
          handoffId: "handoff_rc_1",
          goal: "Create collaboration room",
        }),
      );
      await vi.waitFor(() => expect(teamhub.eventsCalls).toHaveLength(1));

      // Non-blocking search_key setup_tip must not put H1 into awaiting_approval.
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 501,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_tip_1",
              card: {
                intent: "decision_requested",
                kind: "search_key",
                status: "pending",
                decision_id: "dec_tip_1",
                version: 1,
                title: "Configure web search key",
                search_key: { backend: "tavily", reason: "setup_tip" },
              },
            },
          },
        }),
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.kind === "approval_needed",
        ),
      ).toBe(false);

      // Blocking room_creation card puts H1 into awaiting_approval, then H1's
      // originating run ends while H2 starts an active run.
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 502,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_card_rc_1",
              card: {
                intent: "decision_requested",
                kind: "room_creation",
                status: "pending",
                decision_id: "dec_rc_1",
                version: 1,
                title: "Create Design Sync room",
              },
            },
          },
        }),
      });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_rc_1" &&
              c.params.kind === "approval_needed",
          ),
        ).toBe(true);
      });

      teamhub.postResult = { ok: true, value: { messageId: "msg_h2" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_rc_2",
          handoffId: "handoff_rc_2",
          goal: "Second concurrent task",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_rc_2" &&
              c.params.accepted === true,
          ),
        ).toBe(true);
      });

      // H2 has an active run, while H1's originating run already completed.
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 503,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_h2", status: "active" } },
        }),
      });
      teamhub.messagesById.set("msg_card_rc_1", {
        id: "msg_card_rc_1",
        card: {
          intent: "decision_requested",
          kind: "room_creation",
          status: "denied",
          decision_id: "dec_rc_1",
          version: 2,
          title: "Create Design Sync room",
        },
      } as unknown as TeamHubMessage);
      teamhub.runtimePresentationRunsByMessageId.set("msg_h1", [
        {
          run_id: "run_h2",
          room_id: "room_skydive_1",
          status: "active",
          replied: false,
          event_ordinal: 1,
          created_at: "2026-12-28T14:30:00Z",
          updated_at: "2026-12-28T14:30:01Z",
          agent: { id: "a1", kind: "agent", display_name: "Another Me" },
        },
        {
          run_id: "run_h1",
          room_id: "room_skydive_1",
          status: "completed",
          replied: false,
          event_ordinal: 2,
          created_at: "2026-12-28T14:29:00Z",
          updated_at: "2026-12-28T14:29:10Z",
          agent: { id: "a1", kind: "agent", display_name: "Another Me" },
        },
      ]);

      // Denying H1's room_creation card must settle H1 to failed even though
      // H2's run_h2 is concurrently active.
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 504,
          event_type: "card.changed",
          payload: { message_id: "msg_card_rc_1" },
        }),
      });

      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_rc_1" &&
              c.params.kind === "failed",
          ),
        ).toBe(true);
      });

      // Re-dispatching H1 proves it settled to failed (not stuck in running).
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_rc_1_dup",
          handoffId: "handoff_rc_1",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find((c) => c.params.requestId === "req_rc_1_dup")
            ?.params,
        ).toMatchObject({
          ok: false,
          accepted: false,
          handoffId: "handoff_rc_1",
          rejectionCode: "HANDOFF_ALREADY_FAILED",
        });
      });
    } finally {
      await bridge.stop("quit");
      await coordinator.stop("quit");
    }
  });

  it("drops late post-brake/canceled messages, keeps authorizing OAuth cards pending, and settles withdrawn/expired/404 cards", async () => {
    const bus = new EventBus();
    const daemon = new FakeDaemon();
    const skydive = new FakeSkydive();
    const teamhub = new FakeHybridTeamHub();
    const coordinator = new HybridCuaCoordinatorModule({
      backgroundSyncDebounceMs: 0,
      daemon,
      skydive,
    });
    const bridge = new HybridTeamHubBridgeModule({
      teamhub,
      coordinator,
      skydive,
      sseReconnectBaseMs: 5,
    });
    const ctx = makeFakeContext(bus);
    await coordinator.start(ctx);
    await bridge.start(ctx);
    try {
      // 1) Start H1, brake it (recording run_pre_braked in canceledRunIds and
      // stopping SSE), then start H2 on a fresh cursor.
      teamhub.latestSeq = 700;
      teamhub.postResult = { ok: true, value: { messageId: "msg_pre_h1" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_late_h1",
          handoffId: "handoff_late_h1",
          goal: "Pre-brake task",
        }),
      );
      await vi.waitFor(() => expect(teamhub.eventsCalls).toHaveLength(1));

      teamhub.runStatusesResult = {
        ok: true,
        value: {
          items: [
            {
              run_id: "run_pre_braked",
              room_id: "room_skydive_1",
              status: "active",
              replied: false,
              event_ordinal: 1,
              created_at: "2026-12-28T15:00:00Z",
              updated_at: "2026-12-28T15:00:01Z",
              agent: { id: "a1", kind: "agent", display_name: "Another Me" },
            },
          ],
        } as TeamHubRoomRunStatuses,
      };
      await coordinator.triggerDesktopGlobalBrake();
      expect(teamhub.sseRunning).toBe(false);

      // Start post-brake H2 (refreshes cursor via latestRoomSeq -> 710).
      teamhub.latestSeq = 710;
      teamhub.postResult = { ok: true, value: { messageId: "msg_post_h2" } };
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_late_h2",
          handoffId: "handoff_late_h2",
          goal: "Post-brake task",
        }),
      );
      await vi.waitFor(() => expect(teamhub.eventsCalls).toHaveLength(2));
      expect(teamhub.eventsCalls[1]?.roomSeq).toBe(710);

      // Late reply tagging terminal handoff_late_h1 must NOT overwrite H1 or
      // falsely complete H2.
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 711,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_late_tagged_h1",
              author: { kind: "agent" },
              raw_message: "Done handoffId=handoff_late_h1",
            },
          },
        }),
      });

      // Late untagged reply authored by canceled run_pre_braked while
      // run_pre_braked is still winding down (`status: "active"`) AND
      // post-brake run_post_h2 is `queued: true` must be dropped via
      // runtime-presentation-runs lookup, leaving H2 running.
      teamhub.runtimePresentationRunsByMessageId.set("msg_late_untagged", [
        {
          run_id: "run_pre_braked",
          room_id: "room_skydive_1",
          status: "active",
          replied: false,
          event_ordinal: 2,
          created_at: "2026-12-28T15:00:00Z",
          updated_at: "2026-12-28T15:00:02Z",
          agent: { id: "a1", kind: "agent", display_name: "Another Me" },
        },
        {
          run_id: "run_post_h2",
          room_id: "room_skydive_1",
          status: "active",
          queued: true,
          replied: false,
          event_ordinal: 0,
          created_at: "2026-12-28T15:00:03Z",
          updated_at: "2026-12-28T15:00:03Z",
          agent: { id: "a1", kind: "agent", display_name: "Another Me" },
        },
      ]);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 712,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_late_untagged",
              author: { kind: "agent" },
              raw_message: "Pre-brake untagged output",
            },
          },
        }),
      });
      await vi.waitFor(() => {
        expect(
          teamhub.runtimePresentationRunsCalls.some((c) =>
            c.messageIds?.includes("msg_late_untagged"),
          ),
        ).toBe(true);
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.kind === "completed",
        ),
      ).toBe(false);

      // 2) connection_auth card transitioning to status="authorizing" keeps
      // awaitingApprovalCount=1 and emits NO background-state reset.
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 713,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_oauth_card",
              card: {
                intent: "decision_requested",
                kind: "connection_auth",
                status: "pending",
                decision_id: "dec_oauth_1",
                version: 1,
                title: "Connect Google Calendar",
              },
            },
          },
        }),
      });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_late_h2" &&
              c.params.kind === "approval_needed",
          ),
        ).toBe(true);
      });

      skydive.rpcCalls.length = 0;
      const getMessageCountBeforeAuthorizing = teamhub.getMessageCalls.length;
      teamhub.messagesById.set("msg_oauth_card", {
        id: "msg_oauth_card",
        card: {
          intent: "decision_requested",
          kind: "connection_auth",
          status: "authorizing",
          decision_id: "dec_oauth_1",
          version: 2,
          title: "Connect Google Calendar",
        },
      } as unknown as TeamHubMessage);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 714,
          event_type: "card.changed",
          payload: { message_id: "msg_oauth_card" },
        }),
      });
      await vi.waitFor(() => {
        expect(teamhub.getMessageCalls.length).toBeGreaterThan(
          getMessageCountBeforeAuthorizing,
        );
      });
      await Promise.resolve();
      await Promise.resolve();
      // Still awaiting approval: authorizing card.changed must NOT emit any
      // host.update_background_state update clearing awaitingApprovalCount.
      expect(
        skydive.rpcCalls.some(
          (c) => c.method === "host.update_background_state",
        ),
      ).toBe(false);

      // 3) Card expires with outcome_code="withdrawn_by_agent" while H2's run
      // is already inactive -> settles H2 cleanly to failed instead of running.
      teamhub.messagesById.set("msg_oauth_card", {
        id: "msg_oauth_card",
        card: {
          intent: "decision_requested",
          kind: "connection_auth",
          status: "expired",
          outcome_code: "withdrawn_by_agent",
          decision_id: "dec_oauth_1",
          version: 3,
          title: "Connect Google Calendar",
        },
      } as unknown as TeamHubMessage);
      teamhub.runtimePresentationRunsByMessageId.set("msg_post_h2", [
        {
          run_id: "run_post_h2",
          room_id: "room_skydive_1",
          status: "completed",
          replied: false,
          event_ordinal: 1,
          created_at: "2026-12-28T15:01:00Z",
          updated_at: "2026-12-28T15:01:05Z",
          agent: { id: "a1", kind: "agent", display_name: "Another Me" },
        },
      ]);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 715,
          event_type: "card.changed",
          payload: { message_id: "msg_oauth_card" },
        }),
      });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_late_h2" &&
              c.params.kind === "failed",
          ),
        ).toBe(true);
      });
      // Re-dispatching H1 confirms H1 stayed failed (never overwritten to completed).
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_late_h1_dup",
          handoffId: "handoff_late_h1",
        }),
      );
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.find((c) => c.params.requestId === "req_late_h1_dup")
            ?.params,
        ).toMatchObject({
          ok: false,
          accepted: false,
          handoffId: "handoff_late_h1",
          rejectionCode: "HANDOFF_ALREADY_FAILED",
        });
      });

      // 4) Early-approval races:
      // (a) When a continuation wake message M2 arrives before originating run
      // R1 finishes, R1 completing must NOT prematurely complete the handoff.
      // (b) Async-executed connector_write cards stay open through `approved`
      // and `executing` so R1 completing cannot settle the handoff before
      // external execution finishes.
      teamhub.latestSeq = 730;
      teamhub.postResult = { ok: true, value: { messageId: "msg_early_m1" } };
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_early_1",
          handoffId: "handoff_early_1",
          goal: "Send approved email after tool turn",
        }),
      );
      await vi.waitFor(() =>
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_early_1" &&
              c.params.accepted === true,
          ),
        ).toBe(true),
      );
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 731,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_cw_card",
              card: {
                intent: "decision_requested",
                kind: "connector_write",
                status: "pending",
                decision_id: "dec_cw_1",
                version: 1,
                title: "Send report email",
              },
            },
          },
        }),
      });
      await vi.waitFor(() =>
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_early_1" &&
              c.params.kind === "approval_needed",
          ),
        ).toBe(true),
      );

      // Approve moves connector_write to `approved` / `executing`: card stays
      // open (awaiting_approval) so R1 completing cannot settle it early.
      skydive.rpcCalls.length = 0;
      const getCountBeforeCw = teamhub.getMessageCalls.length;
      teamhub.messagesById.set("msg_cw_card", {
        id: "msg_cw_card",
        card: {
          intent: "decision_requested",
          kind: "connector_write",
          status: "approved",
          decision_id: "dec_cw_1",
          version: 2,
          title: "Send report email",
        },
      } as unknown as TeamHubMessage);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 732,
          event_type: "card.changed",
          payload: { message_id: "msg_cw_card" },
        }),
      });
      await vi.waitFor(() =>
        expect(teamhub.getMessageCalls.length).toBeGreaterThan(
          getCountBeforeCw,
        ),
      );
      teamhub.runtimePresentationRunsByMessageId.set("msg_early_m1", [
        {
          run_id: "run_early_r1",
          room_id: "room_skydive_1",
          status: "completed",
          replied: false,
          event_ordinal: 1,
          created_at: "2026-12-28T15:10:00Z",
          updated_at: "2026-12-28T15:10:02Z",
          agent: { id: "a1", kind: "agent", display_name: "Another Me" },
        },
      ]);
      // While connector_write is still in `approved` (async executing), R1
      // completing must NOT settle the handoff (it remains awaiting_approval).
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 733,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_early_r1", status: "completed" } },
        }),
      });

      // Even after `executed` + wake M2 arrive before another pre-approval run
      // finishes, querying only latest source message ID (`msg_early_m2`)
      // prevents R1 from falsely completing the handoff before R2 runs.
      const getCountBeforeExecuted = teamhub.getMessageCalls.length;
      teamhub.messagesById.set("msg_cw_card", {
        id: "msg_cw_card",
        card: {
          intent: "decision_requested",
          kind: "connector_write",
          status: "executed",
          decision_id: "dec_cw_1",
          version: 3,
          title: "Send report email",
        },
      } as unknown as TeamHubMessage);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 734,
          event_type: "card.changed",
          payload: { message_id: "msg_cw_card" },
        }),
      });
      await vi.waitFor(() =>
        expect(teamhub.getMessageCalls.length).toBeGreaterThan(
          getCountBeforeExecuted,
        ),
      );
      // SSE processed seq 733 before fetching seq 734: R1 did not complete H1.
      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.handoffId === "handoff_early_1" &&
            c.params.kind === "completed",
        ),
      ).toBe(false);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 735,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_early_m2",
              message_kind: "agent_runtime",
              card_context_message_id: "msg_cw_card",
              author: { kind: "human" },
              raw_message: "@Another Me executed connector_write",
            },
          },
        }),
      });
      teamhub.runtimePresentationRunsByMessageId.set("msg_early_m2", []);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 736,
          event_type: "agent_run.status_changed",
          payload: { run: { run_id: "run_early_r1", status: "completed" } },
        }),
      });
      await vi.waitFor(() =>
        expect(
          teamhub.runtimePresentationRunsCalls.some(
            (c) =>
              c.messageIds?.length === 1 && c.messageIds[0] === "msg_early_m2",
          ),
        ).toBe(true),
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.handoffId === "handoff_early_1" &&
            c.params.kind === "completed",
        ),
      ).toBe(false);
    } finally {
      await bridge.stop("quit");
      await coordinator.stop("quit");
    }
  });

  it("submits direct /v0/decisions/:id approvals, handles pending version bumps and 403/409 recovery, and fences prompts against Global Brake", async () => {
    const bus = new EventBus();
    const daemon = new FakeDaemon();
    const skydive = new FakeSkydive();
    const teamhub = new FakeHybridTeamHub();
    const coordinator = new HybridCuaCoordinatorModule({
      backgroundSyncDebounceMs: 0,
      daemon,
      skydive,
    });

    const prompted: PendingDecisionPrompt[] = [];
    const promptResponses: Array<
      DecisionPromptChoice | (() => Promise<DecisionPromptChoice>)
    > = [];
    const bridge = new HybridTeamHubBridgeModule({
      teamhub,
      coordinator,
      skydive,
      sseReconnectBaseMs: 5,
      decisionRetryDelayMs: 0,
      promptDecision: async (prompt) => {
        prompted.push(prompt);
        const next = promptResponses.shift();
        if (typeof next === "function") return await next();
        return next ?? "deny";
      },
    });
    const ctx = makeFakeContext(bus);
    await coordinator.start(ctx);
    await bridge.start(ctx);

    try {
      teamhub.latestSeq = 800;
      teamhub.postResult = { ok: true, value: { messageId: "msg_dec_src" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_dec_1",
          handoffId: "handoff_dec_1",
          goal: "Run background deployment check",
        }),
      );
      await vi.waitFor(() => expect(teamhub.eventsCalls).toHaveLength(1));

      // 1) runtime_permission approve includes script body and submits decision.
      promptResponses.push("approve");
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 801,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_dec_card_1",
              card: {
                intent: "decision_requested",
                status: "pending",
                decision_id: "dec_perm_1",
                version: 2,
                kind: "runtime_permission",
                title: "Allow running deploy script",
                decision_owner: { id: "human_1" },
                runtime_permission: {
                  kind: "code",
                  title: "Allow running deploy script",
                  rationale: "Check workspace status",
                  tool: "bash",
                  input: "bash /tmp/check.sh",
                  script: { path: "/tmp/check.sh", body: "git status --short" },
                },
              },
            },
          },
        }),
      });
      await vi.waitFor(() => expect(teamhub.decideCalls).toHaveLength(1));
      expect(teamhub.decideCalls[0]).toEqual({
        decisionId: "dec_perm_1",
        body: { expected_version: 2, decision: "approve" },
      });
      expect(prompted[0]?.detail).toContain("Script body: git status --short");
      teamhub.messagesById.set("msg_dec_card_1", {
        id: "msg_dec_card_1",
        card: {
          intent: "decision_requested",
          status: "approved",
          decision_id: "dec_perm_1",
          version: 3,
          kind: "runtime_permission",
          title: "Allow running deploy script",
        },
      } as unknown as TeamHubMessage);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 802,
          event_type: "card.changed",
          payload: { message_id: "msg_dec_card_1" },
        }),
      });

      // 2) card.changed version bump while a search_key card stays pending
      // re-enqueues the updated version so submission uses expected_version=2.
      let releaseV1Prompt!: (choice: DecisionPromptChoice) => void;
      promptResponses.push(
        () =>
          new Promise<DecisionPromptChoice>((resolve) => {
            releaseV1Prompt = resolve;
          }),
        "deny",
      );
      teamhub.decideHook = async (decisionId, body) => {
        if (decisionId === "dec_key_bump" && body.expected_version === 1) {
          return { ok: false, status: 409, code: "CARD_CONFLICT" };
        }
        return { ok: true, value: undefined };
      };
      teamhub.messagesById.set("msg_key_bump", {
        id: "msg_key_bump",
        card: {
          intent: "decision_requested",
          status: "pending",
          decision_id: "dec_key_bump",
          version: 2,
          kind: "search_key",
          title: "Search key required",
          decision_owner: { id: "human_1" },
          search_key: {
            backend: "tavily",
            origin: "requested",
            reason: "missing",
          },
        },
      } as unknown as TeamHubMessage);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 803,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_key_bump",
              card: {
                intent: "decision_requested",
                status: "pending",
                decision_id: "dec_key_bump",
                version: 1,
                kind: "search_key",
                title: "Search key required",
                decision_owner: { id: "human_1" },
                search_key: {
                  backend: "tavily",
                  origin: "requested",
                  reason: "missing",
                },
              },
            },
          },
        }),
      });
      await vi.waitFor(() => expect(releaseV1Prompt).toBeDefined());
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 804,
          event_type: "card.changed",
          payload: { message_id: "msg_key_bump" },
        }),
      });
      await vi.waitFor(() =>
        expect(
          teamhub.getMessageCalls.some((c) => c.messageId === "msg_key_bump"),
        ).toBe(true),
      );
      releaseV1Prompt("deny");
      await vi.waitFor(() =>
        expect(
          teamhub.decideCalls.some(
            (c) =>
              c.decisionId === "dec_key_bump" && c.body.expected_version === 2,
          ),
        ).toBe(true),
      );
      teamhub.decideHook = undefined;
      teamhub.messagesById.set("msg_key_bump", {
        id: "msg_key_bump",
        card: {
          intent: "decision_requested",
          status: "denied",
          decision_id: "dec_key_bump",
          version: 3,
          kind: "search_key",
          title: "Search key required",
        },
      } as unknown as TeamHubMessage);
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 805,
          event_type: "card.changed",
          payload: { message_id: "msg_key_bump" },
        }),
      });

      // 3b) Foreign decision_owner cards are ignored before mutating state or
      // speaking approval_needed (asserted deterministically after the
      // immediately following room_seq: 807 card settles).
      skydive.rpcCalls.length = 0;
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 806,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_card_foreign",
              card: {
                intent: "decision_requested",
                status: "pending",
                decision_id: "dec_foreign",
                version: 1,
                kind: "connector_write",
                title: "Other user's card",
                decision_owner: { id: "human_other" },
              },
            },
          },
        }),
      });

      // 3) 403 CARD_FORBIDDEN preserves the SSE session AND unblocks the
      // stranded handoff (never stays stuck in awaiting_approval).
      teamhub.decideResult = { ok: false, status: 403, code: "CARD_FORBIDDEN" };
      promptResponses.push("approve");
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 807,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_card_403",
              card: {
                intent: "decision_requested",
                status: "pending",
                decision_id: "dec_403",
                version: 1,
                kind: "connector_write",
                title: "Post Slack update",
                decision_owner: { id: "human_1" },
              },
            },
          },
        }),
      });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_dec_1" &&
              c.params.kind === "failed",
          ),
        ).toBe(true);
      });
      // Because SSE processes room_seq 806 before 807, msg_card_foreign was
      // already handled without emitting approval_needed or opening a prompt.
      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.kind === "approval_needed" &&
            String(c.params.summary ?? "").includes("Other user's card"),
        ),
      ).toBe(false);
      expect(prompted.some((p) => p.decisionId === "dec_foreign")).toBe(false);
      expect(teamhub.eventsCalls).toHaveLength(1);
      expect(teamhub.sseRunning).toBe(true);
      teamhub.decideResult = { ok: true, value: undefined };

      // 4) Unsupported future blocking DecisionKind settles cleanly instead of
      // stranding awaiting_approval, and Global Brake suppresses open prompts.
      teamhub.postResult = { ok: true, value: { messageId: "msg_dec_src_u" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_dec_u",
          handoffId: "handoff_dec_u",
          goal: "Task encountering unsupported card",
        }),
      );
      await vi.waitFor(() =>
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_dec_u" &&
              c.params.accepted === true,
          ),
        ).toBe(true),
      );
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 808,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_card_future_kind",
              card: {
                intent: "decision_requested",
                status: "pending",
                decision_id: "dec_future",
                version: 1,
                kind: "future_unrecognized_kind",
                title: "Future approval kind",
                decision_owner: { id: "human_1" },
              },
            },
          },
        }),
      });
      await vi.waitFor(() => {
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "session.inject_background_note" &&
              c.params.handoffId === "handoff_dec_u" &&
              c.params.kind === "failed",
          ),
        ).toBe(true);
      });

      // 5) Global Brake firing while a prompt is open suppresses decide().
      teamhub.postResult = { ok: true, value: { messageId: "msg_dec_src_2" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_dec_2",
          handoffId: "handoff_dec_2",
          goal: "Second task for brake test",
        }),
      );
      await vi.waitFor(() =>
        expect(
          skydive.rpcCalls.some(
            (c) =>
              c.method === "host.resolve_delegation" &&
              c.params.requestId === "req_dec_2" &&
              c.params.accepted === true,
          ),
        ).toBe(true),
      );
      let resolveBrakedPrompt!: (choice: DecisionPromptChoice) => void;
      promptResponses.push(
        () =>
          new Promise<DecisionPromptChoice>((resolve) => {
            resolveBrakedPrompt = resolve;
          }),
      );
      teamhub.pushSse({
        event: "room.event",
        data: JSON.stringify({
          room_id: "room_skydive_1",
          room_seq: 809,
          event_type: "message.created",
          payload: {
            message: {
              id: "msg_dec_braked",
              card: {
                intent: "decision_requested",
                status: "pending",
                decision_id: "dec_braked",
                version: 1,
                kind: "connector_write",
                title: "Send Slack message",
                decision_owner: { id: "human_1" },
              },
            },
          },
        }),
      });
      await vi.waitFor(() => expect(resolveBrakedPrompt).toBeDefined());
      await coordinator.triggerDesktopGlobalBrake();
      resolveBrakedPrompt("approve");
      await Promise.resolve();
      await Promise.resolve();
      expect(
        teamhub.decideCalls.some((c) => c.decisionId === "dec_braked"),
      ).toBe(false);
    } finally {
      await bridge.stop("quit");
      await coordinator.stop("quit");
    }
  });
});
