import type { MessageBoxOptions, MessageBoxReturnValue } from "electron";

import { dialogMessages } from "./dialogs.messages.js";
import {
  isDecisionCardStillOpen,
  isNonBlockingDecisionCard,
} from "./hybrid-teamhub-sse.js";
import type {
  HybridTeamHub,
  TeamHubDecisionCard,
  TeamHubDecisionRequest,
  TeamHubMessage,
} from "./imessage-teamhub.js";
import type { Logger } from "./log.js";

export { isNonBlockingDecisionCard };

export type DecisionPromptMode =
  | "approve_deny"
  | "skip_deny"
  | "deny_only"
  | "question";

export type DecisionPromptChoice =
  | "approve"
  | "deny"
  | "use_builtin"
  | "skip_question"
  | { readonly type: "question_option"; readonly optionId: string };

export interface PendingDecisionQuestion {
  readonly id: string;
  readonly prompt: string;
  readonly input: "radio" | "checkbox";
  readonly options: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
  }>;
}

export interface PendingDecisionPrompt {
  readonly messageId: string;
  readonly decisionId: string;
  readonly expectedVersion: number;
  readonly kind: TeamHubDecisionCard["kind"];
  readonly mode: DecisionPromptMode;
  readonly title: string;
  readonly detail?: string;
  readonly questions?: readonly PendingDecisionQuestion[];
}

const BINARY_APPROVE_DENY_KINDS = new Set<TeamHubDecisionCard["kind"]>([
  "runtime_permission",
  "connector_write",
  "agent_change",
  "web_site_auth",
  "room_creation",
]);

const DENY_ONLY_SETUP_KINDS = new Set<TeamHubDecisionCard["kind"]>([
  "connection_auth",
  "provider_key",
  "computer_permission",
  "search_key",
]);

const MAX_PROMPTED_DECISIONS = 128;
const MAX_SINGLE_RADIO_OPTIONS = 4;
const MAX_CONFLICT_RETRIES = 2;
const MAX_TRANSIENT_RETRIES = 1;
const DEFAULT_TRANSIENT_RETRY_DELAY_MS = 300;
const QUESTION_SKIP_ANSWER = "Declined to answer in background mode.";

