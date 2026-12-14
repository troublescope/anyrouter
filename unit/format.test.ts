import { expect, it } from "vitest";
import { formatLatency, formatNumber, formatUsd } from "../admin/src/locale";

it("keeps small charges visible and switches latency units at one second", () => {
  expect(formatLatency(999)).toBe("999ms");
  expect(formatLatency(1250)).toBe("1.3s");
  expect(formatNumber(12652)).toBe("12,652");
  expect(formatUsd(125)).toBe("$0.00013");
});
