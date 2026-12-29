import { describe, expect, it } from "vitest";

import {
  effectiveByokModelIds,
  formatByokFullUrl,
  initialByokDraft,
  isByokDraftDirty,
  normalizeByokFullUrl,
  parseByokFullUrl,
  parseHostedUrl,
  savedByokModelIds,
  supportsByokMultiModelVersion,
} from "./byok-endpoint";

describe("self-hosted model URLs", () => {
  it.each([
    "https://studio.example.org",
    "https://studio.example.org/v1/",
    "https://studio.example.org/v1/chat/completions",
    "http://127.0.0.1:8123",
    "http://[::1]:8123",
    "http://localhost:9080/v1",
    "http://192.168.1.17:1234/v1",
    "http://studio.local:9000",
  ])("uses the same server root for %s", (url) => {
    expect(parseHostedUrl(url)).toMatchObject({
      baseUrl: new URL(url).origin,
      path: "/v1",
      endpoint: "/chat/completions",
      protocol: "openai-chat",
    });
  });
  it.each([
    "file:///v1",
    "https://studio.example.org/private/v1",
    "https://studio.example.org/v1/responses",
    "https://user@studio.example.org",
    "https://studio.example.org?token=value",
  ])("rejects unexpected roots and credentials in %s", (url) => {
    expect(parseHostedUrl(url)).toBeNull();
  });
});

