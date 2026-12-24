# Community Manager Bot

Discord slash command `/verify <github_username>` → GitHub 후원 확인 → GitHub 팀 초대 + Discord 역할 부여

리트코드 스터디 운영 자동화 프로세스를 위한 Discord 봇입니다.

## 개요

DaleStudy 커뮤니티 운영을 자동화하는 Cloudflare Worker 기반 Discord 봇입니다. 하나의 Worker가 일곱 가지 작업을 처리합니다.

1. **`/verify` 슬래시 명령**: 사용자의 GitHub 후원 여부를 확인해, 후원자인 경우 GitHub 조직 팀에 초대하고 Discord 역할(Role)을 부여합니다.
2. **리트코드 스터디 가입 처리** (cron, 20분 주기): 스터디 신청 포럼에 올라온 글을 폴링해 위 검증 로직을 자동 적용합니다.
3. **블로그 발행 체크** (cron, 매주 월요일 09:00 KST): `blog` 역할 대상자가 이번 주 블로그를 발행(블로그글-공유 포럼에 게시글 작성)했는지 확인해 리포트와 새 주 시작 안내를 올립니다. 다음 날(화요일 09:00 KST)에는 베스트 글 선정용 순위표를 운영진 채널에 게시합니다.
4. **달레UI 주간 업데이트** (cron, 매주 토요일 08:00 KST): 디자인시스템 팀의 주간 회의(09:30) 전에 GitHub(이슈·PR·코멘트·프로젝트 보드)과 Discord 활동을 취합해 개인 업데이트 스레드를 만들고 멤버별 요약을 게시합니다. 요약 작성은 Claude API가 맡습니다.
5. **리트코드 모범 리뷰 칭찬** (cron, 매주 월요일 09:00 KST): 방금 끝난 주차의 풀이 PR에 오간 코드 리뷰를 집계해, 리뷰를 잘한 멤버와 모범 리뷰를 소개하는 스레드를 스터디 채널에 게시합니다. 집계는 코드가, 모범 리뷰 선정과 문장은 Claude API가 맡습니다.
6. **감사일기 스레드** (cron, 매일 08:00 KST): 감사일기 채널에 그날 날짜(`2026년 11월 30일 월요일`)로 스레드를 엽니다.
7. **후원 알림** (GitHub Sponsors 웹훅): 새 후원, 금액 변경, 취소가 있으면 운영진 채널에 알립니다.

## 아키텍처

```
Discord User
    │
    │  /verify <github_username>
    ▼
Discord API
    │
    │  POST (Interaction Webhook)
    ▼
Cloudflare Worker  ──────────────────────────────┐
    │                                             │
    │  GraphQL: sponsorshipsAsMaintainer(org)     │
    ▼                                             │
GitHub API (Sponsors)                             │
    │                                             │
    ├─ 후원 O ──► GitHub REST API (팀 초대)        │
    │                                             │
    └─ 후원 O ──► Discord REST API (역할 부여) ───┘
```

위 그림은 `/verify` 인터랙션(`fetch` 핸들러) 흐름입니다. 이와 별개로, 봇은 **Cron Trigger로 주기 작업**을 `scheduled` 핸들러에서 주기적으로 실행하며 `event.cron` 값으로 분기합니다.

```
Cloudflare Cron ──► Worker.scheduled(event.cron)
   */20 * * * *  ──► handleLeetCodeSignUp       (신청 포럼 폴링 → 후원 검증 재사용)
   0 0 * * MON   ──► handleBlogPublishCheck     (발행 체크 → 리포트 + 새 스레드)
   0 0 * * TUE   ──► handleBlogRanking          (지난주 게시글 순위표 → 운영진 채널)
   0 23 * * FRI  ──► handleDaleuiWeeklyUpdate   (활동 수집 → Claude 요약 → 스레드 생성 + 게시)
   0 23 * * *    ──► handleGratitudeThread      (감사일기 채널에 그날 날짜로 스레드 생성)
```

