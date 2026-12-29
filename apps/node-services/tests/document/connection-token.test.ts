import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import { verifyConnectionToken } from "../../src/document/connection-token.js";

// Signed by TeamHub's signConnectionToken; pinned by
// apps/teamhub/internal/document/connection_token_test.go. Both must change
// together.
const vectorKey = "document-connection-token-test-key";
const vectorToken =
  "eyJzZXNzaW9uX2lkIjoiZG9jdW1lbnRfc2Vzc2lvbl92ZWN0b3IiLCJkb2N1bWVudF9pZCI6ImRvY3VtZW50X3ZlY3RvciIsImFjdG9yX2lkIjoiYWN0b3JfdmVjdG9yIiwibW9kZSI6IndyaXRlIiwiZXhwaXJlc19hdCI6NDEwMjQ0NDgwMDAwMCwicGVybWlzc2lvbl9jb3VudCI6N30.bWzP4gLTKXLX-KgEMbPeDX_gL_shSBYlN01DUvdBF5Y";

const validClaims = {
  session_id: "document_session_valid",
  document_id: "document_valid",
  actor_id: "actor_valid",
  mode: "write",
  expires_at: 4102444800000,
  permission_count: 1,
} as const;

function signTestToken(claims: unknown, key = vectorKey): string {
  const encodedPayload = Buffer.from(JSON.stringify(claims), "utf8").toString(
    "base64url",
  );
  const signature = createHmac("sha256", key)
    .update(encodedPayload)
    .digest("base64url");
  return `${encodedPayload}.${signature}`;
}

interface InvalidClaimCase {
  readonly name: string;
  readonly claims: unknown;
}

describe("Document connection token", () => {
  it("verifies the token TeamHub signs", () => {
    expect(verifyConnectionToken(vectorKey, vectorToken, 0)).toEqual({
      sessionId: "document_session_vector",
      documentId: "document_vector",
      actorId: "actor_vector",
      mode: "write",
      expiresAt: 4102444800000,
      permissionCount: 7,
    });
  });

  it("refuses another key, a changed claim and an expired token", () => {
    expect(() => verifyConnectionToken("another key", vectorToken, 0)).toThrow(
      "Document authentication is invalid",
    );
    const [payload, signature] = vectorToken.split(".") as [string, string];
    const claims = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const raised = Buffer.from(
      JSON.stringify({ ...claims, permission_count: 8 }),
    ).toString("base64url");
    expect(() =>
      verifyConnectionToken(vectorKey, `${raised}.${signature}`, 0),
    ).toThrow("Document authentication is invalid");
    expect(() =>
      verifyConnectionToken(vectorKey, vectorToken, 4102444800000),
    ).toThrow("Document connection token has expired");
  });

  it("accepts boundary-valid read claims with zero permissions and 64-char actor_id", () => {
    const maxActorId = "a".repeat(64);
    const token = signTestToken({
      ...validClaims,
      actor_id: maxActorId,
      mode: "read",
      permission_count: 0,
    });
    expect(verifyConnectionToken(vectorKey, token, 0)).toEqual({
      sessionId: validClaims.session_id,
      documentId: validClaims.document_id,
      actorId: maxActorId,
      mode: "read",
      expiresAt: validClaims.expires_at,
      permissionCount: 0,
    });
  });

  const invalidClaimCases: readonly InvalidClaimCase[] = [
    {
      name: "invalid mode outside read/write",
      claims: { ...validClaims, mode: "admin" },
    },
    {
      name: "negative permission_count",
      claims: { ...validClaims, permission_count: -1 },
    },
    {
      name: "non-integer permission_count",
      claims: { ...validClaims, permission_count: 1.5 },
    },
    {
      name: "path-traversal document_id",
      claims: { ...validClaims, document_id: "../etc/passwd" },
    },
    {
      name: "65-character actor_id exceeding identifier max length",
      claims: { ...validClaims, actor_id: "a".repeat(65) },
    },
    {
      name: "leading-underscore session_id violating identifier pattern",
      claims: { ...validClaims, session_id: "_invalid" },
    },
    {
      name: "non-integer numeric expires_at",
      claims: { ...validClaims, expires_at: 1700000000.5 },
    },
    {
      name: "string expires_at",
      claims: { ...validClaims, expires_at: "4102444800000" },
    },
    {
      name: "null JSON payload",
      claims: null,
    },
    {
      name: "primitive JSON payload",
      claims: "not-an-object",
    },
  ];

  it.each(invalidClaimCases)(
    "refuses validly signed token with $name",
    ({ claims }) => {
      const token = signTestToken(claims);
      expect(() => verifyConnectionToken(vectorKey, token, 0)).toThrow(
        "Document authentication is invalid",
      );
    },
  );

  it("refuses malformed token structures even when parts look signed", () => {
    const nonJsonPayload = Buffer.from("{not-json", "utf8").toString(
      "base64url",
    );
    const nonJsonSignature = createHmac("sha256", vectorKey)
      .update(nonJsonPayload)
      .digest("base64url");

    for (const malformed of [
      "a.b.c",
      `${vectorToken}.extra`,
      ".leading-dot",
      "no-separator-at-all",
      `${nonJsonPayload}.${nonJsonSignature}`,
    ]) {
      expect(() => verifyConnectionToken(vectorKey, malformed, 0)).toThrow(
        "Document authentication is invalid",
      );
    }
  });
});
