import { describe, expect, it } from "vitest";
import { redact } from "../src/redact";

describe("redact", () => {
  it("masks bearer tokens and authorization values", () => {
    expect(redact("Authorization: Bearer abc.def-123")).toBe("Authorization: Bearer [REDACTED]");
    expect(redact("failed with Bearer sk-live-12345678")).not.toContain("sk-live");
  });

  it("masks known provider key formats", () => {
    expect(redact("key sk-proj-abcdefghijklmnop rejected")).toBe("key [REDACTED] rejected");
    expect(redact(`router ${"ar_" + "ab".repeat(32)} ok`)).toBe("router [REDACTED] ok");
    expect(redact("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart ok")).toBe("jwt [REDACTED] ok");
    expect(redact("goog AIzaSyD1234567890abcdefghi")).toBe("goog [REDACTED]");
  });

  it("masks assignment-style and JSON secrets", () => {
    expect(redact("x-api-key: supersecretvalue")).toBe("x-api-key: [REDACTED]");
    expect(redact("https://x.test/?api_key=supersecret&ok=1")).toBe("https://x.test/?api_key=[REDACTED]&ok=1");
    expect(redact('{"client_secret":"shhh-do-not-log"}')).toBe('{"client_secret":"[REDACTED]"}');
    expect(redact("password=hunter2 unchanged")).toBe("password=[REDACTED] unchanged");
  });

  it("masks exact configured secret values of any format", () => {
    const vendorKey = "my-custom-vendor-key-12345";
    expect(redact(`upstream echoed ${vendorKey} back`, [vendorKey])).toBe("upstream echoed [REDACTED] back");
    expect(redact("tiny", ["ab"])).toBe("tiny");
  });

  it("masks emails but leaves ordinary error text alone", () => {
    expect(redact("contact admin@example.com for help")).toBe("contact [REDACTED_EMAIL] for help");
    expect(redact("invalid token format in request body")).toBe("invalid token format in request body");
    expect(redact("upstream returned 502 after 3 retries")).toBe("upstream returned 502 after 3 retries");
  });
});