달레UI 주간 업데이트는 **수집과 판단을 분리**합니다. 무엇이 있었는지(이슈·PR·코멘트·보드 상태·채널 대화)는 코드가 모으고, 무엇이 완료·주의·위험인지와 멤버별 기여 순서는 Claude가 정합니다.

```
handleDaleuiWeeklyUpdate
   │
   ├─ 역할 멤버 조회 → 매핑 대조 (신규 합류자도 누락하지 않음)
   ├─ 직전 업데이트 스레드 → 취합 기간 결정 (없으면 최근 7일)
   │
   ├─ 병렬 수집 ─┬─ GitHub 이슈·PR      (daleui, daleui.com)
   │             ├─ GitHub 코멘트·리뷰
   │             ├─ 프로젝트 보드        (projectV2 GraphQL)
   │             ├─ 최신 Sprint 회의 이슈 (스레드 제목)
   │             └─ Discord 채널 대화
   │
   ├─ Claude API (claude-opus-5) → 멤버별 요약
   │
   └─ 시작 메시지(역할 멘션 1회) → 스레드 생성 → 2000자 단위 분할 게시
```

## 기술 스택

| Layer         | Technology                                                              |
| ------------- | ----------------------------------------------------------------------- |
| Runtime       | Cloudflare Workers (TypeScript)                                         |
| Slash Command | Discord Interactions API                                                |
| 후원 확인     | GitHub GraphQL API (`sponsorshipsAsMaintainer`)                         |
| 팀 초대       | GitHub REST API (`PUT /orgs/{org}/teams/{team}/memberships/{username}`) |
| 역할 부여     | Discord REST API (`PUT /guilds/{guild}/members/{user}/roles/{role}`)    |
| 주간 요약     | Claude API (`claude-opus-5`, `@anthropic-ai/sdk`) via Cloudflare AI Gateway |
| 프로젝트 보드 | GitHub GraphQL API (`projectV2`)                                        |
| 배포          | Wrangler CLI                                                            |

## 프로젝트 구조

```
community-manager/
├── src/
│   ├── index.ts          # Cloudflare Worker entry point
│   ├── discord.ts        # Discord 서명 검증, API 호출
│   ├── github.ts         # GitHub GraphQL/REST API 호출
│   ├── blog.ts           # 블로그 발행 체크 로직 (KST 주간 경계·발행 상태 분류·베스트 글 순위)
│   ├── daleui.ts         # 달레UI 주간 업데이트 로직 (취합 기간·컨텍스트 구성·요약 프롬프트·메시지 분할)
│   ├── praise.ts         # 리트코드 모범 리뷰 칭찬 로직 (대상 주차·리뷰 집계·모범 리뷰 후보·프롬프트)
│   ├── gratitude.ts      # 감사일기 스레드 이름 (KST 날짜·요일)
│   ├── sponsors.ts       # 후원 알림 (GitHub 웹훅 서명 검증·메시지)
│   ├── claude.ts         # Claude API 호출 (멤버별 요약 생성)
│   └── types.ts          # 공통 타입 정의
├── scripts/
│   ├── register-commands.ts # Discord slash command 등록 (npm run register)
│   ├── preview-daleui.ts    # 달레UI 주간 업데이트 로컬 미리보기 (게시하지 않음)
│   ├── preview-praise.ts    # 리트코드 모범 리뷰 칭찬 로컬 미리보기 (게시하지 않음)
│   └── wrangler-vars.ts     # 미리보기 스크립트용 wrangler.jsonc vars 읽기
├── wrangler.jsonc        # Cloudflare Worker 설정
├── tsconfig.json         # TypeScript 설정
├── package.json          # Node.js 패키지 설정
└── README.md             # 프로젝트 설명
```

## 환경 변수

### Secrets (GitHub secret에서 배포 시 주입)

