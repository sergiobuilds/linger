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
import { HybridTeamHubBridgeModule } from "./hybrid-teamhub-bridge.js";
import {
  IMessageTeamHubClient,
  type HybridTeamHub,
  type SseEvent,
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
  postResult: TeamHubResult<{ readonly messageId?: string }> = {
    ok: true,
    value: { messageId: "msg_user_1" },
  };
  postHook?: () => Promise<TeamHubResult<{ readonly messageId?: string }>>;
  runStatusesResult: TeamHubResult<TeamHubRoomRunStatuses> = {
    ok: true,
    value: { items: [] } as TeamHubRoomRunStatuses,
  };
  listMessagesResult: TeamHubResult<readonly TeamHubMessage[]> = {
    ok: true,
    value: [],
  };
  messagesById = new Map<string, TeamHubMessage>();

  readonly openChannelCalls: Array<{
    channel: TeamHubRoomChannel;
    tenantId?: string;
  }> = [];
  readonly postCalls: Array<{
    roomId: string;
    idempotencyKey: string;
    text: string;
  }> = [];
  readonly cancelCalls: Array<{
    roomId: string;
    runId: string;
    requestId: string;
  }> = [];
  readonly eventsCalls: Array<{ roomId: string; roomSeq: number }> = [];

  readonly #sseQueue: SseEvent[] = [];
  #sseWake: (() => void) | undefined;
  #sseEndRequested = false;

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
    return { ok: true, value: this.latestSeq };
  }

  async postMessage(
    roomId: string,
    idempotencyKey: string,
    text: string,
  ): Promise<TeamHubResult<{ readonly messageId?: string }>> {
    this.postCalls.push({ roomId, idempotencyKey, text });
    if (this.postHook) return await this.postHook();
    return this.postResult;
  }

  async listMessages(): Promise<TeamHubResult<readonly TeamHubMessage[]>> {
    return this.listMessagesResult;
  }

  async getMessage(
    _roomId: string,
    messageId: string,
  ): Promise<TeamHubResult<TeamHubMessage>> {
    const found = this.messagesById.get(messageId);
    return found ? { ok: true, value: found } : { ok: false, status: 404 };
  }

  async listRoomRunStatuses(): Promise<TeamHubResult<TeamHubRoomRunStatuses>> {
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

  async *events(
    roomId: string,
    roomSeq: number,
    signal: AbortSignal,
  ): AsyncGenerator<SseEvent> {
    this.eventsCalls.push({ roomId, roomSeq });
    this.#sseEndRequested = false;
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
      completedReceipts: [],
      createdAtMs: Date.now(),
    },
  };
}

