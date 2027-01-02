import assert from "node:assert/strict";
import test from "node:test";
import { checkSponsorship, getInstallationToken } from "../src/github.ts";
import { readWranglerVars } from "./wrangler-vars.ts";

const vars = readWranglerVars();
const { GH_PAT, APP_PRIVATE_KEY } = process.env;

test("설치 토큰과 PAT로 개인별 후원 내역이 동일하게 조회된다", async (t) => {
  assert.ok(GH_PAT && APP_PRIVATE_KEY, "인증 정보 누락");
  const baseline = await readEvents(GH_PAT, "PAT");
  const { PUBLIC, PRIVATE } = findSponsors(baseline);
  const appToken = await getInstallationToken({ ...vars, GITHUB_APP_PRIVATE_KEY: APP_PRIVATE_KEY })
    .catch(() => { throw new Error("설치 토큰 발급 실패"); });
  assert.ok(typeof appToken === "string" && !/\s/.test(appToken), "설치 토큰 형식 오류");
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${appToken}`);

  const appEvents = await readEvents(appToken, "APP");
  const publicEvents = await readEvents(appToken, "APP public-only", false);

  for (const [label, login] of [["공개", PUBLIC], ["비공개", PRIVATE]]) {
    await t.test(`${label} 후원자`, async () => {
      assert.ok(login, `[PAT] 비교 가능한 ${label} 개인 후원자 없음`);
      const target = baseline.find(event => userLogin(event) === login &&
        event.currentPrivacyLevel === (label === "공개" ? "PUBLIC" : "PRIVATE"));
      diagnose(appEvents, target, "APP");
      if (label === "공개") diagnose(publicEvents, target, "APP public-only");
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

function userLogin(event) {
  return event?.sponsor?.__typename === "User" ? event.sponsor.login?.toLowerCase() : undefined;
}

function findSponsors(events) {
  const users = events.filter(userLogin);
  const publicUsers = users.filter(event => event.currentPrivacyLevel === "PUBLIC").map(userLogin);
  const privateUsers = users.filter(event => event.currentPrivacyLevel === "PRIVATE").map(userLogin);
  const hasPrivate = events.some(event => event.currentPrivacyLevel === "PRIVATE");
  const unknownPrivacy = events.some(event => !event.currentPrivacyLevel);
  console.log(`[PAT] privateEvent=${hasPrivate} privateUser=${!!privateUsers.length} unknownPrivacy=${unknownPrivacy}`);
  for (const PUBLIC of publicUsers) {
    const PRIVATE = privateUsers.find(login => login !== PUBLIC);
    if (PRIVATE) return { PUBLIC, PRIVATE };
  }
  return { PUBLIC: publicUsers[0], PRIVATE: publicUsers.length ? undefined : privateUsers[0] };
}

// 응답 원문과 식별자는 출력하지 않고 동일 이벤트의 필드 접근 여부만 확인한다.
function diagnose(events, target, source) {
  const match = events.find(event => event.id === target.id);
  const sameLogin = userLogin(match) === userLogin(target);
  console.log(`[${source}] targetEvent=${!!match} loginMatch=${sameLogin} targetTier=${!!match?.sponsorsTier}`);
}

async function readEvents(token, source, includePrivate = true) {
  const query = `query($org: String!, $cursor: String, $includePrivate: Boolean!) {
    organization(login: $org) {
      sponsorsActivities(first: 100, after: $cursor, period: ALL, includePrivate: $includePrivate, actions: [NEW_SPONSORSHIP]) {
        nodes {
          id currentPrivacyLevel
          sponsor { __typename ... on User { login } }
          sponsorsTier { isOneTime }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }`;
  const events = [];
  let cursor = null;
  while (true) {
    const response = await fetch("https://api.github.com/graphql", {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables: { org: vars.GITHUB_ORG, cursor, includePrivate } }),
    }).catch(() => {
      // 잘못된 인증 헤더가 포함될 수 있는 fetch 오류를 그대로 출력하지 않는다.
      throw new Error(`[${source}] 표본 요청 실패`);
    });
    assert.ok(response.ok, `[${source}] 표본 조회 실패 (HTTP ${response.status})`);
    const result = await response.json().catch(() => null);
    assert.ok(result && !result.errors?.length, `[${source}] GraphQL 조회 실패`);
    const org = result.data?.organization;
    const page = org?.sponsorsActivities;
    assert.ok(org, `[${source}] 조직 정보 없음`);
    assert.ok(Array.isArray(page?.nodes) && page.pageInfo, `[${source}] 후원 목록 필드 없음`);
    events.push(...page.nodes.filter(Boolean));
    const { hasNextPage, endCursor } = page.pageInfo;
    if (!hasNextPage) break;
    assert.ok(endCursor && endCursor !== cursor, `[${source}] 다음 페이지 조회 실패`);
    cursor = endCursor;
  }
  console.log(`[${source}] events=${!!events.length} user=${events.some(userLogin)} tier=${events.some(e => e.sponsorsTier)}`);
  return events;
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
