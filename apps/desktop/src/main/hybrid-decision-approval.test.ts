import { describe, expect, it, vi } from "vitest";

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { dialogMessages } from "./dialogs.messages.js";
import {
  HybridDecisionPromptQueue,
  buildDecisionRequest,
  buildNativeDecisionDialogOptions,
  extractPendingDecisionPrompt,
  isNonBlockingDecisionCard,
  type DecisionPromptChoice,
  type DialogTranslator,
  type PendingDecisionPrompt,
} from "./hybrid-decision-approval.js";
import type {
  HybridTeamHub,
  TeamHubDecisionCard,
  TeamHubDecisionRequest,
  TeamHubMessage,
  TeamHubResult,
} from "./imessage-teamhub.js";

const enT: DialogTranslator = (msg) =>
  typeof msg.source === "string" ? msg.source : msg.id;

const zhT: DialogTranslator = (msg) => {
  const key = msg.id.replace(/^dialogs\./, "") as keyof typeof zhCN.dialogs;
  const val = zhCN.dialogs[key];
  return typeof val === "string" ? val : enT(msg);
};

function makeCardMessage(
  id: string,
  card: Partial<TeamHubDecisionCard>,
): TeamHubMessage {
  return {
    id,
    card: {
      card_type: "personal_notice",
      intent: "decision_requested",
      status: "pending",
      decision_id: `dec_${id}`,
      version: 1,
      title: "Approval required",
      decision_owner: { id: "human_1", kind: "human", display_name: "Alice" },
      requester: { id: "agent_1", kind: "agent", display_name: "Another Me" },
      ...card,
    },
  } as TeamHubMessage;
}