describe("byok-endpoint full URL parsing", () => {
  it("normalizes whitespace and trailing slashes", () => {
    expect(normalizeByokFullUrl("  https://api.openai.com/v1///  ")).toBe(
      "https://api.openai.com/v1",
    );
  });

  it("formats saved base URL, path, and endpoint into one full URL", () => {
    expect(
      formatByokFullUrl({
        base_url: "https://api.example.com/",
        endpoint: "/chat/completions",
        path: "/v1",
      }),
    ).toBe("https://api.example.com/v1/chat/completions");

    expect(
      formatByokFullUrl({
        base_url: "https://open.bigmodel.cn",
        endpoint: "",
        path: "/api/paas/v4",
      }),
    ).toBe("https://open.bigmodel.cn/api/paas/v4");

    expect(formatByokFullUrl({ base_url: "", endpoint: "", path: "" })).toBe(
      "",
    );
  });

  it("parses explicit OpenAI Chat, OpenAI Responses, and Anthropic Messages URLs", () => {
    expect(
      parseByokFullUrl("https://api.openai.com/v1/chat/completions"),
    ).toEqual({
      baseUrl: "https://api.openai.com",
      endpoint: "/chat/completions",
      explicitEndpoint: true,
      origin: "https://api.openai.com",
      path: "/v1",
      protocol: "openai-chat",
      runtime: "pi",
    });

    expect(parseByokFullUrl("https://api.openai.com/v1/responses")).toEqual({
      baseUrl: "https://api.openai.com",
      endpoint: "/responses",
      explicitEndpoint: true,
      origin: "https://api.openai.com",
      path: "/v1",
      protocol: "openai-responses",
      runtime: "pi",
    });

    expect(parseByokFullUrl("https://api.anthropic.com/v1/messages")).toEqual({
      baseUrl: "https://api.anthropic.com",
      endpoint: "/messages",
      explicitEndpoint: true,
      origin: "https://api.anthropic.com",
      path: "/v1",
      protocol: "anthropic",
      runtime: "pi",
    });

    expect(
      parseByokFullUrl("https://open.bigmodel.cn/api/paas/v4/chat/completions"),
    ).toEqual({
      baseUrl: "https://open.bigmodel.cn",
      endpoint: "/chat/completions",
      explicitEndpoint: true,
      origin: "https://open.bigmodel.cn",
      path: "/api/paas/v4",
      protocol: "openai-chat",
      runtime: "pi",
    });
  });

  it("fills sensible default path and endpoint when given a base or versioned URL", () => {
    expect(parseByokFullUrl("https://openrouter.ai/api/v1")).toEqual({
      baseUrl: "https://openrouter.ai",
      endpoint: "/chat/completions",
      explicitEndpoint: false,
      origin: "https://openrouter.ai",
      path: "/api/v1",
      protocol: "openai-chat",
      runtime: "pi",
    });

    expect(parseByokFullUrl("https://api.anthropic.com")).toEqual({
      baseUrl: "https://api.anthropic.com",
      endpoint: "/messages",
      explicitEndpoint: false,
      origin: "https://api.anthropic.com",
      path: "/v1",
      protocol: "anthropic",
      runtime: "pi",
    });

    expect(parseByokFullUrl("http://localhost:11434")).toEqual({
      baseUrl: "http://localhost:11434",
      endpoint: "/chat/completions",
      explicitEndpoint: false,
      origin: "http://localhost:11434",
      path: "/v1",
      protocol: "openai-chat",
      runtime: "pi",
    });
  });

  it("always targets pi and preserves saved protocol for an empty endpoint when the saved URL is unchanged", () => {
    expect(
      parseByokFullUrl("https://api.example.com/v1/chat/completions", {
        preserveProtocol: "anthropic",
      }),
    ).toMatchObject({
      protocol: "openai-chat",
      runtime: "pi",
    });

    expect(
      parseByokFullUrl("https://gateway.example.com/custom", {
        preserveEmptyEndpointForUrl: "https://gateway.example.com/custom",
        preserveProtocol: "openai-chat",
      }),
    ).toEqual({
      baseUrl: "https://gateway.example.com",
      endpoint: "",
      explicitEndpoint: true,
      origin: "https://gateway.example.com",
      path: "/custom",
      protocol: "openai-chat",
      runtime: "pi",
    });

    expect(
      parseByokFullUrl("https://gw.corp.example/claude", {
        preserveEmptyEndpointForUrl: "https://gw.corp.example/claude",
        preserveProtocol: "anthropic",
      }),
    ).toEqual({
      baseUrl: "https://gw.corp.example",
      endpoint: "",
      explicitEndpoint: true,
      origin: "https://gw.corp.example",
      path: "/claude",
      protocol: "anthropic",
      runtime: "pi",
    });

    expect(
      parseByokFullUrl("https://gw.corp.example/responses-proxy", {
        preserveEmptyEndpointForUrl: "https://gw.corp.example/responses-proxy",
        preserveProtocol: "openai-responses",
      }),
    ).toEqual({
      baseUrl: "https://gw.corp.example",
      endpoint: "",
      explicitEndpoint: true,
      origin: "https://gw.corp.example",
      path: "/responses-proxy",
      protocol: "openai-responses",
      runtime: "pi",
    });
  });

  it("rejects malformed URLs, non-http schemes, credentials, queries, and hashes", () => {
    expect(parseByokFullUrl("")).toBeNull();
    expect(parseByokFullUrl("not-a-url")).toBeNull();
    expect(parseByokFullUrl("ftp://api.example.com/v1")).toBeNull();
    expect(parseByokFullUrl("https://user:pass@api.example.com/v1")).toBeNull();
    expect(parseByokFullUrl("https://api.example.com/v1?beta=1")).toBeNull();
    expect(parseByokFullUrl("https://api.example.com/v1#section")).toBeNull();
    expect(
      parseByokFullUrl("https://api.example.com/v1/chat completions"),
    ).toBeNull();
  });

  it("tracks multi-model BYOK drafts, ordering, and dirty state cleanly", () => {
    const status = {
      byok: {
        base_url: "https://router.example.com",
        configured: true,
        endpoint: "/chat/completions",
        key_saved: true,
        model_id: "openai/gpt-5",
        model_ids: ["openai/gpt-5", "anthropic/claude-sonnet-4-5"],
        path: "/v1",
        protocol: "openai-chat" as const,
      },
      direct_pi: true,
      mode: "byok" as const,
      runtime: "pi" as const,
      runtime_model: "localmodels-byok/openai/gpt-5",
    };

    expect(savedByokModelIds(status.byok)).toEqual([
      "openai/gpt-5",
      "anthropic/claude-sonnet-4-5",
    ]);
    const baseline = initialByokDraft(status);
    expect(baseline.modelId).toBe("");
    expect(baseline.modelIds).toEqual([
      "openai/gpt-5",
      "anthropic/claude-sonnet-4-5",
    ]);
    expect(effectiveByokModelIds(baseline)).toEqual([
      "openai/gpt-5",
      "anthropic/claude-sonnet-4-5",
    ]);
    expect(isByokDraftDirty({ ...baseline, editing: true }, status)).toBe(
      false,
    );
    expect(
      isByokDraftDirty(
        {
          ...baseline,
          editing: true,
          modelIds: ["anthropic/claude-sonnet-4-5", "openai/gpt-5"],
        },
        status,
      ),
    ).toBe(true);
    expect(
      effectiveByokModelIds({
        modelId: " deepseek/r1 ",
        modelIds: ["openai/gpt-5"],
      }),
    ).toEqual(["openai/gpt-5", "deepseek/r1"]);
  });

  it("gates BYOK multi-model UI on daemon version >= 0.84.0", () => {
    expect(supportsByokMultiModelVersion("0.78.0")).toBe(false);
    expect(supportsByokMultiModelVersion("0.83.0")).toBe(false);
    expect(supportsByokMultiModelVersion("0.84.0-rc.1")).toBe(false);
    expect(supportsByokMultiModelVersion("0.84.0")).toBe(true);
    expect(supportsByokMultiModelVersion("0.84.1")).toBe(true);
    expect(supportsByokMultiModelVersion("0.85.0")).toBe(true);
    expect(supportsByokMultiModelVersion("1.0.0")).toBe(true);
    expect(supportsByokMultiModelVersion("dev")).toBe(true);
    expect(supportsByokMultiModelVersion("")).toBe(true);
    expect(supportsByokMultiModelVersion(undefined)).toBe(true);
  });
});
