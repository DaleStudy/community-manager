import { describe, expect, it } from "vitest";
import { buildGratitudeThreadName } from "./gratitude.js";

describe("buildGratitudeThreadName", () => {
  it("cron 발화 시각(23:00 UTC)의 한국 날짜와 요일로 짓는다", () => {
    expect(buildGratitudeThreadName(Date.parse("2026-11-29T23:00:00Z"))).toBe("2026년 11월 30일 월요일");
  });

  it("한국 자정을 기준으로 날짜가 바뀐다", () => {
    expect(buildGratitudeThreadName(Date.parse("2026-11-29T14:59:59Z"))).toBe("2026년 11월 29일 일요일");
    expect(buildGratitudeThreadName(Date.parse("2026-11-29T15:00:00Z"))).toBe("2026년 11월 30일 월요일");
  });
});
