import assert from "node:assert/strict";
import test from "node:test";
import { checkSponsorship, getInstallationToken } from "../src/github.ts";
import { readWranglerVars } from "./wrangler-vars.ts";

const vars = readWranglerVars();
const { GH_PAT, APP_PRIVATE_KEY } = process.env;

test("설치 토큰과 PAT로 개인별 후원 내역이 동일하게 조회된다", async (t) => {
  assert.ok(GH_PAT && APP_PRIVATE_KEY, "인증 정보 누락");
  const { PUBLIC, PRIVATE } = await findSponsors();
  const appToken = await getInstallationToken({ ...vars, GITHUB_APP_PRIVATE_KEY: APP_PRIVATE_KEY })
    .catch(() => { throw new Error("설치 토큰 발급 실패"); });
  assert.ok(typeof appToken === "string" && !/\s/.test(appToken), "설치 토큰 형식 오류");
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${appToken}`);

  for (const [label, login] of [["공개", PUBLIC], ["비공개", PRIVATE]]) {
    await t.test(`${label} 후원자`, async () => {
      assert.ok(login, `[PAT] 비교 가능한 ${label} 개인 후원자 없음`);
      const expected = await lookup(login, GH_PAT, "PAT");
      const actual = await lookup(login, appToken, "APP");

      // 실제 후원 내역이 실패 로그에 노출되지 않도록 일치 여부만 검사한다.
      assert.ok(actual.length === expected.length, "후원 건수 불일치");
      console.log(`[PASS] ${label} 후원 여부 및 건수 일치`);
      for (const [field, name] of [
        ["createdAt", "후원 일시"],
        ["amount", "후원 금액"],
        ["isOneTimePayment", "후원 유형"],
      ]) {
        assert.ok(expected.every((record, i) => record[field] === actual[i][field]), `${name} 불일치`);
        console.log(`[PASS] ${label} ${name} 일치`);
      }
    });
  }
});

// PAT에서 서로 다른 개인 계정을 하나씩 찾으면 더 이상 표본을 조회하지 않는다.
async function findSponsors() {
  const query = `query($org: String!, $cursor: String) {
    organization(login: $org) {
      sponsorsActivities(first: 100, after: $cursor, period: ALL, includePrivate: true, actions: [NEW_SPONSORSHIP]) {
        nodes { currentPrivacyLevel sponsor { ... on User { login } } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }`;
  const samples = { PUBLIC: new Set(), PRIVATE: new Set() };
  let cursor = null;
  while (true) {
    const response = await fetch("https://api.github.com/graphql", {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${GH_PAT}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables: { org: vars.GITHUB_ORG, cursor } }),
    }).catch(() => {
      // 잘못된 인증 헤더가 포함될 수 있는 fetch 오류를 그대로 출력하지 않는다.
      throw new Error("[PAT] 표본 요청 실패");
    });
    assert.ok(response.ok, `[PAT] 표본 조회 실패 (HTTP ${response.status})`);
    const result = await response.json().catch(() => null);
    const page = result?.data?.organization?.sponsorsActivities;
    assert.ok(!result?.errors?.length && page?.nodes && page.pageInfo, "[PAT] 표본 조회 실패");

    for (const node of page.nodes) {
      const login = node?.sponsor?.login?.toLowerCase();
      const level = node?.currentPrivacyLevel;
      if (!login || !["PUBLIC", "PRIVATE"].includes(level)) continue;
      samples[level].add(login);
      const other = level === "PUBLIC" ? "PRIVATE" : "PUBLIC";
      for (const candidate of samples[other]) {
        if (candidate !== login) return { [level]: login, [other]: candidate };
      }
    }
    const { hasNextPage, endCursor } = page.pageInfo;
    if (!hasNextPage) {
      const [PUBLIC] = samples.PUBLIC;
      const [PRIVATE] = samples.PRIVATE;
      return { PUBLIC, PRIVATE: PRIVATE !== PUBLIC ? PRIVATE : undefined };
    }
    assert.ok(endCursor && endCursor !== cursor, "[PAT] 다음 페이지 조회 실패");
    cursor = endCursor;
  }
}

async function lookup(login, token, source) {
  const { sponsored, records } = await checkSponsorship(login, vars.GITHUB_ORG, token)
    .catch(() => { throw new Error(`[${source}] 후원 조회 실패`); });
  assert.ok(sponsored && records.length > 0, `[${source}] 후원 내역 없음`);
  assert.ok(records.every(r => r.amount > 0 && Number.isFinite(Date.parse(r.createdAt))), `[${source}] 결제 정보 누락`);
  return records.sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt) ||
    a.amount - b.amount ||
    Number(a.isOneTimePayment) - Number(b.isOneTimePayment)
  );
}
