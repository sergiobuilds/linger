import { describe, expect, it } from "vitest";

import { channelGuidance } from "../../../src/agent/prompt/meta-instructions.js";

describe("channelGuidance", () => {
  it("returns background-only silent guidance for the built-in skydive channel", () => {
    const guidance = channelGuidance("skydive");
    expect(guidance.label).toBe("Skydive Background");
    expect(guidance.note).toBeDefined();
    expect(guidance.note).toContain("without stealing foreground");
    expect(guidance.note).toContain("isolated headless/Agent browser");
    expect(guidance.note).toContain("Never bypass CAPTCHAs");
    expect(guidance.note).toContain("plain text");
  });

  it("keeps the built-in imessage label without a custom skydive note", () => {
    expect(channelGuidance("imessage")).toEqual({ label: "iMessage" });
  });
});