| Key                          | 설명                                       |
| ---------------------------- | ------------------------------------------ |
| `DISCORD_PUBLIC_KEY`         | Discord App의 Ed25519 공개키, 서명 검증용 (조직 공용 봇) |
| `DISCORD_TOKEN`              | Discord Bot Token (조직 공용 봇)           |
| `DISCORD_APPLICATION_ID`     | Discord Application ID (조직 공용 봇)       |
| `GITHUB_APP_PRIVATE_KEY`     | GitHub App Private Key (PEM 형식). 조직 시크릿 `APP_PRIVATE_KEY`에서 주입 |
| `GH_PAT`                     | GitHub PAT (후원 조회 GraphQL용)           |
| `SPONSORS_WEBHOOK_SECRET`    | GitHub Sponsors 웹훅에 설정한 secret, 서명 검증용 |

> **봇 자격증명 일원화**: `DISCORD_TOKEN`·`DISCORD_PUBLIC_KEY`·`DISCORD_APPLICATION_ID`는 커뮤니티 공용 봇(`DaleStudy`)의 **조직 레벨** 시크릿이며, CI(GitHub Actions) 배포 시 자동으로 주입됩니다. 저장소별로 개인 봇 자격증명을 따로 관리하지 않습니다.

### wrangler.jsonc vars (공개값, 커밋됨)

| Key                | 설명              |
| ------------------ | ----------------- |
| `GITHUB_ORG`       | GitHub 조직 이름                   |
| `DISCORD_GUILD_ID` | 대상 Discord 서버 ID               |
| `GITHUB_APP_ID`    | GitHub App(dalestudy) ID           |
| `GITHUB_APP_INSTALLATION_ID` | GitHub App의 DaleStudy 조직 Installation ID |
| `ROLE_TEAM_CONFIG` | 역할-팀 매핑 (JSON, 슬래시 선택지) |
| `STUDY_JOIN_CHANNEL_ID` | 리트코드 스터디 신청 포럼 채널 ID (cron 자동 처리) |
| `BLOG_STUDY_CHANNEL_ID` | 블로그 발행 체크: 리포트/주간 안내를 올릴 채널 ID |
| `BLOG_STUDY_FORUM_ID`   | 블로그 발행 체크: 블로그 글을 게시하는 포럼 채널 ID |
| `BLOG_STUDY_ROLE_ID`    | 블로그 발행 체크: 대상 `blog` 역할 ID       |
| `ADMIN_CHANNEL_ID`      | 베스트 글 순위표와 후원 알림을 올릴 운영진 채널 ID |
| `DALEUI_CHANNEL_ID`     | 달레UI 주간 업데이트: 스레드를 만들 디자인시스템 채널 ID |
| `DALEUI_ROLE_ID`        | 달레UI 주간 업데이트: 대상 `designsystem` 역할 ID |
| `DALEUI_PROJECT_NUMBER` | 달레UI 주간 업데이트: 프로젝트 보드(projectV2) 번호 |
| `DALEUI_MEMBER_MAP`     | 달레UI 주간 업데이트: Discord ID ↔ GitHub 핸들 매핑 (JSON) |
| `LEETCODE_CHANNEL_ID`   | 모범 리뷰 칭찬: 스레드를 만들 리트코드 스터디 채널 ID |
| `COACH_ROLE_ID`         | 모범 리뷰 칭찬: 순위에서 제외할 `coach` 역할 ID |
| `GRATITUDE_CHANNEL_ID`  | 감사일기: 매일 스레드를 열 감사일기 채널 ID |

### 로컬 개발 (.dev.vars)

`.dev.vars.example`을 복사해 `.dev.vars`를 만들고 운영진에게 값을 전달받아 채워넣으세요.

파일 아래쪽의 주석 처리된 항목은 **로컬 테스트용 오버라이드**입니다. 채우면 `wrangler.jsonc`의 `vars`보다 우선하므로, 채널·역할 ID를 테스트 서버 값으로 바꿔두면 cron을 직접 트리거해도 운영 채널에 게시되지 않습니다. `DISCORD_GUILD_ID`도 함께 테스트 서버로 바꿔야 역할 조회가 맞물립니다.

