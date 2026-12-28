import { createHash } from "node:crypto";

import type { TeamHubMessage } from "./imessage-teamhub.js";

export const SKYDIVE_CHANNEL_NAME = "skydive";
export const MAX_HANDOFF_DEPTH = 1;
export const MAX_HANDOFF_RECEIPTS = 32;

const MAX_RAW_RECEIPT_SCAN = 64;
const MAX_RECEIPT_SUMMARY_LEN = 200;
const MAX_SIDE_EFFECT_WARNING_LEN = 500;
const HANDOFF_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_.:-]{0,126}[A-Za-z0-9])?$/;
const TEAMHUB_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

export type HandoffReason = "explicit_background" | "stuck_fallback";

export type StuckFallbackSignal =
  | "action_cycle"
  | "static_no_progress"
  | "no_effect_drag"
  | "post_roi_miss"
  | "slow_stuck"
  | "stall_budget_exhausted";

const VALID_STUCK_FALLBACK_SIGNALS = new Set<StuckFallbackSignal>([
  "action_cycle",
  "static_no_progress",
  "no_effect_drag",
  "post_roi_miss",
  "slow_stuck",
  "stall_budget_exhausted",
]);

export interface HandoffReceiptV1 {
  readonly step: number;
  readonly actionSummary: string;
  readonly timestampMs: number;
  readonly irreversible?: boolean;
}

export interface HandoffPacketV1 {
  readonly schemaVersion: 1;
  readonly handoffId: string;
  readonly originEngine: "skydive" | "linger_cua";
  readonly handoffDepth: number;
  readonly handoffReason?: HandoffReason;
  readonly stuckSignal?: StuckFallbackSignal;
  readonly goal: string;
  readonly targetAppOrUrl?: string;
  readonly completedReceipts?: readonly HandoffReceiptV1[];
  readonly sideEffectWarning?: string;
  readonly createdAtMs: number;
}

export interface ParsedDelegationRequest {
  readonly requestId: string;
  readonly tier: "browser" | "cua" | "pi";
  readonly packet: HandoffPacketV1;
}

export interface TrackedHandoff {
  readonly handoffId: string;
  readonly tier: "browser" | "cua" | "pi";
  readonly goal: string;
  readonly targetAppOrUrl?: string;
  readonly messageId?: string;
  sourceMessageIds?: string[];
  readonly brakeEpoch?: number;
  status: "running" | "awaiting_approval" | "completed" | "failed";
  readonly createdAtMs: number;
}

export interface DelegationOutcome {
  readonly ok: boolean;
  readonly accepted: boolean;
  readonly handoffId?: string;
  readonly rejectionCode?: string;
  readonly error?: string;
}

export interface BackgroundNotePayload {
  readonly handoffId?: string;
  readonly kind: "progress" | "approval_needed" | "completed" | "failed";
  readonly summary: string;
  readonly speak?: boolean;
}

export function toTeamHubIdempotencyKey(handoffId: string): string {
  if (TEAMHUB_IDEMPOTENCY_KEY_RE.test(handoffId)) {
    return handoffId;
  }
  const digest = createHash("sha256")
    .update(handoffId)
    .digest("hex")
    .slice(0, 32);
  return `skydive:${digest}`;
}

