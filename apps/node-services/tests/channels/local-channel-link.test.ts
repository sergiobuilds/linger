import { createJsonLogger } from "@linger/service-kit/node";
import { describe, expect, it } from "vitest";

import {
  LocalChannelPairings,
  type ChannelExchange,
} from "../../src/channels/local-channel.js";

const provider = "plugin.example.inbox";
const pairingTarget = {
  computer_id: "pc-1",
  owner_actor_id: "actor-1",
  tenant_id: "tenant-1",
  fingerprint: "a".repeat(64),
};

function createRecordingLogger() {
  const entries: Array<Record<string, unknown>> = [];
  const logger = createJsonLogger({
    service: "channels-link-test",
    write: (line) => {
      entries.push(JSON.parse(line) as Record<string, unknown>);
    },
  });
  return { entries, logger };
}

interface RejectedLinkCase {
  readonly name: string;
  readonly value: string | undefined;
}

const rejectedLinks: readonly RejectedLinkCase[] = [
  { name: "javascript: scheme", value: "javascript:alert(1)" },
  {
    name: "data: HTML payload",
    value: "data:text/html,<script>alert(1)</script>",
  },
  { name: "file: scheme", value: "file:///etc/passwd" },
  { name: "vbscript: scheme", value: "vbscript:msgbox(1)" },
  { name: "plaintext http: scheme", value: "http://auth.example.com/start" },
  { name: "malformed URL", value: "not a valid url" },
  { name: "empty string", value: "" },
  { name: "undefined link", value: undefined },
  {
    name: "https URL with embedded credentials",
    value: "https://user:pass@auth.example.com/start",
  },
  {
    name: "localhost https URL",
    value: "https://localhost/start",
  },
  {
    name: "internal domain https URL",
    value: "https://auth.internal/start",
  },
  {
    name: "IPv4 literal https URL",
    value: "https://127.0.0.1/start",
  },
];

describe("LocalChannelPairings authorization link guard", () => {
  it.each(rejectedLinks)(
    "rejects $name in url pairing challenges",
    async ({ value }) => {
      const { entries, logger } = createRecordingLogger();
      const exchange: ChannelExchange = async () => ({
        state: "waiting",
        challenge: { type: "url", value },
      });
      const pairings = new LocalChannelPairings(exchange, logger);

      const result = await pairings.start(provider, pairingTarget);

      expect(result).toMatchObject({
        provider,
        status: "failed",
        errorCode: "CHANNEL_PAIRING_FAILED",
      });
      expect(await pairings.poll(result!.pairingId)).toBeUndefined();
      expect(entries).toContainEqual(
        expect.objectContaining({
          event: "channels.plugin_request_failed",
          error: "Error: Invalid authorization link",
        }),
      );
    },
  );

  it.each(rejectedLinks)(
    "rejects $name in view link components",
    async ({ value }) => {
      const { entries, logger } = createRecordingLogger();
      const exchange: ChannelExchange = async () => ({
        state: "waiting",
        challenge: {
          type: "view",
          components: [{ type: "link", label: "Authorize", value }],
        },
      });
      const pairings = new LocalChannelPairings(exchange, logger);

      const result = await pairings.start(provider, pairingTarget);

      expect(result).toMatchObject({
        provider,
        status: "failed",
        errorCode: "CHANNEL_PAIRING_FAILED",
      });
      expect(await pairings.poll(result!.pairingId)).toBeUndefined();
      expect(entries).toContainEqual(
        expect.objectContaining({
          event: "channels.plugin_request_failed",
          error: "Error: Invalid authorization link",
        }),
      );
    },
  );

  it("accepts external https URLs in url pairing challenges and normalizes href", async () => {
    const { entries, logger } = createRecordingLogger();
    const exchange: ChannelExchange = async () => ({
      state: "waiting",
      challenge: {
        type: "url",
        value: "https://login.example.com/oauth/authorize?state=abc",
      },
    });
    const pairings = new LocalChannelPairings(exchange, logger);

    const result = await pairings.start(provider, pairingTarget);

    expect(result).toMatchObject({
      provider,
      status: "waiting_browser",
      challenge: {
        type: "url",
        value: "https://login.example.com/oauth/authorize?state=abc",
      },
    });
    expect(entries).toEqual([]);
  });

  it("accepts external https URLs in view link components", async () => {
    const { entries, logger } = createRecordingLogger();
    const challenge = {
      type: "view",
      components: [
        {
          type: "link",
          label: "Sign in",
          value: "https://auth.example.org/device?code=1234",
        },
      ],
    } satisfies NonNullable<Awaited<ReturnType<ChannelExchange>>["challenge"]>;
    const exchange: ChannelExchange = async () => ({
      state: "waiting",
      challenge,
    });
    const pairings = new LocalChannelPairings(exchange, logger);

    const result = await pairings.start(provider, pairingTarget);

    expect(result).toMatchObject({
      provider,
      status: "waiting",
      challenge,
    });
    expect(entries).toEqual([]);
  });
});
