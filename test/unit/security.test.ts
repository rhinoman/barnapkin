import { describe, expect, it } from "vitest";
import { isAllowedOrigin, isAllowedRequest, isLoopbackHost } from "../../src/server/security.js";

describe("isLoopbackHost", () => {
  it.each(["localhost:6275", "127.0.0.1:6275", "[::1]:6275", "localhost", "localhost:5173"])("allows %s", (host) => {
    expect(isLoopbackHost(host)).toBe(true);
  });

  it.each([undefined, "", "evil.example:6275", "127.0.0.1.evil.example", "localhost.evil.example", "[not a host"])(
    "rejects %s",
    (host) => {
      expect(isLoopbackHost(host)).toBe(false);
    },
  );
});

describe("isAllowedOrigin", () => {
  it("allows requests without an Origin (non-browser clients)", () => {
    expect(isAllowedOrigin(undefined)).toBe(true);
  });

  it.each(["http://localhost:5173", "http://127.0.0.1:6275", "http://[::1]:6275"])("allows %s", (origin) => {
    expect(isAllowedOrigin(origin)).toBe(true);
  });

  it.each(["null", "https://evil.example", "file://", "chrome-extension://abc"])("rejects %s", (origin) => {
    expect(isAllowedOrigin(origin)).toBe(false);
  });
});

describe("isAllowedRequest", () => {
  it("needs both a loopback Host and an allowed Origin", () => {
    expect(isAllowedRequest({ host: "127.0.0.1:6275", origin: "http://127.0.0.1:6275" })).toBe(true);
    expect(isAllowedRequest({ host: "evil.example", origin: "http://127.0.0.1:6275" })).toBe(false);
    expect(isAllowedRequest({ host: "127.0.0.1:6275", origin: "https://evil.example" })).toBe(false);
  });
});