```bash
cp .dev.vars.example .dev.vars
```

## 배포 및 개발

### 사전 준비

1. Cloudflare 계정 및 Wrangler CLI 설치
2. Discord 애플리케이션 생성 및 Bot 설정
3. GitHub 조직 및 팀 설정
4. 환경 변수 준비

### 로컬 개발

```bash
# 의존성 설치 (필요시)
npm install

# 로컬 테스트
wrangler dev

# 배포 전 검증
wrangler deploy --dry-run

# 배포
wrangler deploy
```

### Discord 명령어 자동 등록

`main`에 머지하면 GitHub Actions가 테스트와 Worker 배포를 마친 뒤 `/verify`를 자동 등록합니다.
등록에 실패하면 CI도 실패로 표시되지만, 완료된 Worker 배포는 유지됩니다.

등록 대상 서버와 `team`·`role` 선택지는 `wrangler.jsonc`의 `DISCORD_GUILD_ID`와 `ROLE_TEAM_CONFIG`에서 읽습니다.
기수 변경 시 `ROLE_TEAM_CONFIG`를 수정하면 배포 후 선택지에도 반영됩니다.
등록은 CI에서만 수행합니다.

### 현재 배포 상태

- **Worker URL**: https://community-manager.dalestudy.workers.dev
- **버전 ID**: 10b174de-123a-4a25-896c-efb8550830c1
- **마지막 배포**: 2026-04-07

## 구현 태스크

- [ ] 1. 프로젝트 초기 세팅 (Wrangler, TypeScript)
- [ ] 2. Discord slash command 등록 스크립트 작성
- [ ] 3. Cloudflare Worker 진입점 및 라우팅 구현
- [ ] 4. Discord Ed25519 서명 검증 구현
- [ ] 5. GitHub GraphQL 후원 확인 구현
- [ ] 6. GitHub REST API 팀 초대 구현
- [ ] 7. Discord REST API 역할 부여 구현
- [ ] 8. Deferred response + followup 메시지 흐름 구현
- [ ] 9. 환경변수 설정 및 Cloudflare 배포
- [ ] 10. Discord Bot 권한 설정 및 end-to-end 테스트

## 주요 고려사항

- **서명 검증**: Discord는 응답 속도와 무관하게 서명 검증 실패 시 webhook endpoint를 차단함. Web Crypto API 사용 필수
- **응답 시간**: Discord Interaction은 3초 내 응답 필요 → Deferred Response 패턴 필수
- **GitHub App 권한**: 후원 확인(GraphQL)과 팀 초대(REST) 모두 처리. Organization Members: Read & Write 권한 필요
- **Bot 역할 위치**: Discord에서 Bot이 부여할 역할보다 높은 위치에 있어야 함
- **중복 실행 방지**: PUT 방식으로 멱등성 보장
- **블로그 발행 체크**: 역할 보유자 열거(`GET /guilds/{id}/members`)에 GUILD_MEMBERS(privileged) 인텐트 필요. 주간 cron은 매주 1회 단일 실행이라 동시성 경합 없음

## 주요 동작 상세

### 후원 검증 로직

`/verify` 실행 시 후원 조건을 아래 방식으로 검증합니다.

- GitHub GraphQL API로 해당 유저의 **전체 후원 기록**을 조회합니다. (비공개 후원도 포함 — `sponsorshipsAsMaintainer(includePrivate: true)`)
- 조회한 기록 중 **팀 생성일 이후**의 기록만 필터링합니다.
- one-time 후원과 정기 후원을 구분하지 않고 **금액을 모두 합산**합니다.
- 합산 금액이 **$5 이상**이면 검증 통과입니다.

예시:

| 후원 기록 | 팀 생성일 기준 | 합산 금액 | 결과 |
|---|---|---|---|
| $4 one-time + $1 one-time (팀 생성 이후) | 모두 포함 | $5 | 통과 |
| $3/month 정기 (팀 생성 이후 시작) | 포함 | $3 | 실패 |
| $3 one-time (팀 생성 이전) + $3 one-time (팀 생성 이후) | 이후 것만 포함 | $3 | 실패 |

