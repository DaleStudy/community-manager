import assert from "node:assert/strict";
import test from "node:test";
import { checkSponsorship, getInstallationToken } from "../src/github.ts";
import { readWranglerVars } from "./wrangler-vars.ts";

const vars = readWranglerVars();
const { GH_PAT, APP_PRIVATE_KEY, PUBLIC_SPONSOR_LOGIN, PRIVATE_SPONSOR_LOGIN } = process.env;

test("설치 토큰과 PAT로 개인별 후원 내역이 동일하게 조회된다", async (t) => {
  assert.ok(GH_PAT && APP_PRIVATE_KEY, "인증 정보 누락");
  // 공개 여부를 미리 확인한 서로 다른 두 계정을 사용한다.
  const publicLogin = PUBLIC_SPONSOR_LOGIN?.trim();
  const privateLogin = PRIVATE_SPONSOR_LOGIN?.trim();
  assert.ok(publicLogin && privateLogin, "후원자 계정 설정 누락");
  assert.ok(publicLogin.toLowerCase() !== privateLogin.toLowerCase(), "후원자 계정 중복");

  const appToken = await getInstallationToken({ ...vars, GITHUB_APP_PRIVATE_KEY: APP_PRIVATE_KEY })
    .catch(() => { throw new Error("설치 토큰 발급 실패"); });
  if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${appToken}`);

  for (const [label, login] of [["공개", publicLogin], ["비공개", privateLogin]]) {
    await t.test(`${label} 후원자`, async () => {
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
