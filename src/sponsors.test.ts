import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SponsorshipEvent } from "./sponsors.js";
import { buildSponsorshipMessage, verifyGitHubSignature } from "./sponsors.js";

const SPONSOR = "[monalisa](<https://github.com/monalisa>) 님";

function event(
  overrides: Partial<SponsorshipEvent> = {},
  sponsorship: Partial<SponsorshipEvent["sponsorship"]> = {},
): SponsorshipEvent {
  return {
    action: "created",
    sponsorship: {
      privacy_level: "public",
      sponsor: { login: "monalisa", html_url: "https://github.com/monalisa" },
      tier: { monthly_price_in_dollars: 5, is_one_time: false },
      ...sponsorship,
    },
    ...overrides,
  };
}

const changes = { tier: { from: { monthly_price_in_dollars: 10, is_one_time: false } } };
const effective_date = "2027-01-08T00:00:00+00:00";

describe("buildSponsorshipMessage", () => {
  it.each([
    ["created", {}, `💜 ${SPONSOR}: 월 $5 정기 후원 시작`],
    ["tier_changed", { changes }, `💜 ${SPONSOR}: 정기 후원 금액 변경 (월 $10 → $5)`],
    [
      "pending_tier_change",
      { changes, effective_date },
      `💜 ${SPONSOR}: 2027-01-08부터 정기 후원 금액 변경 예정 (월 $10 → $5)`,
    ],
    ["pending_cancellation", { effective_date }, `💜 ${SPONSOR}: 월 $5 정기 후원 2027-01-08 종료 예정`],
    ["cancelled", {}, `💜 ${SPONSOR}: 월 $5 정기 후원 종료`],
  ])("describes a %s event", (action, extra, expected) => {
    expect(buildSponsorshipMessage(event({ action, ...extra }))).toBe(expected);
  });

  it("describes a one-time sponsorship", () => {
    const tier = { monthly_price_in_dollars: 5, is_one_time: true };

    expect(buildSponsorshipMessage(event({}, { tier }))).toBe(`💜 ${SPONSOR}: $5 일시 후원`);
  });

  it.each([
    ["private", { privacy_level: "private" }, `${SPONSOR} (비공개)`],
    ["deleted", { sponsor: null }, "알 수 없는 후원자"],
  ])("labels a %s sponsor", (_, sponsorship, who) => {
    expect(buildSponsorshipMessage(event({}, sponsorship))).toBe(`💜 ${who}: 월 $5 정기 후원 시작`);
  });

  it("ignores events that do not affect the amount", () => {
    expect(buildSponsorshipMessage(event({ action: "edited" }))).toBeNull();
  });
});

describe("verifyGitHubSignature", () => {
  const body = '{"action":"created"}';
  const sign = (secret: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

  it("accepts a body signed with the secret", async () => {
    expect(await verifyGitHubSignature("secret", sign("secret"), body)).toBe(true);
  });

  it.each([
    ["another secret", sign("other"), body],
    ["a changed body", sign("secret"), '{"action":"cancelled"}'],
    ["no signature", "", body],
  ])("rejects %s", async (_, signature, received) => {
    expect(await verifyGitHubSignature("secret", signature, received)).toBe(false);
  });
});