function isIgnoredFormatCode(code: number): boolean {
  return (
    code === 0xfeff ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function isControlOrWhitespaceCode(code: number): boolean {
  return (
    code <= 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

export function sanitizeSingleLine(
  raw: unknown,
  maxLen: number,
): string | undefined {
  if (typeof raw !== "string" || maxLen <= 0) return undefined;
  let out = "";
  let prevSpace = true;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (isIgnoredFormatCode(code)) {
      continue;
    }
    if (isControlOrWhitespaceCode(code)) {
      if (!prevSpace) {
        if (out.length >= maxLen) break;
        out += " ";
        prevSpace = true;
      }
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (out.length + 2 > maxLen) break;
        out += raw.slice(i, i + 2);
        prevSpace = false;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (out.length + 1 > maxLen) break;
    out += raw[i]!;
    prevSpace = false;
  }
  const bounded = out.trimEnd();
  return bounded || undefined;
}

function capReceiptsPreservingIrreversible(
  receipts: readonly HandoffReceiptV1[],
): HandoffReceiptV1[] {
  if (receipts.length <= MAX_HANDOFF_RECEIPTS) return [...receipts];
  const keepIndices = new Set<number>();
  for (let i = receipts.length - 1; i >= 0; i -= 1) {
    if (receipts[i]!.irreversible === true) {
      keepIndices.add(i);
      if (keepIndices.size >= MAX_HANDOFF_RECEIPTS) break;
    }
  }
  for (
    let i = receipts.length - 1;
    i >= 0 && keepIndices.size < MAX_HANDOFF_RECEIPTS;
    i -= 1
  ) {
    keepIndices.add(i);
  }
  return receipts.filter((_, index) => keepIndices.has(index));
}

function parseCompletedReceipts(
  raw: unknown,
  fallbackTimestampMs: number,
): HandoffReceiptV1[] {
  if (!Array.isArray(raw)) return [];
  const parsed: HandoffReceiptV1[] = [];
  const scanLimit = Math.min(raw.length, MAX_RAW_RECEIPT_SCAN);
  for (let i = 0; i < scanLimit; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.step !== "number" ||
      !Number.isInteger(rec.step) ||
      rec.step < 0
    ) {
      continue;
    }
    const actionSummary = sanitizeSingleLine(
      rec.actionSummary,
      MAX_RECEIPT_SUMMARY_LEN,
    );
    if (!actionSummary) continue;
    const timestampMs =
      typeof rec.timestampMs === "number" && Number.isFinite(rec.timestampMs)
        ? Math.max(0, Math.trunc(rec.timestampMs))
        : fallbackTimestampMs;
    parsed.push({
      step: rec.step,
      actionSummary,
      timestampMs,
      ...(rec.irreversible === true ? { irreversible: true } : {}),
    });
  }
  return capReceiptsPreservingIrreversible(parsed);
}

export function parseDelegationRequest(
  raw: unknown,
): ParsedDelegationRequest | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const requestId = sanitizeSingleLine(rec.requestId, 128);
  if (!requestId) return undefined;
  const tier: "browser" | "cua" | "pi" =
    rec.tier === "browser" || rec.tier === "cua" || rec.tier === "pi"
      ? rec.tier
      : "browser";
  const pktRaw = rec.packet;
  if (!pktRaw || typeof pktRaw !== "object" || Array.isArray(pktRaw)) {
    return undefined;
  }
  const p = pktRaw as Record<string, unknown>;
  if (p.schemaVersion !== 1) return undefined;
  const rawHandoffId =
    typeof p.handoffId === "string" ? p.handoffId.replace(/^ +| +$/g, "") : "";
  const handoffId = HANDOFF_ID_RE.test(rawHandoffId) ? rawHandoffId : undefined;
  const goal = sanitizeSingleLine(p.goal, 4_000);
  const originEngine =
    p.originEngine === "skydive" || p.originEngine === "linger_cua"
      ? p.originEngine
      : undefined;
  const handoffDepth =
    typeof p.handoffDepth === "number" && Number.isInteger(p.handoffDepth)
      ? p.handoffDepth
      : -1;
  if (!handoffId || !goal || !originEngine || handoffDepth < 0) {
    return undefined;
  }
  const handoffReason: HandoffReason | undefined =
    p.handoffReason === "explicit_background" ||
    p.handoffReason === "stuck_fallback"
      ? p.handoffReason
      : undefined;
  const isStuckFallback = handoffReason === "stuck_fallback";
  const stuckSignal: StuckFallbackSignal | undefined =
    isStuckFallback &&
    typeof p.stuckSignal === "string" &&
    VALID_STUCK_FALLBACK_SIGNALS.has(p.stuckSignal as StuckFallbackSignal)
      ? (p.stuckSignal as StuckFallbackSignal)
      : undefined;
  const targetAppOrUrl = sanitizeSingleLine(p.targetAppOrUrl, 1_024);
  const createdAtMs =
    typeof p.createdAtMs === "number" && Number.isFinite(p.createdAtMs)
      ? Math.max(0, Math.trunc(p.createdAtMs))
      : Date.now();
  const completedReceipts = isStuckFallback
    ? parseCompletedReceipts(p.completedReceipts, createdAtMs)
    : [];
  const sideEffectWarning = isStuckFallback
    ? sanitizeSingleLine(p.sideEffectWarning, MAX_SIDE_EFFECT_WARNING_LEN)
    : undefined;
  return {
    requestId,
    tier,
    packet: {
      schemaVersion: 1,
      handoffId,
      originEngine,
      handoffDepth,
      ...(handoffReason ? { handoffReason } : {}),
      ...(stuckSignal ? { stuckSignal } : {}),
      goal,
      ...(targetAppOrUrl ? { targetAppOrUrl } : {}),
      ...(completedReceipts.length > 0 ? { completedReceipts } : {}),
      ...(sideEffectWarning ? { sideEffectWarning } : {}),
      createdAtMs,
    },
  };
}

function appendReceiptLines(lines: string[], packet: HandoffPacketV1): void {
  if (packet.completedReceipts && packet.completedReceipts.length > 0) {
    lines.push("Completed Steps (DO NOT REPLAY ALREADY COMPLETED ACTIONS):");
    for (const receipt of packet.completedReceipts) {
      const marker = receipt.irreversible
        ? " [IRREVERSIBLE — NEVER REPLAY]"
        : "";
      lines.push(
        `  ${String(receipt.step)}. ${receipt.actionSummary}${marker}`,
      );
    }
  }
  if (packet.sideEffectWarning) {
    lines.push(`Side-Effect Warning: ${packet.sideEffectWarning}`);
  }
}

export function formatDelegatedPrompt(req: ParsedDelegationRequest): string {
  const isStuckFallback = req.packet.handoffReason === "stuck_fallback";
  if (!isStuckFallback) {
    const lines = [
      `[Skydive Background Handoff handoffId=${req.packet.handoffId} tier=${req.tier} depth=${String(req.packet.handoffDepth)}]`,
      `Goal: ${req.packet.goal}`,
    ];
    if (req.packet.targetAppOrUrl) {
      lines.push(`Target: ${req.packet.targetAppOrUrl}`);
    }
    lines.push(
      "Execution Constraints: Run strictly in the background without stealing foreground mouse/keyboard focus. For web tasks, always use the isolated headless/Agent browser (`ui.page(...)`) and never hijack the user's everyday Chrome window. Never attempt to solve or bypass CAPTCHAs or human-verification challenges; stop and ask the user if one appears. When done, reply concisely with the result.",
    );
    return lines.join("\n");
  }

  const signalPart = req.packet.stuckSignal
    ? ` signal=${req.packet.stuckSignal}`
    : "";
  const lines = [
    `[Skydive Stuck-Fallback Handoff handoffId=${req.packet.handoffId} tier=${req.tier} depth=${String(req.packet.handoffDepth)}${signalPart}]`,
    `Goal: ${req.packet.goal}`,
  ];
  if (req.packet.targetAppOrUrl) {
    lines.push(`Target: ${req.packet.targetAppOrUrl}`);
  }
  appendReceiptLines(lines, req.packet);
  if (req.tier === "cua") {
    lines.push(
      "Execution Constraints: Skydive hit a snag, exited to idle, and yielded the foreground to you. Attach to the already-open target application or browser window via `ui.app(...)` using `Target` (locating the live window via `list_windows` without launching a new window or reloading the tab) so existing login sessions and unsaved form state are preserved. Inspect the current screen/DOM state first before acting, NEVER replay completed or irreversible steps listed above, and NEVER attempt to solve or bypass CAPTCHAs or human-verification challenges (stop and ask the user if one appears). Do not re-delegate back to Skydive. When done, reply concisely in plain text with the result.",
    );
  } else if (req.tier === "browser") {
    lines.push(
      "Execution Constraints: Skydive hit a snag, exited to idle, and yielded the foreground to you. Continue this web task using the isolated Agent browser (`ui.page(...)`) for the target URL, or `ui.humanPage(homeURL)` (always passing an explicit URL) only if opening a fresh signed-in zero-CDP window is needed with no live mid-form state to preserve. Inspect current state first before acting, NEVER replay completed or irreversible steps listed above, and NEVER attempt to solve or bypass CAPTCHAs or human-verification challenges (stop and ask the user if one appears). Do not re-delegate back to Skydive. When done, reply concisely in plain text with the result.",
    );
  } else {
    lines.push(
      "Execution Constraints: Skydive hit a snag, exited to idle, and yielded the foreground to you. Inspect current state first before acting, attach to the already-open target application or browser window via `ui.app(...)` using `Target` (locating the live window via `list_windows` without launching a new window or reloading the tab) when live window state must be preserved, NEVER replay completed or irreversible steps listed above, and NEVER attempt to solve or bypass CAPTCHAs or human-verification challenges (stop and ask the user if one appears). Do not re-delegate back to Skydive. When done, reply concisely in plain text with the result.",
    );
  }
  return lines.join("\n");
}

export function extractHandoffIdTag(text: string): string | undefined {
  const match =
    /\bhandoffId=([A-Za-z0-9](?:[A-Za-z0-9_.:-]{0,126}[A-Za-z0-9])?)\b/.exec(
      text,
    );
  return match?.[1];
}

export function summarizeAgentMessage(message: TeamHubMessage): string {
  const raw =
    typeof message.raw_message === "string" ? message.raw_message.trim() : "";
  if (!raw) return "Background task completed.";
  const collapsed = raw.replace(/\s+/g, " ").trim();
  return collapsed.slice(0, 320);
}
