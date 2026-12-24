interface Tier {
  monthly_price_in_dollars: number;
  is_one_time: boolean;
}

/** GitHub Sponsors 웹훅의 `sponsorship` 이벤트 중 알림에 쓰는 필드 */
export interface SponsorshipEvent {
  action: string;
  sponsorship: {
    privacy_level: string;
    sponsor: { login: string; html_url: string } | null;
    tier: Tier;
  };
  changes?: { tier?: { from: Tier } };
  effective_date?: string;
}

/** `X-Hub-Signature-256` 헤더(`sha256=<hex>`)로 GitHub이 보낸 요청인지 확인한다. */
export async function verifyGitHubSignature(secret: string, signature: string, body: string): Promise<boolean> {
  const hex = signature.match(/^sha256=([0-9a-f]{64})$/)?.[1];
  if (!hex) return false;

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "verify",
  ]);
  const bytes = Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));
  return crypto.subtle.verify("HMAC", key, bytes, encoder.encode(body));
}

/** 운영진 채널에 올릴 문장. 금액과 상관없는 이벤트(공개 여부 변경 등)는 null. */
export function buildSponsorshipMessage(event: SponsorshipEvent): string | null {
  const { sponsor, tier, privacy_level } = event.sponsorship;
  const name = sponsor ? `[${sponsor.login}](<${sponsor.html_url}>) 님` : "알 수 없는 후원자";
  // 운영진이 채널 밖에서 언급하지 않도록 비공개 후원임을 표시한다
  const who = privacy_level === "public" ? name : `${name} (비공개)`;
  const amount = `$${tier.monthly_price_in_dollars}`;
  const from = `$${event.changes?.tier?.from.monthly_price_in_dollars}`;
  const date = event.effective_date?.slice(0, 10);

  switch (event.action) {
    case "created":
      return tier.is_one_time ? `💜 ${who}: ${amount} 일시 후원` : `💜 ${who}: 월 ${amount} 정기 후원 시작`;
    case "tier_changed":
      return `💜 ${who}: 정기 후원 금액 변경 (월 ${from} → ${amount})`;
    case "pending_tier_change":
      return `💜 ${who}: ${date}부터 정기 후원 금액 변경 예정 (월 ${from} → ${amount})`;
    case "pending_cancellation":
      return `💜 ${who}: 월 ${amount} 정기 후원 ${date} 종료 예정`;
    case "cancelled":
      return `💜 ${who}: 월 ${amount} 정기 후원 종료`;
    default:
      return null;
  }
}
