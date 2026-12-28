import type {
  TeamHubDecisionCard,
  TeamHubDecisionRequest,
  TeamHubMessage,
} from "./imessage-teamhub.js";

export type DecisionPromptMode =
  | "approve_deny"
  | "skip_deny"
  | "deny_only"
  | "unsupported";

export type DecisionPromptChoice =
  | "approve"
  | "deny"
  | "use_builtin"
  | "dismiss";

export interface PendingDecisionPrompt {
  readonly messageId: string;
  readonly decisionId: string;
  readonly expectedVersion: number;
  readonly kind: TeamHubDecisionCard["kind"];
  readonly mode: DecisionPromptMode;
  readonly title: string;
  readonly detail?: string;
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

function sanitizeLine(raw: string | undefined, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function classifyDecisionPromptMode(
  kind: TeamHubDecisionCard["kind"],
): DecisionPromptMode {
  if (BINARY_APPROVE_DENY_KINDS.has(kind)) return "approve_deny";
  if (kind === "browser_connection") return "skip_deny";
  if (DENY_ONLY_SETUP_KINDS.has(kind)) return "deny_only";
  return "unsupported";
}

function formatDecisionDetail(card: TeamHubDecisionCard): string | undefined {
  if (card.runtime_permission) {
    const rationale = sanitizeLine(card.runtime_permission.rationale, 240);
    const tool = sanitizeLine(card.runtime_permission.tool, 80);
    if (rationale && tool) return `${tool}: ${rationale}`;
    if (rationale) return rationale;
    if (tool) return tool;
  }
  if (card.connector_write) {
    const app = sanitizeLine(card.connector_write.app, 60);
    const title = sanitizeLine(card.connector_write.title, 200);
    const account = sanitizeLine(card.connector_write.account, 100);
    const prefix = app && account ? `${app} (${account})` : app || account;
    if (prefix && title) return `${prefix}: ${title}`;
    return title || prefix || undefined;
  }
  if (card.agent_change) {
    const name = sanitizeLine(card.agent_change.agent_name, 100);
    if (name) return `${card.agent_change.action}: ${name}`;
  }
  if (card.web_site_auth) {
    const domain = sanitizeLine(card.web_site_auth.site_domain, 160);
    if (domain) return domain;
  }
  return undefined;
}

// Extracts a typed, contract-validated approval prompt from a pending TeamHub
// `decision_requested` message. Only returns cards owned by the signed-in
// human actor (when known) and with valid decision_id and integer version.
export function extractPendingDecisionPrompt(
  message: TeamHubMessage,
  boundActorId?: string,
): PendingDecisionPrompt | undefined {
  const card = message.card;
  if (
    !card ||
    card.intent !== "decision_requested" ||
    card.status !== "pending"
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
  const title = sanitizeLine(card.title, 200) || "Approval required";
  const detail = formatDecisionDetail(card);
  return {
    messageId,
    decisionId,
    expectedVersion: card.version,
    kind: card.kind,
    mode: classifyDecisionPromptMode(card.kind),
    title,
    ...(detail ? { detail } : {}),
  };
}

// Builds a strict TeamHub `POST /v0/decisions/:decisionId` payload matching
// `apps/teamhub/internal/typedcard/decisions.go#normalizeDecisionAnswer`.
export function buildDecisionRequest(
  prompt: PendingDecisionPrompt,
  choice: DecisionPromptChoice,
): TeamHubDecisionRequest | undefined {
  if (choice === "dismiss" || prompt.mode === "unsupported") {
    return undefined;
  }
  if (prompt.mode === "approve_deny") {
    if (choice === "approve") {
      return {
        expected_version: prompt.expectedVersion,
        decision: "approve",
      };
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
      return {
        expected_version: prompt.expectedVersion,
        decision: "skipped",
      };
    }
    if (choice === "deny") {
      return {
        expected_version: prompt.expectedVersion,
        decision: "deny",
      };
    }
    return undefined;
  }
  if (prompt.mode === "deny_only" && choice === "deny") {
    return {
      expected_version: prompt.expectedVersion,
      decision: "deny",
    };
  }
  return undefined;
}