### 중복 가입 처리

`/verify` 실행 시 대상 유저가 이미 GitHub 팀의 활성 멤버인 경우, 팀 초대를 다시 진행하되 Discord 역할만 재부여하고 별도 안내 메시지를 응답합니다.

| 상태 | 응답 메시지 |
|---|---|
| 이미 활성 멤버 | `ℹ️ 이미 팀의 멤버입니다. Discord 역할이 재부여되었습니다.` |
| 신규 초대 (org 멤버) | `✅ GitHub 팀 초대가 완료되었습니다.` |
| 신규 초대 (외부 유저) | `✅ 팀 초대 메일이 발송되었습니다.` |

### 리트코드 스터디 가입 자동 처리 (cron)

20분 주기(`*/20 * * * *`)로 스터디 신청 포럼(`STUDY_JOIN_CHANNEL_ID`)을 폴링합니다. 아직 처리되지 않은(리액션 없는) 신청 글의 제목/본문에서 `(github_username, team)`을 파싱해 위 후원 검증 로직을 적용하고, 결과를 답글 + ✅/❌ 리액션으로 남깁니다.

### 블로그 발행 체크 (주간 cron)

매주 월요일 09:00 KST(`0 0 * * MON`)에 실행되어, `blog` 역할 대상자가 이번 주 블로그를 발행(블로그글-공유 포럼에 게시글 작성)했는지 확인합니다.

- 포럼 채널(`BLOG_STUDY_FORUM_ID`)의 게시글(스레드)을 훑어, 각자의 **첫 게시글 생성 시각**으로 분류합니다.
  생성 시각은 게시글 ID(snowflake)에서 얻으므로 메시지 내용은 읽지 않고, `blog` 역할이 없는
  사람의 게시글은 판정에 영향을 주지 않습니다.

| 상태 | 기준 (KST) | 처리 |
|---|---|---|
| 정상 발행 | 이번 주 월 00:00 이전 게시 | (조용히 통과) |
| 지각 | 이번 주 월 00:00 ~ 09:00 첫 게시 | 리포트에 지각 표기 |
| 경고 | 미게시 | 리포트에 경고 표기 |

- 판정 결과와 새 주 시작 안내를 리포트 채널(`BLOG_STUDY_CHANNEL_ID`)에 게시합니다.

#### 베스트 글 순위표

매주 화요일 09:00 KST(`0 0 * * TUE`)에 같은 주간 창의 게시글에 달린 반응과 댓글로 점수를 매겨 상위 5개를 **운영진 채널(`ADMIN_CHANNEL_ID`)** 에 게시합니다. 마감 직후에도 반응과 댓글이 달리므로 발행 체크보다 하루 늦게 집계합니다. **선정이 아니라 집계**이며, 운영진이 이 중에서 베스트 글을 직접 고릅니다.

| 지표 | 점수 | 집계 방식 |
|---|---|---|
| 반응 | 1점 | 고유 반응자 수 — 한 사람이 이모지를 여러 개 눌러도 1명 |
| 댓글 | 3점 | 댓글 수 — 반응보다 희소해서 더 무겁게 침 |

- **작성자 본인과 봇의 반응·댓글은 제외**합니다. 자문자답으로 점수를 올릴 수 없습니다.
- `blog` 역할 보유자의 글만 순위 대상입니다. 발행 체크 대상과 같은 기준이라, 운영진이 올리는 안내 글은 자연히 빠집니다.
- 동점이면 반응자가 많은 글이, 그래도 같으면 먼저 올라온 글이 앞섭니다. 늦게 올린 글이 반응을 모을 시간이 짧은 점은 보정하지 않습니다.
- 아직 확정 전 초안이므로 멘션은 이름으로 보이기만 하고 **당사자에게 알림이 가지 않습니다**.

