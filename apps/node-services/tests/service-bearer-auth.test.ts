import { describe, expect, it } from "vitest";

import { hasBearerToken } from "../src/service-bearer-auth.js";

interface BearerAuthCase {
  readonly name: string;
  readonly header: string | undefined;
  readonly expectedToken: string;
  readonly want: boolean;
}

describe("hasBearerToken", () => {
  const cases: readonly BearerAuthCase[] = [
    {
      name: "fails closed when expected token is empty and header is blank bearer",
      header: "Bearer ",
      expectedToken: "",
      want: false,
    },
    {
      name: "fails closed when expected token is empty and header carries a token",
      header: "Bearer x",
      expectedToken: "",
      want: false,
    },
    {
      name: "fails closed when expected token and header are both empty",
      header: "",
      expectedToken: "",
      want: false,
    },
    {
      name: "fails closed when expected token is empty and header is undefined",
      header: undefined,
      expectedToken: "",
      want: false,
    },
    {
      name: "accepts exact Bearer scheme and matching token",
      header: "Bearer service-secret-token",
      expectedToken: "service-secret-token",
      want: true,
    },
    {
      name: "accepts lowercase bearer scheme",
      header: "bearer service-secret-token",
      expectedToken: "service-secret-token",
      want: true,
    },
    {
      name: "accepts mixed-case Bearer scheme",
      header: "BeArEr service-secret-token",
      expectedToken: "service-secret-token",
      want: true,
    },
    {
      name: "accepts matching multi-byte Unicode token",
      header: "Bearer caf\u00e9-token",
      expectedToken: "caf\u00e9-token",
      want: true,
    },
    {
      name: "rejects extra trailing text after valid token",
      header: "Bearer service-secret-token extra",
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects trailing whitespace after valid token",
      header: "Bearer service-secret-token ",
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects extra leading text before Bearer scheme",
      header: "prefix Bearer service-secret-token",
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects leading whitespace before Bearer scheme",
      header: " Bearer service-secret-token",
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects multiple space-separated tokens",
      header: "Bearer service-secret-token second-token",
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects comma-chained Bearer headers",
      header: "Bearer service-secret-token, Bearer other",
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects double space between Bearer and token",
      header: "Bearer  service-secret-token",
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects Bearer prefix with missing token",
      header: "Bearer ",
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects bare Bearer without space or token",
      header: "Bearer",
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects empty header",
      header: "",
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects undefined header",
      header: undefined,
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects Basic auth scheme",
      header: "Basic c2VydmljZS1zZWNyZXQtdG9rZW4=",
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects non-Bearer Token scheme",
      header: "Token service-secret-token",
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects wrong token of identical length",
      header: "Bearer service-secret-tokeX",
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects shorter wrong token",
      header: "Bearer short",
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects longer wrong token",
      header: "Bearer service-secret-token-extended",
      expectedToken: "service-secret-token",
      want: false,
    },
    {
      name: "rejects multi-byte Unicode string with same JS length as ASCII token",
      header: "Bearer a\u00e9c",
      expectedToken: "abc",
      want: false,
    },
  ];

  it.each(cases)("$name", ({ header, expectedToken, want }) => {
    expect(hasBearerToken(header, expectedToken)).toBe(want);
  });
});
