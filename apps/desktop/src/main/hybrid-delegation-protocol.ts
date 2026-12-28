import { createHash } from "node:crypto";

import type { TeamHubMessage } from "./imessage-teamhub.js";

export const SKYDIVE_CHANNEL_NAME = "skydive";
export const MAX_HANDOFF_DEPTH = 1;

const TEAMHUB_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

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
  readonly goal: string;
  readonly targetAppOrUrl?: string;
  readonly completedReceipts: readonly HandoffReceiptV1[];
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

export function sanitizeSingleLine(
  raw: unknown,
  maxLen: number,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")
    .replaceAll("\t", " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxLen);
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
  const handoffId = sanitizeSingleLine(p.handoffId, 128);
  const goal = typeof p.goal === "string" ? p.goal.trim().slice(0, 4_000) : "";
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
  const targetAppOrUrl = sanitizeSingleLine(p.targetAppOrUrl, 1_024);
  const sideEffectWarning = sanitizeSingleLine(p.sideEffectWarning, 2_000);
  const createdAtMs =
    typeof p.createdAtMs === "number" && Number.isFinite(p.createdAtMs)
      ? Math.max(0, Math.trunc(p.createdAtMs))
      : Date.now();
  return {
    requestId,
    tier,
    packet: {
      schemaVersion: 1,
      handoffId,
      originEngine,
      handoffDepth,
      goal,
      ...(targetAppOrUrl ? { targetAppOrUrl } : {}),
      completedReceipts: [],
      ...(sideEffectWarning ? { sideEffectWarning } : {}),
      createdAtMs,
    },
  };
}

export function formatDelegatedPrompt(req: ParsedDelegationRequest): string {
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

export function extractHandoffIdTag(text: string): string | undefined {
  const match = /\bhandoffId=([A-Za-z0-9_.:-]{1,128})\b/.exec(text);
  return match?.[1];
}

export function summarizeAgentMessage(message: TeamHubMessage): string {
  const raw =
    typeof message.raw_message === "string" ? message.raw_message.trim() : "";
  if (!raw) return "Background task completed.";
  const collapsed = raw.replace(/\s+/g, " ").trim();
  return collapsed.slice(0, 320);
}
