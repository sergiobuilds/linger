import { describe, expect, it } from "vitest";

import { renderCompactMetaInstructions } from "../../../src/agent/prompt/compact-meta-instructions.js";
import {
  channelGuidance,
  renderMetaInstructions,
  type MetaInstructionsInput,
} from "../../../src/agent/prompt/meta-instructions.js";
import { renderMinimalMetaInstructions } from "../../../src/agent/prompt/minimal-meta-instructions.js";

const BASE_META_INPUT: MetaInstructionsInput = {
  roomId: "room_skydive_1",
  roomKind: "direct",
  roomChannel: "skydive",
  agentName: "Linger",
  agentActorId: "agent_1",
  agentType: "general",
  representedHuman: { actorId: "user_1", displayName: "User" },
  connectedApps: false,
  connectedAppKeys: [],
  connectableAppKeys: [],
};

describe("channelGuidance", () => {
  it("distinguishes silent parallel background delegations from foreground-yielded stuck-fallback handoffs for skydive", () => {
    const guidance = channelGuidance("skydive");
    expect(guidance.label).toBe("Skydive Background");
    expect(guidance.note).toBeDefined();
    expect(guidance.note).toContain("[Skydive Background Handoff ...]");
    expect(guidance.note).toContain("without stealing foreground");
    expect(guidance.note).toContain("isolated headless/Agent browser");
    expect(guidance.note).toContain("[Skydive Stuck-Fallback Handoff ...]");
    expect(guidance.note).toContain("yielded the foreground");
    expect(guidance.note).toContain("ui.app(...)");
    expect(guidance.note).toContain("list_windows");
    expect(guidance.note).toContain("ui.humanPage(homeURL)");
    expect(guidance.note).not.toContain("ui.humanPage()");
    expect(guidance.note).toContain("never replay completed or irreversible");
    expect(guidance.note).toContain("Never bypass CAPTCHAs");
    expect(guidance.note).toContain("do not re-delegate back to Skydive");
    expect(guidance.note).toContain("plain text");
  });

  it("propagates skydive channel guidance across full, compact, and minimal meta instruction recipes", () => {
    const full = renderMetaInstructions(BASE_META_INPUT).dynamic;
    const compact = renderCompactMetaInstructions(BASE_META_INPUT).dynamic;
    const minimal = renderMinimalMetaInstructions(BASE_META_INPUT).dynamic;
    for (const rendered of [full, compact, minimal]) {
      expect(rendered).toContain("[Skydive Background Handoff ...]");
      expect(rendered).toContain("[Skydive Stuck-Fallback Handoff ...]");
      expect(rendered).toContain("ui.app(...)");
      expect(rendered).toContain("ui.humanPage(homeURL)");
      expect(rendered).not.toContain("ui.humanPage()");
    }
  });

  it("keeps the built-in imessage label without a custom skydive note", () => {
    expect(channelGuidance("imessage")).toEqual({ label: "iMessage" });
  });
});