> 주간 판정 창(지난 월 09:00 ~ 이번 월 09:00), 분류·점수 로직은 [`src/blog.ts`](src/blog.ts)에 있고, 경계와 순위 규칙은 단위 테스트([`src/blog.test.ts`](src/blog.test.ts))로 검증합니다.

### 달레UI 주간 업데이트 (주간 cron)

매주 토요일 08:00 KST(`0 23 * * FRI`)에 실행되어, 디자인시스템 팀의 주간 회의(09:30) 전에 개인 업데이트 스레드를 만듭니다. 멤버들은 빈 칸을 채우는 대신 **누락되거나 틀린 부분만 정정**하면 됩니다.

#### 취합 기간

직전 업데이트 스레드가 만들어진 시점부터 지금까지입니다. 스레드를 못 찾으면 최근 7일로 되돌아갑니다. 같은 활동을 두 주 연속 올리지 않기 위한 기준입니다.

#### 수집하는 것

| 소스 | 조회 | 왜 보는가 |
|---|---|---|
| GitHub 이슈·PR | `/repos/{org}/{repo}/issues?since=` | 한 번의 조회로 이슈와 PR을 함께 얻고 `pull_request` 필드로 구분합니다 |
| GitHub 코멘트·리뷰 | `/issues/comments`, `/pulls/comments` | 자가 보고에 안 잡히는 설계 제안·기술 피드백이 여기서 나옵니다 |
| 프로젝트 보드 | `projectV2` GraphQL | 활동 흔적만으로는 안 보이는 미착수·정체 항목이 드러납니다 |
| Discord 채널 | 최근 30개 메시지 | 회의 시간 변경 같은 채널 내 결정을 잡습니다 |

`daleui`와 `daleui.com` 두 저장소를 봅니다. 역할 멤버는 매번 다시 조회해 탈퇴·합류 변동을 반영하며, 매핑 표에 없는 신규 멤버도 GitHub 핸들 없이 포함해 통째로 누락되지 않게 합니다.

#### 요약 생성

수집한 원자료를 Claude(`claude-opus-5`)에 넘겨 멤버별 요약을 받습니다. **무엇이 완료·주의·위험인지, 누가 이번 주에 더 기여했는지는 규칙으로 환원되지 않아** 모델이 판단합니다. 코드는 수집과 게시만 맡습니다.

