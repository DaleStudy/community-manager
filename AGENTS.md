## Code Review Rules

- `src/`의 Worker 코드에서 `nodejs_compat`이 지원하지 않는 Node.js API(`fs`, `child_process` 등)를 쓰면 지적한다. `src/`의 테스트도 workerd에서 실행되므로 같은 기준을 따른다. Node에서 실행되는 `scripts/`만 대상이 아니다.
- cron을 추가하거나 바꾸면 `wrangler.jsonc`의 `triggers.crons`와 `src/index.ts`의 `scheduled` 분기가 함께 바뀌어야 한다. 분기에 없는 cron은 `else`로 빠져 가입 처리가 실행된다.
- Discord에 올리는 긴 텍스트는 2000자 제한을 넘지 않도록 `splitForDiscord`를 거쳐야 한다.
- 역할 멘션은 스레드 시작 메시지에서 한 번만 한다. 분할 메시지나 반복문 안에서 역할을 멘션하면 지적한다.
- GitHub 팀 초대나 Discord 역할 부여 경로에서 후원 확인을 건너뛸 수 있는 변경은 심각한 문제로 지적한다.
- 새 로직에는 대응하는 테스트가 있어야 한다.

## 관련 문서

- [Cloudflare Workers Docs](https://developers.cloudflare.com/workers/)
- [GitHub Apps API](https://docs.github.com/en/apps)
- [GitHub GraphQL API](https://docs.github.com/en/graphql)
- [Web Crypto API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Crypto_API)
