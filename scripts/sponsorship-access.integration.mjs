import assert from "node:assert/strict";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { getInstallationToken } from "../src/github.ts";
import { readWranglerVars } from "./wrangler-vars.ts";

const vars = readWranglerVars();
const query = `query($org: String!, $cursor: String, $includePrivacy: Boolean!) {
  organization(login: $org) {
    sponsorsActivities(first: 100, after: $cursor, period: ALL, includePrivate: true, actions: [NEW_SPONSORSHIP]) {
      nodes {
        id
        timestamp
        currentPrivacyLevel @include(if: $includePrivacy)
        sponsor { ... on User { login } ... on Organization { login } }
        sponsorsTier { monthlyPriceInDollars isOneTime }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

test("설치 토큰으로 PAT와 동일한 공개·비공개 후원 내역을 조회한다", async () => {
  const { GH_PAT, APP_PRIVATE_KEY } = process.env;
  assert.ok(GH_PAT && APP_PRIVATE_KEY, "인증 정보 누락");

  // 공개 여부는 PAT 표본 확인에만 쓰고 가입 검증에 필요한 필드만 비교한다.
  const expected = await getSponsorships(GH_PAT, { includePrivacy: true });
  const appToken = await getInstallationToken({ ...vars, GITHUB_APP_PRIVATE_KEY: APP_PRIVATE_KEY })
    .catch(() => { throw new Error("설치 토큰 발급 실패"); });
  if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${appToken}`);
  const actual = await getSponsorships(appToken);

  // assert.deepEqual은 실패 시 후원 정보를 로그에 출력한다.
  assert.ok(isDeepStrictEqual(actual, expected), "후원 내역 불일치");
});

async function getSponsorships(token, { includePrivacy = false } = {}) {
  const byId = new Map();
  const privacyLevels = new Set();
  let cursor = null;
  while (true) {
    const variables = { org: vars.GITHUB_ORG, cursor, includePrivacy };
    const response = await fetch("https://api.github.com/graphql", {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    assert.ok(response.ok, `GitHub HTTP ${response.status}`);
    const result = await response.json().catch(() => null);
    const page = result?.data?.organization?.sponsorsActivities;
    assert.ok(!result?.errors?.length && page?.nodes && page.pageInfo, "후원 내역 조회 실패");

    for (const { id, currentPrivacyLevel, ...event } of page.nodes) {
      assert.ok(id && !byId.has(id), "후원 ID 누락 또는 중복");
      assert.ok(event.sponsor?.login, "후원자 누락");
      assert.ok(Number.isFinite(Date.parse(event.timestamp)), "결제 시각 오류");
      assert.ok(Number.isFinite(event.sponsorsTier?.monthlyPriceInDollars), "후원 금액 누락");
      assert.ok(typeof event.sponsorsTier.isOneTime === "boolean", "후원 유형 누락");
      privacyLevels.add(currentPrivacyLevel);
      byId.set(id, event);
    }

    const { hasNextPage, endCursor } = page.pageInfo;
    if (hasNextPage === false) break;
    assert.ok(hasNextPage && endCursor && endCursor !== cursor, "다음 페이지 조회 실패");
    cursor = endCursor;
  }

  if (includePrivacy) {
    assert.ok(privacyLevels.has("PUBLIC") && privacyLevels.has("PRIVATE"), "공개·비공개 표본 부족");
  }
  return byId;
}