호출은 [Cloudflare AI Gateway](https://developers.cloudflare.com/ai-gateway/)를 거칩니다. Messages API에 `fetch`로 POST 한 번이 전부라 SDK는 쓰지 않습니다.

```
https://gateway.ai.cloudflare.com/v1/{계정 ID}/dalestudy/anthropic/v1/messages
```

- 상태 아이콘은 ✅ 완료 · ▶️ 진행 · ⚠️ 주의 · 🚨 위험 네 가지만 씁니다.
- 활동이 안 잡히는 멤버는 지어내지 않고 "이번 주 확인된 기여 없음"으로 명시합니다.
- 요약이 잘렸거나(`max_tokens`) 비었으면 게시하지 않고 실패합니다.

#### 게시

역할 멘션은 **채널의 스레드 시작 메시지에 한 번만** 등장하고, 스레드 안에서는 개인 멘션만 씁니다. 멘션 위치가 알림 범위를 결정하기 때문입니다. 요약이 Discord 메시지 상한(2000자)을 넘으면 멤버 구분자인 H3 헤더 경계에서 나눠 한 사람의 요약이 두 메시지에 걸치지 않게 합니다.

> 취합 기간 계산, 컨텍스트 구성, 요약 프롬프트, 메시지 분할은 [`src/daleui.ts`](src/daleui.ts)에 순수 함수로 있고 단위 테스트([`src/daleui.test.ts`](src/daleui.test.ts))로 검증합니다. Claude 호출은 [`src/claude.ts`](src/claude.ts)에 격리되어 있어 요약 품질과 무관하게 수집 로직을 검증할 수 있습니다.

#### 로컬에서 미리 보기

게시 직전까지만 실행해 요약을 콘솔에 출력합니다. **Discord에는 아무것도 올라가지 않습니다.**

```bash
npm run preview:daleui             # 수집 + 요약 생성
npm run preview:daleui -- --collect # 수집만 (Claude 호출 없음 = 비용 0)
npm run preview:daleui -- --context # 모델에 넘어가는 원문까지 출력
```

`.dev.vars`에 `GITHUB_APP_PRIVATE_KEY`가 필요하고(App ID와 Installation ID는 `wrangler.jsonc`에 있음), 요약은 `wrangler.jsonc`의 AI 바인딩으로 같은 계정의 AI Gateway(`dalestudy`)를 부르므로 토큰 대신 `npx wrangler login`이 되어 있어야 합니다. 채널·역할 ID 같은 공개값은 `wrangler.jsonc`에서 읽되 `.dev.vars`가 있으면 그쪽이 우선하므로, 테스트 서버 값으로 덮어써서 돌려볼 수 있습니다.

게시까지 포함한 전체 흐름을 확인하려면 `.dev.vars`에서 `DISCORD_GUILD_ID`·`DALEUI_CHANNEL_ID`·`DALEUI_ROLE_ID`를 테스트 서버 값으로 바꾼 뒤 실행합니다.

```bash
npx wrangler dev --test-scheduled
curl "http://localhost:8787/__scheduled?cron=0+23+*+*+FRI"
```

> ⚠️ 오버라이드 없이 `wrangler dev`로 cron을 트리거하면 **운영 채널에 실제로 게시되고 역할 멘션이 발송됩니다.** 로컬이라고 해서 Discord 호출이 막히지는 않습니다.

### 리트코드 모범 리뷰 칭찬 (주간 cron)

매주 월요일 09:00 KST(`0 0 * * MON`, 블로그 발행 체크와 같은 cron)에 실행되어, 방금 끝난 주차의 코드 리뷰를 돌아보는 스레드를 리트코드 스터디 채널에 게시합니다. 리뷰를 잘한 멤버를 칭찬해 코드 리뷰 문화를 북돋는 것이 목적입니다.

#### 대상 주차

최근 7일 안에 **병합된** 풀이 PR(`[이름] WEEK NN Solutions`)에서 가장 많이 등장한 주차입니다. 주차 마무리 때 그 주차 PR이 일괄 병합되므로 병합 시각이 끝난 주차를 확실히 가리킵니다. 병합된 풀이 PR이 없으면(기수 사이) 아무것도 게시하지 않습니다.

#### 집계 (코드)

| 항목 | 규칙 |
|---|---|
| 리뷰 | 인라인 리뷰 코멘트, PR 하단 코멘트, 코멘트 없는 승인을 모두 셉니다. 본인 PR에 단 답글과 AI 코치 봇은 뺍니다 |
| 코치·운영자 | `COACH_ROLE_ID` 역할 보유자와 운영자는 순위에서 분리해 참고용으로만 넘깁니다. 리뷰가 본업이라 그대로 두면 상위권을 독점합니다 |
| 커버리지 | 동료 리뷰를 받은 PR 비율과, 코치·운영자를 뺀 멤버끼리의 비율을 함께 계산합니다 |
| 자발적 리뷰 | 리뷰 요청을 받은 적 없는 PR에 들어가 리뷰한 경우입니다 (`ReviewRequestedEvent` 기준) |
| 모범 리뷰 후보 | 리뷰어 질문 → 작성자 답변 → 리뷰어 재응답처럼 왕복한 인라인 대화를 우선합니다. 그런 대화가 없는 주차는 질문과 답변 2건짜리까지 넓힙니다. 리뷰어가 코치·운영자인 대화는 뺍니다 |

GitHub 아이디와 Discord 계정은 현재 기수 역할(`ROLE_TEAM_CONFIG`의 마지막 항목)과 코치 역할 멤버의 username·닉네임·표시 이름을 대조해 맞춥니다. 매칭되지 않은 사람은 멘션 없이 이름으로만 씁니다.

#### 메시지 작성 (Claude)

집계 결과를 Claude에 넘겨 칭찬 본문을 받습니다. **수치는 코드가 계산해 넘기고**, 어떤 리뷰가 모범적인지(질문 중심, 상호 배려, 언어 무관)와 문장은 모델이 맡습니다. 게시 방식은 달레UI 주간 업데이트와 같습니다. 역할 멘션은 채널의 시작 메시지에 한 번만 쓰고, 스레드 안에는 개인 멘션만 씁니다.

> 대상 주차 판정, 리뷰 집계, 모범 리뷰 후보 선정, 컨텍스트 구성, 프롬프트는 [`src/praise.ts`](src/praise.ts)에 순수 함수로 있고 단위 테스트([`src/praise.test.ts`](src/praise.test.ts))로 검증합니다.

#### 로컬에서 미리 보기

```bash
npm run preview:praise                                # 수집 + 메시지 생성
npm run preview:praise -- --collect                   # 수집만 (Claude 호출 없음 = 비용 0)
npm run preview:praise -- --context                   # 모델에 넘어가는 집계 결과까지 출력
npm run preview:praise -- --at 2026-08-10T00:00:00Z   # 그 시각에 cron 이 돌았다고 보고 실행
```

`--at`으로 지난 주차를 다시 돌려볼 수 있습니다. Discord 멤버 조회는 `DISCORD_GUILD_ID`를 쓰므로, `.dev.vars`에서 테스트 서버로 덮어써 뒀다면 운영 서버 ID를 앞에 붙여 실행합니다. (예: `DISCORD_GUILD_ID=775115965964222492 npm run preview:praise`) 조회만 하므로 운영 서버에 아무것도 올라가지 않습니다.

### 감사일기 스레드 (매일 cron)

매일 08:00 KST(`0 23 * * *`)에 감사일기 채널(`GRATITUDE_CHANNEL_ID`)에 그날 한국 날짜와 요일로 공개 스레드를 엽니다. 날짜와 요일을 사람이 직접 입력하다 틀려서 스레드 이름을 고치면 지울 수 없는 "changed the channel name" 시스템 메시지가 남아 채널의 마지막 메시지 프리뷰를 가리는데, 봇이 처음부터 올바른 이름으로 만들어 이를 막습니다.

해외 멤버도 있어 생성 시각은 날짜가 바뀌어도 헷갈리지 않을 때로 골랐습니다. 08:00 KST는 한국에서 밤늦게 쓰는 사람이 대부분 잠든 뒤이고, 중부 유럽은 자정 무렵(서머타임 때 01:00)이라 저녁에 쓰는 사람의 스레드가 바뀌지 않습니다. 멤버는 언제 쓰든 가장 최근 스레드에 올리면 됩니다.

### 후원 알림 (GitHub Sponsors 웹훅)

GitHub Sponsors가 `POST /github/sponsors`로 보내는 [`sponsorship` 이벤트](https://docs.github.com/en/webhooks/webhook-events-and-payloads#sponsorship)를 받아 운영진 채널(`ADMIN_CHANNEL_ID`)에 올립니다. 비공개 후원에는 "(비공개)"를 붙이니 채널 밖에서 언급하지 않도록 주의합니다.

정기 후원의 매달 결제에는 이벤트가 오지 않으므로, 알림만으로 전체 수입을 집계할 수는 없습니다.

웹훅은 조직의 [Sponsors 대시보드](https://github.com/sponsors/DaleStudy/dashboard/webhooks)에서 관리합니다. Content type은 `application/json`, Secret은 `SPONSORS_WEBHOOK_SECRET`과 같은 값으로 설정합니다. 게시에 실패한 이벤트는 이 화면에서 다시 보낼 수 있습니다.

## 라이선스

이 프로젝트는 MIT 라이선스를 따릅니다.