describe("hybrid-decision-approval (WHI-2019)", () => {
  it("renders rich structured action payload summaries for high-risk decision kinds", () => {
    const emailPrompt = extractPendingDecisionPrompt(
      makeCardMessage("m_email", {
        kind: "connector_write",
        title: "Send email",
        connector_write: {
          kind: "message",
          app: "gmail",
          account: "alice@example.com",
          title: "Send email",
          tool: "gmail_send",
          input: "{}",
          message: {
            to: ["ceo@external.com"],
            cc: ["legal@example.com"],
            subject: "Q4 wire instructions",
            body: "Please wire funds to account 12345.",
            format: "text",
            attachments: ["invoice.pdf"],
          },
        },
      }),
      "human_1",
    );
    expect(emailPrompt?.detail).toContain(
      "gmail (alice@example.com) · gmail_send",
    );
    expect(emailPrompt?.detail).toContain("To: ceo@external.com");
    expect(emailPrompt?.detail).toContain("Cc: legal@example.com");
    expect(emailPrompt?.detail).toContain("Subject: Q4 wire instructions");
    expect(emailPrompt?.detail).toContain("Body: Please wire funds");
    expect(emailPrompt?.detail).toContain("Attachments: invoice.pdf");

    const fieldsPrompt = extractPendingDecisionPrompt(
      makeCardMessage("m_fields", {
        kind: "connector_write",
        title: "Update Jira ticket",
        connector_write: {
          kind: "change",
          app: "jira",
          account: "work",
          title: "Update Jira ticket",
          tool: "jira_update_issue",
          input: '{"issue":"ENG-42"}',
          fields: [
            { label: "Issue", value: "ENG-42" },
            { label: "Status", value: "Done" },
          ],
        },
      }),
      "human_1",
    );
    expect(fieldsPrompt?.detail).toContain("Issue: ENG-42");
    expect(fieldsPrompt?.detail).toContain("Status: Done");

    const permPrompt = extractPendingDecisionPrompt(
      makeCardMessage("m_perm", {
        kind: "runtime_permission",
        title: "Run deploy script",
        runtime_permission: {
          kind: "code",
          title: "Run deploy script",
          rationale: "Apply production migration",
          tool: "bash",
          input: "rm -rf /tmp/build && ./deploy.sh --prod",
          script: { path: "/repo/deploy.sh", body: "echo deploy" },
          page: {
            url: "https://admin.example.com/billing",
            target_role: "button",
            target_name: "Confirm Payment",
          },
          computer_app: {
            app_name: "Terminal",
            bundle_id: "com.apple.Terminal",
            computer_id: "comp_1",
            can_remember: false,
          },
        },
      }),
      "human_1",
    );
    expect(permPrompt?.detail).toContain("bash: Apply production migration");
    expect(permPrompt?.detail).toContain("App: Terminal (com.apple.Terminal)");
    expect(permPrompt?.detail).toContain(
      "URL: https://admin.example.com/billing",
    );
    expect(permPrompt?.detail).toContain("Target: button Confirm Payment");
    expect(permPrompt?.detail).toContain("Script: /repo/deploy.sh");
    expect(permPrompt?.detail).toContain("Script body: echo deploy");
    expect(permPrompt?.detail).toContain(
      "Command / Input: rm -rf /tmp/build && ./deploy.sh --prod",
    );

    const agentPrompt = extractPendingDecisionPrompt(
      makeCardMessage("m_agent", {
        kind: "agent_change",
        title: "Update Research Agent",
        agent_change: {
          action: "update",
          agent_name: "Researcher",
          changes: [
            {
              field: "prompt",
              before: "Be concise.",
              after: "Always cite primary sources.",
            },
          ],
        },
      }),
      "human_1",
    );
    expect(agentPrompt?.detail).toContain("update: Researcher");
    expect(agentPrompt?.detail).toContain(
      "prompt: Be concise. → Always cite primary sources.",
    );

    const webAuthPrompt = extractPendingDecisionPrompt(
      makeCardMessage("m_web", {
        kind: "web_site_auth",
        title: "Read signed-in site",
        web_site_auth: {
          site_domain: "github.com",
          url: "https://github.com/simplexai-labs/linger/pulls",
        },
      }),
      "human_1",
    );
    expect(webAuthPrompt?.detail).toContain("Domain: github.com");
    expect(webAuthPrompt?.detail).toContain(
      "URL: https://github.com/simplexai-labs/linger/pulls",
    );

    const roomPrompt = extractPendingDecisionPrompt(
      makeCardMessage("m_room", {
        kind: "room_creation",
        title: "Create Launch Room",
        room_creation: {
          name: "Launch War Room",
          description: "Track blocker triage across engineering and design",
          member_ids: ["h1", "a1", "a2"],
          origin_room_id: "room_1",
          initial_message_segments: [],
        },
      }),
      "human_1",
    );
    expect(roomPrompt?.detail).toContain("Room: Launch War Room");
    expect(roomPrompt?.detail).toContain(
      "Description: Track blocker triage across engineering and design",
    );
    expect(roomPrompt?.detail).toContain("Members: 3");
  });

  it("classifies non-blocking tip/setup cards and removes dead-end dismiss on deny_only and question dialogs", () => {
    const setupTip = makeCardMessage("m_tip", {
      kind: "search_key",
      search_key: {
        backend: "tavily",
        origin: "suggested",
        reason: "setup_tip",
      },
    });
    const quotaTip = makeCardMessage("m_quota", {
      kind: "search_key",
      search_key: { backend: "exa", origin: "suggested", reason: "quota_tip" },
    });
    const blockingSearchKey = makeCardMessage("m_key", {
      kind: "search_key",
      title: "Web search API key required",
      search_key: { backend: "tavily", origin: "requested", reason: "missing" },
    });

    expect(isNonBlockingDecisionCard(setupTip.card!)).toBe(true);
    expect(isNonBlockingDecisionCard(quotaTip.card!)).toBe(true);
    expect(extractPendingDecisionPrompt(setupTip, "human_1")).toBeUndefined();
    expect(extractPendingDecisionPrompt(quotaTip, "human_1")).toBeUndefined();

    const keyPrompt = extractPendingDecisionPrompt(
      blockingSearchKey,
      "human_1",
    )!;
    expect(keyPrompt.mode).toBe("deny_only");
    const enDialog = buildNativeDecisionDialogOptions(keyPrompt, enT);
    const zhDialog = buildNativeDecisionDialogOptions(keyPrompt, zhT);
    expect(enDialog.options.buttons).toEqual(["Deny"]);
    expect(zhDialog.options.buttons).toEqual([zhCN.dialogs.backgroundDeny]);
    // Closing or clicking button 0 both resolve to "deny" (no dead-end dismiss).
    expect(enDialog.mapResponse(0)).toBe("deny");
    expect(buildDecisionRequest(keyPrompt, "deny")).toEqual({
      expected_version: 1,
      decision: "deny",
    });

    // Multi-question checkbox/radio card maps cleanly to skip-submit answers.
    const multiQ = extractPendingDecisionPrompt(
      makeCardMessage("m_mq", {
        kind: "question",
        title: "Deployment preferences",
        question: {
          questions: [
            {
              id: "q1",
              prompt: "Target env?",
              input: "radio",
              options: [{ id: "staging", label: "Staging" }],
            },
            {
              id: "q2",
              prompt: "Notify channels?",
              input: "checkbox",
              options: [{ id: "slack", label: "Slack" }],
            },
          ],
        },
      }),
      "human_1",
    )!;
    const mqDialog = buildNativeDecisionDialogOptions(multiQ, enT);
    expect(mqDialog.options.buttons).toEqual(["Skip Question"]);
    expect(buildDecisionRequest(multiQ, mqDialog.mapResponse(0))).toEqual({
      expected_version: 1,
      decision: "submit",
      answers: {
        q1: "Declined to answer in background mode.",
        q2: ["Declined to answer in background mode."],
      },
    });
  });

  it("keeps zh-CN translations defined for all background approval dialog keys", () => {
    for (const msg of [
      dialogMessages.backgroundApprovalTitle,
      dialogMessages.backgroundApprove,
      dialogMessages.backgroundDeny,
      dialogMessages.backgroundUseBuiltinBrowser,
      dialogMessages.backgroundSkipQuestion,
      dialogMessages.backgroundQuestionTitle,
      dialogMessages.backgroundSetupRequiredDetail,
    ]) {
      expect(zhT(msg)).not.toBe(enT(msg));
    }
  });

  it("handles version bumps, 409 conflict refreshes, transient retries, and unrecoverable errors without stranding awaiting_approval", async () => {
    const decideResults: Array<TeamHubResult<void>> = [];
    const decideCalls: Array<{
      decisionId: string;
      body: TeamHubDecisionRequest;
    }> = [];
    const messagesById = new Map<string, TeamHubResult<TeamHubMessage>>();
    const pendingDecisionMessageIds = new Set<string>();
    const onUnauthorized = vi.fn();
    const onAlreadyResolved = vi.fn(
      async (messageId: string, _card: TeamHubDecisionCard | undefined) => {
        pendingDecisionMessageIds.delete(messageId);
      },
    );
    const onUnrecoverable = vi.fn(
      async (messageId: string, _summary: string) => {
        pendingDecisionMessageIds.delete(messageId);
      },
    );
    const prompted: PendingDecisionPrompt[] = [];
    const promptResponses: Array<
      DecisionPromptChoice | (() => Promise<DecisionPromptChoice>)
    > = [];

    const teamhub = {
      getMessage: async (_roomId: string, messageId: string) =>
        messagesById.get(messageId) ?? { ok: false, status: 404 },
      decide: async (decisionId: string, body: TeamHubDecisionRequest) => {
        decideCalls.push({ decisionId, body });
        return decideResults.shift() ?? { ok: true, value: undefined };
      },
    } as unknown as HybridTeamHub;

    const queue = new HybridDecisionPromptQueue({
      teamhub,
      log: () => undefined,
      isStopped: () => false,
      sessionEpoch: () => 1,
      roomBindingEpoch: () => 1,
      brakeEpoch: () => 0,
      roomId: () => "room_1",
      boundActorId: () => "human_1",
      pendingDecisionMessageIds,
      promptDecision: async (prompt) => {
        prompted.push(prompt);
        const next = promptResponses.shift();
        if (typeof next === "function") return await next();
        return next ?? "deny";
      },
      onUnauthorized,
      onDecisionAlreadyResolved: onAlreadyResolved,
      onDecisionUnrecoverable: onUnrecoverable,
      transientRetryDelayMs: 0,
    });

    // 1) 409 CARD_CONFLICT with a bumped version re-prompts and submits v2.
    pendingDecisionMessageIds.add("m_bump");
    promptResponses.push("deny", "deny");
    decideResults.push(
      { ok: false, status: 409, code: "CARD_CONFLICT" },
      { ok: true, value: undefined },
    );
    messagesById.set("m_bump", {
      ok: true,
      value: makeCardMessage("m_bump", {
        kind: "search_key",
        version: 2,
        title: "Search key required (updated)",
        search_key: {
          backend: "tavily",
          origin: "requested",
          reason: "missing",
        },
      }),
    });
    queue.enqueue(
      makeCardMessage("m_bump", {
        kind: "search_key",
        version: 1,
        title: "Search key required",
        search_key: {
          backend: "tavily",
          origin: "requested",
          reason: "missing",
        },
      }),
    );
    await vi.waitFor(() => expect(decideCalls).toHaveLength(2));
    expect(decideCalls[0]?.body.expected_version).toBe(1);
    expect(decideCalls[1]?.body.expected_version).toBe(2);
    expect(onUnrecoverable).not.toHaveBeenCalled();

    // 2) 409 where re-fetch shows card is already resolved clears via onAlreadyResolved.
    pendingDecisionMessageIds.add("m_done");
    promptResponses.push("approve");
    decideResults.push({ ok: false, status: 409, code: "CARD_CONFLICT" });
    messagesById.set("m_done", {
      ok: true,
      value: makeCardMessage("m_done", {
        kind: "runtime_permission",
        status: "approved",
        version: 2,
      }),
    });
    queue.enqueue(
      makeCardMessage("m_done", {
        kind: "runtime_permission",
        version: 1,
      }),
    );
    await vi.waitFor(() => expect(onAlreadyResolved).toHaveBeenCalledTimes(1));
    expect(pendingDecisionMessageIds.has("m_done")).toBe(false);

    // 3) 409 on native question whose Run ended (still pending, same version)
    // settles via onUnrecoverable instead of looping forever.
    pendingDecisionMessageIds.add("m_dead_q");
    promptResponses.push({ type: "question_option", optionId: "opt_a" });
    decideResults.push({ ok: false, status: 409, code: "CARD_CONFLICT" });
    const deadQ = makeCardMessage("m_dead_q", {
      kind: "question",
      version: 1,
      question: {
        questions: [
          {
            id: "q1",
            prompt: "Pick one",
            input: "radio",
            options: [{ id: "opt_a", label: "Option A" }],
          },
        ],
      },
    });
    messagesById.set("m_dead_q", { ok: true, value: deadQ });
    queue.enqueue(deadQ);
    await vi.waitFor(() => expect(onUnrecoverable).toHaveBeenCalledTimes(1));
    expect(pendingDecisionMessageIds.has("m_dead_q")).toBe(false);

    // 4) Transient 503 retries once and succeeds; 403 and prompt throws call
    // onUnrecoverable without triggering onUnauthorized.
    pendingDecisionMessageIds.add("m_503");
    promptResponses.push("approve");
    decideResults.push(
      { ok: false, status: 503 },
      { ok: true, value: undefined },
    );
    queue.enqueue(
      makeCardMessage("m_503", { kind: "runtime_permission", version: 1 }),
    );
    await vi.waitFor(() =>
      expect(
        decideCalls.filter((c) => c.decisionId === "dec_m_503"),
      ).toHaveLength(2),
    );

    pendingDecisionMessageIds.add("m_403");
    promptResponses.push("approve");
    decideResults.push({ ok: false, status: 403, code: "CARD_FORBIDDEN" });
    queue.enqueue(
      makeCardMessage("m_403", { kind: "runtime_permission", version: 1 }),
    );
    await vi.waitFor(() => expect(onUnrecoverable).toHaveBeenCalledTimes(2));
    expect(pendingDecisionMessageIds.has("m_403")).toBe(false);

    pendingDecisionMessageIds.add("m_throw");
    promptResponses.push(async () => {
      throw new Error("dialog crashed");
    });
    queue.enqueue(
      makeCardMessage("m_throw", { kind: "runtime_permission", version: 1 }),
    );
    await vi.waitFor(() => expect(onUnrecoverable).toHaveBeenCalledTimes(3));
    expect(pendingDecisionMessageIds.has("m_throw")).toBe(false);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});