async function flushAsync(ms = 20): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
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
      await flushAsync();

      expect(teamhub.openChannelCalls).toEqual([
        { channel: "skydive", tenantId: "tenant_1" },
      ]);
      expect(teamhub.postCalls).toHaveLength(1);
      expect(teamhub.postCalls[0]!.idempotencyKey).toBe("handoff_0001");
      expect(teamhub.postCalls[0]!.text).toContain("handoffId=handoff_0001");

      expect(
        skydive.rpcCalls.find((c) => c.method === "host.resolve_delegation")
          ?.params,
      ).toMatchObject({
        requestId: "del_req_1",
        ok: true,
        accepted: true,
        handoffId: "handoff_0001",
      });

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
      await flushAsync();

      const approvalNote = skydive.rpcCalls.find(
        (c) =>
          c.method === "session.inject_background_note" &&
          c.params.kind === "approval_needed",
      );
      expect(approvalNote?.params).toMatchObject({
        handoffId: "handoff_0001",
        speak: true,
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
      await flushAsync();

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
      await flushAsync();

      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.kind === "completed",
        ),
      ).toBe(false);
      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.kind === "progress" &&
            c.params.speak === false,
        ),
      ).toBe(true);

      // Final agent conversation reply marks handoff completed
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
      await flushAsync();

      const completedNotes = skydive.rpcCalls.filter(
        (c) =>
          c.method === "session.inject_background_note" &&
          c.params.kind === "completed",
      );
      // Exactly one completed note (not double-notified when run.completed arrives)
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
      // Hold me() so two concurrent requests for the same handoffId race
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
      await flushAsync(5);

      // Fail auth with 401 -> BOTH req_a and req_b must receive rejected 401 outcome
      releaseMe({ ok: false, status: 401 });
      await flushAsync();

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

      // Now succeed normally, then cancel via global brake -> retrying the
      // same failed handoffId must NOT falsely return accepted: true.
      teamhub.meHook = undefined;
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_ok",
          handoffId: "handoff_brake_1",
        }),
      );
      await flushAsync();

      // Active retry while running IS idempotently accepted
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_ok_dup",
          handoffId: "handoff_brake_1",
        }),
      );
      await flushAsync();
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
      await flushAsync();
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
    } finally {
      await bridge.stop("quit");
      await coordinator.stop("quit");
    }
  });

  it("reconciles gap completions on room.resync, fails all batched handoffs on abort, and emits completed note on card-only completion", async () => {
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
      // Case 1: room.resync catches missed completion reply and clears activeCount
      teamhub.postResult = { ok: true, value: { messageId: "msg_u1" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_resync",
          handoffId: "handoff_resync_1",
          goal: "Fetch report",
        }),
      );
      await flushAsync();

      teamhub.latestSeq = 42;
      teamhub.listMessagesResult = {
        ok: true,
        value: [
          {
            id: "msg_u1",
            created_at: "2026-12-28T10:00:00Z",
            author: { kind: "human" },
            raw_message: "delegated prompt",
          } as TeamHubMessage,
          {
            id: "msg_a1",
            created_at: "2026-12-28T10:00:05Z",
            message_kind: "conversation",
            author: { kind: "agent" },
            raw_message: "Report ready (handoffId=handoff_resync_1).",
          } as TeamHubMessage,
        ],
      };
      teamhub.runStatusesResult = {
        ok: true,
        value: { items: [] } as TeamHubRoomRunStatuses,
      };
      skydive.rpcCalls.length = 0;
      teamhub.pushSse({ event: "room.resync", data: "{}" });
      await flushAsync();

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

      // Case 2: Two concurrent batched handoffs share one run; abort drains activeRunIds -> 0 and fails BOTH
      teamhub.postResult = { ok: true, value: { messageId: "msg_u2" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_batch_1",
          handoffId: "handoff_batch_1",
        }),
      );
      await flushAsync();
      teamhub.postResult = { ok: true, value: { messageId: "msg_u3" } };
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_batch_2",
          handoffId: "handoff_batch_2",
        }),
      );
      await flushAsync();

      skydive.rpcCalls.length = 0;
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
      await flushAsync();

      const failedIds = skydive.rpcCalls
        .filter(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.kind === "failed",
        )
        .map((c) => c.params.handoffId);
      expect(failedIds).toEqual(["handoff_batch_1", "handoff_batch_2"]);

      // Case 3: Card-only completion emits completed note when run finishes with no plain-text reply
      skydive.rpcCalls.length = 0;
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_card_only",
          handoffId: "handoff_card_only_1",
          goal: "Generate summary card",
        }),
      );
      await flushAsync();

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
      await flushAsync();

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
      // First delegation under (tenant_1, human_1) -> room_skydive_1
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_t1",
          handoffId: "handoff_t1_0001",
        }),
      );
      await flushAsync();
      expect(teamhub.postCalls.at(-1)?.roomId).toBe("room_skydive_1");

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
      await flushAsync();
      expect(teamhub.postCalls.at(-1)?.roomId).toBe("room_skydive_2");

      // Switch account within tenant_2 -> must rebind again (never reuse prior actor's room)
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
      await flushAsync();
      expect(teamhub.postCalls.at(-1)?.roomId).toBe("room_skydive_2_human2");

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
      await flushAsync();
      expect(daemon.stopAllCalls).toBe(1);
      expect(teamhub.cancelCalls).toEqual([
        expect.objectContaining({
          roomId: "room_skydive_2_human2",
          runId: "run_live_9",
        }),
      ]);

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
      await flushAsync();
      expect(
        skydive.rpcCalls.find((c) => c.params.requestId === "req_depth2")
          ?.params,
      ).toMatchObject({
        ok: false,
        accepted: false,
        rejectionCode: "HANDOFF_DEPTH_EXCEEDED",
      });
      expect(
        skydive.rpcCalls.find((c) => c.params.requestId === "req_bad")?.params,
      ).toMatchObject({
        ok: false,
        accepted: false,
        rejectionCode: "INVALID_HANDOFF_PACKET",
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
        if (url.endsWith("/run-statuses")) {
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
    expect(calls[2]).toEqual({
      url: "https://teamhub.local/v0/rooms/room_1/runs/r1/cancel",
      method: "POST",
      body: JSON.stringify({ request_id: "req_cancel" }),
    });
  });

  it("fences in-flight posts across tenant/account rebind, ignores historical 24h aborted runs on room.resync, and refreshes idle cursor for concurrent delegations", async () => {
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
      // wipe tenant_2 even when the old post finishes with 403 or 201.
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
      await flushAsync(10);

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
      await flushAsync(10);

      // Old post now fails with 403 -> must resolve HOST_SESSION_RESET and NOT wipe tenant_2
      finishOldPost({ ok: false, status: 403 });
      await flushAsync(10);

      expect(
        skydive.rpcCalls.find((c) => c.params.requestId === "req_old_tenant")
          ?.params,
      ).toMatchObject({
        ok: false,
        accepted: false,
        rejectionCode: "HOST_SESSION_RESET",
      });
      // tenant_2's handoff is still active (retry returns accepted: true)
      skydive.emitHybridEvent(
        "event.delegate_background_task",
        delegationPayload({
          requestId: "req_new_tenant_dup",
          handoffId: "handoff_new_tenant",
        }),
      );
      await flushAsync(10);
      expect(
        skydive.rpcCalls.find(
          (c) => c.params.requestId === "req_new_tenant_dup",
        )?.params,
      ).toMatchObject({
        ok: true,
        accepted: true,
        handoffId: "handoff_new_tenant",
      });

      // 2) room.resync with a historical 24h aborted run (updated_at before now)
      // must NOT fail handoff_new_tenant, and room.event at room_seq+1 must still deliver!
      teamhub.runStatusesResult = {
        ok: true,
        value: {
          items: [
            {
              run_id: "run_yesterday",
              room_id: "room_skydive_2",
              status: "aborted",
              replied: false,
              event_ordinal: 1,
              created_at: "2026-12-28T08:00:00Z",
              updated_at: "2026-12-28T08:01:00Z",
              agent: { id: "a1", kind: "agent", display_name: "Another Me" },
            },
          ],
        } as TeamHubRoomRunStatuses,
      };
      teamhub.listMessagesResult = { ok: true, value: [] };
      // Even if latestRoomSeq would have raced to 501, room.resync frame room_seq=500 wins
      teamhub.latestSeq = 501;
      skydive.rpcCalls.length = 0;
      teamhub.pushSse({
        event: "room.resync",
        data: JSON.stringify({
          room_id: "room_skydive_2",
          room_seq: 500,
          reason: "replay_limit",
        }),
      });
      await flushAsync(15);

      expect(
        skydive.rpcCalls.some(
          (c) =>
            c.method === "session.inject_background_note" &&
            c.params.kind === "failed",
        ),
      ).toBe(false);

      // Post-resync room.event at seq=501 must NOT be dropped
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
      await flushAsync(15);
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

      // 3) Concurrent delegations on an ALREADY-CACHED idle room advance #roomSeq
      // before posting so stale idle messages never replay.
      teamhub.postHook = undefined;
      teamhub.runStatusesResult = {
        ok: true,
        value: { items: [] } as TeamHubRoomRunStatuses,
      };
      // Close SSE cleanly now that handoff_new_tenant is completed (room_skydive_2 stays cached)
      teamhub.endSseStream();
      await flushAsync(15);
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
      await flushAsync(20);
      expect(teamhub.eventsCalls.at(-1)).toEqual({
        roomId: "room_skydive_2",
        roomSeq: 750,
      });
    } finally {
      await bridge.stop("quit");
      await coordinator.stop("quit");
    }
  });
});