function sanitizeLine(raw: string | undefined, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function sanitizeMultilineSnippet(
  raw: string | undefined,
  maxLen: number,
): string {
  if (typeof raw !== "string") return "";
  const compact = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" / ");
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function classifyDecisionPromptMode(
  kind: TeamHubDecisionCard["kind"],
): DecisionPromptMode | undefined {
  if (BINARY_APPROVE_DENY_KINDS.has(kind)) return "approve_deny";
  if (kind === "browser_connection") return "skip_deny";
  if (DENY_ONLY_SETUP_KINDS.has(kind)) return "deny_only";
  if (kind === "question") return "question";
  return undefined;
}

function formatConnectorWriteDetail(
  view: NonNullable<TeamHubDecisionCard["connector_write"]>,
): string | undefined {
  const lines: string[] = [];
  const app = sanitizeLine(view.app, 60);
  const account = sanitizeLine(view.account, 100);
  const tool = sanitizeLine(view.tool, 80);
  const header = [app && account ? `${app} (${account})` : app || account, tool]
    .filter(Boolean)
    .join(" · ");
  if (header) lines.push(header);

  if (view.message) {
    const dest = sanitizeLine(view.message.destination, 160);
    const to = (view.message.to ?? [])
      .map((v) => sanitizeLine(v, 100))
      .filter(Boolean);
    const cc = (view.message.cc ?? [])
      .map((v) => sanitizeLine(v, 100))
      .filter(Boolean);
    const bcc = (view.message.bcc ?? [])
      .map((v) => sanitizeLine(v, 100))
      .filter(Boolean);
    if (dest) lines.push(`Destination: ${dest}`);
    if (to.length > 0) lines.push(`To: ${to.join(", ").slice(0, 220)}`);
    if (cc.length > 0) lines.push(`Cc: ${cc.join(", ").slice(0, 180)}`);
    if (bcc.length > 0) lines.push(`Bcc: ${bcc.join(", ").slice(0, 180)}`);
    const subject = sanitizeLine(view.message.subject, 160);
    if (subject) lines.push(`Subject: ${subject}`);
    const body = sanitizeMultilineSnippet(view.message.body, 280);
    if (body) lines.push(`Body: ${body}`);
    const attachments = (view.message.attachments ?? [])
      .map((v) => sanitizeLine(v, 80))
      .filter(Boolean);
    if (attachments.length > 0) {
      lines.push(`Attachments: ${attachments.join(", ").slice(0, 180)}`);
    }
  } else if (view.fields && view.fields.length > 0) {
    for (const field of view.fields.slice(0, 6)) {
      const label = sanitizeLine(field.label, 60);
      const value = sanitizeMultilineSnippet(field.value, 160);
      if (label && value) lines.push(`${label}: ${value}`);
    }
  } else {
    const input = sanitizeMultilineSnippet(view.input, 280);
    if (input) lines.push(`Input: ${input}`);
  }

  return lines.length > 0 ? lines.join("\n") : undefined;
}

function formatRuntimePermissionDetail(
  view: NonNullable<TeamHubDecisionCard["runtime_permission"]>,
): string | undefined {
  const lines: string[] = [];
  const tool = sanitizeLine(view.tool, 80);
  const rationale = sanitizeLine(view.rationale, 240);
  if (tool && rationale) lines.push(`${tool}: ${rationale}`);
  else if (rationale) lines.push(rationale);
  else if (tool) lines.push(`Tool: ${tool}`);

  if (view.computer_app) {
    const appName = sanitizeLine(view.computer_app.app_name, 80);
    const bundleId = sanitizeLine(view.computer_app.bundle_id, 120);
    const appText =
      appName && bundleId ? `${appName} (${bundleId})` : appName || bundleId;
    if (appText) lines.push(`App: ${appText}`);
  }
  if (view.page) {
    const url = sanitizeLine(view.page.url, 260);
    if (url) lines.push(`URL: ${url}`);
    const target = [
      sanitizeLine(view.page.target_role, 40),
      sanitizeLine(view.page.target_name, 100),
    ]
      .filter(Boolean)
      .join(" ");
    if (target) lines.push(`Target: ${target}`);
  }
  if (view.script) {
    const scriptPath = sanitizeLine(view.script.path, 200);
    if (scriptPath) lines.push(`Script: ${scriptPath}`);
    const scriptBody = sanitizeMultilineSnippet(view.script.body, 280);
    if (scriptBody) lines.push(`Script body: ${scriptBody}`);
  }
  const input = sanitizeMultilineSnippet(view.input, 280);
  if (input) lines.push(`Command / Input: ${input}`);
  const patch = sanitizeMultilineSnippet(view.patch, 200);
  if (patch) lines.push(`Patch: ${patch}`);

  return lines.length > 0 ? lines.join("\n") : undefined;
}

function formatAgentChangeDetail(
  view: NonNullable<TeamHubDecisionCard["agent_change"]>,
): string | undefined {
  const lines: string[] = [];
  const name = sanitizeLine(view.agent_name, 100);
  if (name) lines.push(`${view.action}: ${name}`);
  for (const change of (view.changes ?? []).slice(0, 4)) {
    const before = sanitizeMultilineSnippet(change.before, 80);
    const after = sanitizeMultilineSnippet(change.after, 140);
    if (before && after) lines.push(`${change.field}: ${before} → ${after}`);
    else if (after) lines.push(`${change.field}: ${after}`);
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function formatQuestionDetail(
  questions: readonly PendingDecisionQuestion[],
): string | undefined {
  if (questions.length === 0) return undefined;
  const lines: string[] = [];
  for (const q of questions.slice(0, 4)) {
    if (q.prompt) lines.push(q.prompt);
    if (q.options.length > 0) {
      const opts = q.options.map((o) => o.label).join(" / ");
      lines.push(`Options: ${opts.slice(0, 220)}`);
    }
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function formatDecisionDetail(
  card: TeamHubDecisionCard,
  questions?: readonly PendingDecisionQuestion[],
): string | undefined {
  if (card.connector_write) {
    return formatConnectorWriteDetail(card.connector_write);
  }
  if (card.runtime_permission) {
    return formatRuntimePermissionDetail(card.runtime_permission);
  }
  if (card.agent_change) {
    return formatAgentChangeDetail(card.agent_change);
  }
  if (card.web_site_auth) {
    const lines: string[] = [];
    const domain = sanitizeLine(card.web_site_auth.site_domain, 160);
    const url = sanitizeLine(card.web_site_auth.url, 300);
    if (domain) lines.push(`Domain: ${domain}`);
    if (url) lines.push(`URL: ${url}`);
    return lines.length > 0 ? lines.join("\n") : undefined;
  }
  if (card.room_creation) {
    const lines: string[] = [];
    const name = sanitizeLine(card.room_creation.name, 120);
    const desc = sanitizeMultilineSnippet(card.room_creation.description, 240);
    if (name) lines.push(`Room: ${name}`);
    if (desc) lines.push(`Description: ${desc}`);
    if (card.room_creation.member_ids.length > 0) {
      lines.push(`Members: ${String(card.room_creation.member_ids.length)}`);
    }
    return lines.length > 0 ? lines.join("\n") : undefined;
  }
  if (card.connection_auth) {
    const app = sanitizeLine(card.connection_auth.app_key, 80);
    const account = sanitizeLine(card.connection_auth.account, 120);
    return account ? `${app} (${account})` : app || undefined;
  }
  if (card.provider_key?.app_key) {
    return `App: ${sanitizeLine(card.provider_key.app_key, 80)}`;
  }
  if (card.computer_permission) {
    const perms = card.computer_permission.permissions
      .map((p) => sanitizeLine(p, 40))
      .filter(Boolean);
    const reason = sanitizeLine(card.computer_permission.reason, 200);
    const lines = [
      perms.length > 0 ? `Permissions: ${perms.join(", ")}` : "",
      reason,
    ].filter(Boolean);
    return lines.length > 0 ? lines.join("\n") : undefined;
  }
  if (card.search_key) {
    const backend = sanitizeLine(card.search_key.backend, 60);
    const reason = sanitizeLine(card.search_key.reason, 40);
    return backend ? `${backend} (${reason})` : undefined;
  }
  if (questions) {
    return formatQuestionDetail(questions);
  }
  return undefined;
}

function extractQuestions(
  card: TeamHubDecisionCard,
): PendingDecisionQuestion[] | undefined {
  if (card.kind !== "question" || !card.question?.questions?.length) {
    return undefined;
  }
  const out: PendingDecisionQuestion[] = [];
  for (const q of card.question.questions) {
    const id = sanitizeLine(q.id, 128);
    const prompt = sanitizeLine(q.prompt, 240);
    if (!id) continue;
    const options = (q.options ?? [])
      .map((o) => ({
        id: sanitizeLine(o.id, 128),
        label: sanitizeLine(o.label, 80),
      }))
      .filter((o) => o.id && o.label);
    out.push({
      id,
      prompt: prompt || id,
      input: q.input === "checkbox" ? "checkbox" : "radio",
      options,
    });
  }
  return out.length > 0 ? out : undefined;
}

// Extracts a typed, contract-validated approval prompt from a pending blocking
// TeamHub `decision_requested` message. Non-blocking tips and profile-setup
// cards return `undefined`.
export function extractPendingDecisionPrompt(
  message: TeamHubMessage,
  boundActorId?: string,
): PendingDecisionPrompt | undefined {
  const card = message.card;
  if (
    !card ||
    card.intent !== "decision_requested" ||
    card.status !== "pending" ||
    isNonBlockingDecisionCard(card)
  ) {
    return undefined;
  }
  if (
    boundActorId &&
    card.decision_owner?.id &&
    card.decision_owner.id !== boundActorId
  ) {
    return undefined;
  }
  const mode = classifyDecisionPromptMode(card.kind);
  if (!mode) return undefined;

  const decisionId = sanitizeLine(card.decision_id, 128);
  const messageId = sanitizeLine(message.id, 128);
  if (
    !decisionId ||
    !messageId ||
    typeof card.version !== "number" ||
    !Number.isInteger(card.version) ||
    card.version < 1
  ) {
    return undefined;
  }

  const questions = extractQuestions(card);
  if (mode === "question" && !questions) {
    return undefined;
  }
  const title = sanitizeLine(card.title, 200) || "Approval required";
  const detail = formatDecisionDetail(card, questions);
  return {
    messageId,
    decisionId,
    expectedVersion: card.version,
    kind: card.kind,
    mode,
    title,
    ...(detail ? { detail } : {}),
    ...(questions ? { questions } : {}),
  };
}

// Builds a strict TeamHub `POST /v0/decisions/:decisionId` payload matching
// `apps/teamhub/internal/typedcard/decisions.go#normalizeDecisionAnswer`.
export function buildDecisionRequest(
  prompt: PendingDecisionPrompt,
  choice: DecisionPromptChoice,
): TeamHubDecisionRequest | undefined {
  if (prompt.mode === "approve_deny") {
    if (choice === "approve") {
      return { expected_version: prompt.expectedVersion, decision: "approve" };
    }
    if (choice === "deny") {
      return {
        expected_version: prompt.expectedVersion,
        decision: "deny",
        ...(prompt.kind === "room_creation"
          ? { comment: "Declined by user." }
          : {}),
      };
    }
    return undefined;
  }
  if (prompt.mode === "skip_deny") {
    if (choice === "use_builtin") {
      return { expected_version: prompt.expectedVersion, decision: "skipped" };
    }
    if (choice === "deny") {
      return { expected_version: prompt.expectedVersion, decision: "deny" };
    }
    return undefined;
  }
  if (prompt.mode === "deny_only") {
    if (choice === "deny") {
      return { expected_version: prompt.expectedVersion, decision: "deny" };
    }
    return undefined;
  }
  if (prompt.mode === "question" && prompt.questions?.length) {
    if (
      typeof choice === "object" &&
      choice.type === "question_option" &&
      prompt.questions.length === 1 &&
      prompt.questions[0]!.input === "radio"
    ) {
      return {
        expected_version: prompt.expectedVersion,
        decision: "submit",
        answers: { [prompt.questions[0]!.id]: choice.optionId },
      };
    }
    if (choice === "skip_question" || choice === "deny") {
      const answers: Record<string, string | string[]> = {};
      for (const q of prompt.questions) {
        answers[q.id] =
          q.input === "checkbox"
            ? [QUESTION_SKIP_ANSWER]
            : QUESTION_SKIP_ANSWER;
      }
      return {
        expected_version: prompt.expectedVersion,
        decision: "submit",
        answers,
      };
    }
  }
  return undefined;
}

export type DialogTranslator = (
  msg: (typeof dialogMessages)[keyof typeof dialogMessages],
) => string;

export function buildNativeDecisionDialogOptions(
  prompt: PendingDecisionPrompt,
  t: DialogTranslator,
): {
  readonly options: MessageBoxOptions;
  readonly mapResponse: (response: number) => DecisionPromptChoice;
} {
  if (prompt.mode === "approve_deny") {
    return {
      options: {
        type: "question",
        noLink: true,
        message: t(dialogMessages.backgroundApprovalTitle),
        detail: prompt.detail
          ? `${prompt.title}\n\n${prompt.detail}`
          : prompt.title,
        buttons: [
          t(dialogMessages.backgroundDeny),
          t(dialogMessages.backgroundApprove),
        ],
        defaultId: 0,
        cancelId: 0,
      },
      mapResponse: (response) => (response === 1 ? "approve" : "deny"),
    };
  }
  if (prompt.mode === "skip_deny") {
    return {
      options: {
        type: "question",
        noLink: true,
        message: t(dialogMessages.backgroundApprovalTitle),
        detail: prompt.detail
          ? `${prompt.title}\n\n${prompt.detail}`
          : prompt.title,
        buttons: [
          t(dialogMessages.backgroundDeny),
          t(dialogMessages.backgroundUseBuiltinBrowser),
        ],
        defaultId: 0,
        cancelId: 0,
      },
      mapResponse: (response) => (response === 1 ? "use_builtin" : "deny"),
    };
  }
  if (prompt.mode === "question" && prompt.questions?.length) {
    const single =
      prompt.questions.length === 1 &&
      prompt.questions[0]!.input === "radio" &&
      prompt.questions[0]!.options.length >= 1 &&
      prompt.questions[0]!.options.length <= MAX_SINGLE_RADIO_OPTIONS
        ? prompt.questions[0]!
        : undefined;
    if (single) {
      const optionButtons = single.options.map((o) => o.label);
      const skipIndex = optionButtons.length;
      return {
        options: {
          type: "question",
          noLink: true,
          message: t(dialogMessages.backgroundQuestionTitle),
          detail:
            single.prompt !== prompt.title
              ? `${prompt.title}\n\n${single.prompt}`
              : prompt.title,
          buttons: [...optionButtons, t(dialogMessages.backgroundSkipQuestion)],
          defaultId: skipIndex,
          cancelId: skipIndex,
        },
        mapResponse: (response) => {
          const picked = single.options[response];
          return picked
            ? { type: "question_option", optionId: picked.id }
            : "skip_question";
        },
      };
    }
    return {
      options: {
        type: "question",
        noLink: true,
        message: t(dialogMessages.backgroundQuestionTitle),
        detail: prompt.detail
          ? `${prompt.title}\n\n${prompt.detail}`
          : prompt.title,
        buttons: [t(dialogMessages.backgroundSkipQuestion)],
        defaultId: 0,
        cancelId: 0,
      },
      mapResponse: () => "skip_question",
    };
  }
  // `deny_only`: single non-dead-end decline action so hidden setup cards never
  // wedge the background handoff forever.
  return {
    options: {
      type: "info",
      noLink: true,
      message: prompt.title,
      detail: prompt.detail
        ? `${prompt.detail}\n\n${t(dialogMessages.backgroundSetupRequiredDetail)}`
        : t(dialogMessages.backgroundSetupRequiredDetail),
      buttons: [t(dialogMessages.backgroundDeny)],
      defaultId: 0,
      cancelId: 0,
    },
    mapResponse: () => "deny",
  };
}

export async function presentNativeDecisionDialog(
  prompt: PendingDecisionPrompt,
  t: DialogTranslator,
  showMessageBox: (
    options: MessageBoxOptions,
  ) => Promise<MessageBoxReturnValue>,
): Promise<DecisionPromptChoice> {
  const { options, mapResponse } = buildNativeDecisionDialogOptions(prompt, t);
  const { response } = await showMessageBox(options);
  return mapResponse(response);
}

export interface HybridDecisionPromptQueueHost {
  readonly teamhub: HybridTeamHub;
  readonly log: () => Logger | undefined;
  readonly isStopped: () => boolean;
  readonly sessionEpoch: () => number;
  readonly roomBindingEpoch: () => number;
  readonly brakeEpoch: () => number;
  readonly roomId: () => string | undefined;
  readonly boundActorId: () => string | undefined;
  readonly pendingDecisionMessageIds: Set<string>;
  readonly promptDecision?: (
    prompt: PendingDecisionPrompt,
  ) => Promise<DecisionPromptChoice>;
  readonly onUnauthorized: () => void;
  readonly onDecisionAlreadyResolved: (
    messageId: string,
    card: TeamHubDecisionCard | undefined,
  ) => Promise<void>;
  readonly onDecisionUnrecoverable: (
    messageId: string,
    summary: string,
  ) => Promise<void>;
  readonly transientRetryDelayMs?: number;
}

// Serializes native decision prompts for hidden `"skydive"` Channel Room cards,
// submits decisions to `POST /v0/decisions/:decisionId`, re-prompts on card
// version bumps / `409 CARD_CONFLICT` refreshes, retries transient transport
// failures once, and cleanly unblocks handoffs on unrecoverable errors.
export class HybridDecisionPromptQueue {
  readonly #host: HybridDecisionPromptQueueHost;
  readonly #enqueuedVersionByMessageId = new Map<string, number>();
  readonly #startedVersionByMessageId = new Map<string, number>();
  readonly #latestPromptByMessageId = new Map<string, PendingDecisionPrompt>();
  readonly #conflictRetriesByMessageId = new Map<string, number>();
  #chain: Promise<void> = Promise.resolve();

  constructor(host: HybridDecisionPromptQueueHost) {
    this.#host = host;
  }

  clear(): void {
    this.#enqueuedVersionByMessageId.clear();
    this.#startedVersionByMessageId.clear();
    this.#latestPromptByMessageId.clear();
    this.#conflictRetriesByMessageId.clear();
  }

  enqueue(message: TeamHubMessage): void {
    const promptDecision = this.#host.promptDecision;
    const decide = this.#host.teamhub.decide;
    if (!promptDecision || !decide || this.#host.isStopped()) return;
    const prompt = extractPendingDecisionPrompt(
      message,
      this.#host.boundActorId(),
    );
    if (!prompt) {
      // Never silently strand a tracked blocking card in awaiting_approval if
      // a newer TeamHub sends an unrecognized DecisionKind or malformed card.
      if (message.id && this.#host.pendingDecisionMessageIds.has(message.id)) {
        const messageId = message.id;
        const sessionEpoch = this.#host.sessionEpoch();
        const bindingEpoch = this.#host.roomBindingEpoch();
        const brakeEpoch = this.#host.brakeEpoch();
        this.#chain = this.#chain
          .catch(() => {})
          .then(async () => {
            if (
              this.#host.isStopped() ||
              this.#host.sessionEpoch() !== sessionEpoch ||
              this.#host.roomBindingEpoch() !== bindingEpoch ||
              this.#host.brakeEpoch() !== brakeEpoch ||
              !this.#host.pendingDecisionMessageIds.has(messageId)
            ) {
              return;
            }
            this.#host.log()?.warn("hybrid_teamhub.decision_card_unsupported", {
              message_id: messageId,
              kind: message.card?.kind,
            });
            await this.#host.onDecisionUnrecoverable(
              messageId,
              "Background approval request is not supported in this desktop version.",
            );
          });
      }
      return;
    }

    const prevEnqueued =
      this.#enqueuedVersionByMessageId.get(prompt.messageId) ?? 0;
    if (prompt.expectedVersion <= prevEnqueued) return;

    const prevStarted =
      this.#startedVersionByMessageId.get(prompt.messageId) ?? 0;
    this.#rememberBounded(
      this.#enqueuedVersionByMessageId,
      prompt.messageId,
      prompt.expectedVersion,
    );
    this.#rememberBounded(
      this.#latestPromptByMessageId,
      prompt.messageId,
      prompt,
    );

    // If an earlier version for this same message is still queued and has not
    // yet started prompting, updating #latestPromptByMessageId is sufficient:
    // the already-queued turn will render the latest version once.
    if (prevEnqueued > 0 && prevStarted < prevEnqueued) {
      return;
    }

    const sessionEpoch = this.#host.sessionEpoch();
    const bindingEpoch = this.#host.roomBindingEpoch();
    const brakeEpoch = this.#host.brakeEpoch();

    this.#chain = this.#chain
      .catch(() => {})
      .then(() =>
        this.#processPrompt(
          prompt.messageId,
          promptDecision,
          sessionEpoch,
          bindingEpoch,
          brakeEpoch,
        ),
      );
  }

  async #processPrompt(
    messageId: string,
    promptDecision: (
      prompt: PendingDecisionPrompt,
    ) => Promise<DecisionPromptChoice>,
    sessionEpoch: number,
    bindingEpoch: number,
    brakeEpoch: number,
  ): Promise<void> {
    const isSessionValid = (): boolean =>
      !this.#host.isStopped() &&
      this.#host.sessionEpoch() === sessionEpoch &&
      this.#host.roomBindingEpoch() === bindingEpoch;
    const isCurrent = (): boolean =>
      isSessionValid() &&
      this.#host.brakeEpoch() === brakeEpoch &&
      this.#host.pendingDecisionMessageIds.has(messageId);

    if (!isCurrent()) return;
    const prompt = this.#latestPromptByMessageId.get(messageId);
    if (!prompt) return;
    if (
      (this.#startedVersionByMessageId.get(messageId) ?? 0) >=
      prompt.expectedVersion
    ) {
      return;
    }
    this.#rememberBounded(
      this.#startedVersionByMessageId,
      messageId,
      prompt.expectedVersion,
    );

    let choice: DecisionPromptChoice;
    try {
      choice = await promptDecision(prompt);
    } catch (error) {
      this.#host.log()?.warn("hybrid_teamhub.decision_prompt_failed", {
        decision_id: prompt.decisionId,
        error: String(error),
      });
      if (isCurrent()) {
        await this.#host.onDecisionUnrecoverable(
          messageId,
          "Background approval prompt could not be displayed.",
        );
      }
      return;
    }
    if (!isCurrent()) return;

    const body = buildDecisionRequest(prompt, choice);
    if (!body) {
      await this.#host.onDecisionUnrecoverable(
        messageId,
        "Background approval response was invalid.",
      );
      return;
    }

    const decide = this.#host.teamhub.decide;
    if (!decide) return;
    let res = await decide.call(this.#host.teamhub, prompt.decisionId, body);
    let retries = 0;
    while (
      !res.ok &&
      (res.status === 0 || res.status >= 500) &&
      retries < MAX_TRANSIENT_RETRIES &&
      isCurrent()
    ) {
      retries += 1;
      const delayMs =
        this.#host.transientRetryDelayMs ?? DEFAULT_TRANSIENT_RETRY_DELAY_MS;
      if (delayMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delayMs);
          timer.unref?.();
        });
      }
      if (!isCurrent()) return;
      res = await decide.call(this.#host.teamhub, prompt.decisionId, body);
    }

    if (!isSessionValid()) return;
    if (res.ok) {
      this.#host.log()?.info("hybrid_teamhub.decision_submitted", {
        decision_id: prompt.decisionId,
        kind: prompt.kind,
        decision: body.decision,
      });
      return;
    }
    // Only 401 indicates session expiry; 403 CARD_FORBIDDEN and other per-card
    // rejections must not tear down SSE or unrelated active tasks.
    if (res.status === 401) {
      this.#host.onUnauthorized();
      return;
    }
    if (res.status === 409) {
      await this.#handleConflict(prompt, isSessionValid, isCurrent);
      return;
    }

    this.#host.log()?.warn("hybrid_teamhub.decision_submit_failed", {
      decision_id: prompt.decisionId,
      kind: prompt.kind,
      status: res.status,
      ...(res.code ? { code: res.code } : {}),
    });
    if (isCurrent()) {
      await this.#host.onDecisionUnrecoverable(
        messageId,
        res.status === 403
          ? "Background approval was not permitted for this account."
          : `Background approval submission failed (status=${String(res.status)}).`,
      );
    }
  }

  async #handleConflict(
    prompt: PendingDecisionPrompt,
    isSessionValid: () => boolean,
    isCurrent: () => boolean,
  ): Promise<void> {
    this.#host.log()?.warn("hybrid_teamhub.decision_conflict_refetch", {
      decision_id: prompt.decisionId,
      kind: prompt.kind,
      expected_version: prompt.expectedVersion,
    });
    const roomId = this.#host.roomId();
    if (!roomId || !isCurrent()) return;

    const latest = await this.#host.teamhub.getMessage(
      roomId,
      prompt.messageId,
    );
    if (!isSessionValid()) return;
    if (!latest.ok) {
      if (latest.status === 401) {
        this.#host.onUnauthorized();
        return;
      }
      if (latest.status === 404) {
        if (isCurrent()) {
          await this.#host.onDecisionAlreadyResolved(
            prompt.messageId,
            undefined,
          );
        }
        return;
      }
      if (isCurrent()) {
        await this.#host.onDecisionUnrecoverable(
          prompt.messageId,
          "Could not verify updated background approval state.",
        );
      }
      return;
    }

    if (!isCurrent()) return;
    const latestCard =
      latest.value.card?.intent === "decision_requested"
        ? latest.value.card
        : undefined;
    if (
      latestCard &&
      latestCard.status !== "pending" &&
      isDecisionCardStillOpen(latestCard)
    ) {
      // OAuth authorization or async connector_write/agent_change execution is
      // still in progress; keep the card open until card.changed delivers the
      // terminal outcome.
      return;
    }
    if (!latestCard || latestCard.status !== "pending") {
      await this.#host.onDecisionAlreadyResolved(prompt.messageId, latestCard);
      return;
    }

    const attempts =
      this.#conflictRetriesByMessageId.get(prompt.messageId) ?? 0;
    if (
      latestCard.version > prompt.expectedVersion &&
      attempts < MAX_CONFLICT_RETRIES
    ) {
      if (
        !extractPendingDecisionPrompt(latest.value, this.#host.boundActorId())
      ) {
        await this.#host.onDecisionUnrecoverable(
          prompt.messageId,
          "Updated background approval request is not supported in this desktop version.",
        );
        return;
      }
      this.#rememberBounded(
        this.#conflictRetriesByMessageId,
        prompt.messageId,
        attempts + 1,
      );
      this.enqueue(latest.value);
      return;
    }

    // Either the card's version did not advance (e.g., native question whose
    // originating Run ended before submission) or conflict retries exhausted.
    await this.#host.onDecisionUnrecoverable(
      prompt.messageId,
      "Background approval request is no longer active.",
    );
  }

  #rememberBounded<V>(map: Map<string, V>, key: string, value: V): void {
    map.set(key, value);
    while (map.size > MAX_PROMPTED_DECISIONS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
}
