import type { Env, RoleTeamConfig } from "./types.js";
import { getInstallationToken, checkSponsorship, getTeamCreatedAt, getTeamMembership } from "./github.js";
import {
  getLatestMeetingIssue,
  getProjectItems,
  listRecentComments,
  listRecentIssuesAndPulls,
} from "./github.js";
import { getReviewAssignments } from "./github.js";
import { getForumPosts, findPublicThread } from "./discord.js";
import type { Engagement } from "./blog.js";
import {
  buildRankingReport,
  buildWeekRange,
  classify,
  computeWeekWindow,
  firstPostTimes,
  rankPosts,
} from "./blog.js";
import type { WeeklyThread } from "./discord.js";
import { collectWeeklyThreads, getEngagement, listRoleMembers } from "./discord.js";
import { listMembersWithRoles, listMessages } from "./discord.js";
import { buildGratitudeThreadName } from "./gratitude.js";
import {
  SUMMARY_SYSTEM_PROMPT,
  buildContext,
  buildThreadName,
  buildThreadStarter,
  buildUserPrompt,
  computeWindow,
  formatPeriod,
  parseMembers,
  reconcileMembers,
} from "./daleui.js";
import {
  LEETCODE_REPO,
  LOOKBACK_MS,
  PRAISE_SYSTEM_PROMPT,
  aggregateReviews,
  buildMentions,
  buildPraiseContext,
  buildPraisePrompt,
  buildPraiseStarter,
  buildPraiseThreadName,
  matchMember,
  pickTargetWeek,
  selectWeekPrs,
} from "./praise.js";
import { generateSummary } from "./claude.js";

interface ParsedJoinMessage {
  githubUsername: string;
  team: string;
}

function parseJoinMessage(content: string): ParsedJoinMessage | null {
  const normalized = content.replace(/：/g, ":");

  const match = normalized.match(/\(\s*([^,)]+?)\s*,\s*([^)]+?)\s*\)/);

  if (!match) return null;

  return {
    githubUsername: match[1],
    team: match[2],
  };
}

// ── 블로그 발행 체크(blog-study) 처리 ──────────────────────────────
const ROLE_LABEL = "blog"; // 리포트 표시용 역할명

function mentions(ids: string[]): string {
  return ids.map((id) => `<@${id}>`).join(" ");
}

/**
 * blog-study 원본 check_inactive_users 의 안내 문구를 포럼 게시 기준으로 다듬은 것.
 * 지난주 판정과 새 주 안내를 한 메시지에 담는다 — 매주 같은 자리에 두 개가 연달아
 * 올라오면 채널이 그만큼 길어지고, 둘은 어차피 같은 시점의 같은 이야기다.
 */
function buildReport(forumChannelId: string, warn: string[], late: string[], weekRange: string): string {
  const notice = `이번 주(${weekRange}) 블로그 글은 <#${forumChannelId}> 포럼에 새 게시글로 올려주세요!`;

  if (warn.length === 0 && late.length === 0) {
    return `지난주 월요일 09:00부터 이번주 월요일 09:00까지 **${ROLE_LABEL}** 역할 대상자 모두 참여해서, 경고나 지각 대상자가 없습니다!\n\n${notice}`;
  }

  const parts: string[] = [];
  if (warn.length > 0) {
    parts.push(
      `지난주 월요일 09:00부터 이번주 월요일 09:00까지, **${ROLE_LABEL}** 역할 대상자 중 <#${forumChannelId}> 포럼에 글을 게시하지 않아 **경고 1회**를 받은 사람들:\n${mentions(warn)}`,
    );
  }
  if (late.length > 0) {
    parts.push(
      `이번주 월요일 00:00~09:00 사이에, **${ROLE_LABEL}** 역할 대상자 중 <#${forumChannelId}> 포럼에 처음으로 글을 게시해 **지각 1회**를 받은 사람들:\n${mentions(late)}`,
    );
  }
  parts.push(notice);
  return parts.join("\n\n");
}

/** 순위표에 보여줄 글 수 — 상위 3개가 베스트, 나머지는 대체 후보다. */
const RANKING_SIZE = 5;

async function ranking(
  threads: WeeklyThread[],
  memberIds: string[],
  token: string,
  referenceMs: number,
): Promise<string> {
  const members = new Set(memberIds);
  const candidates = threads.filter((t) => members.has(t.ownerId));

  // rate limit을 피해 순차 조회한다.
  const posts: (WeeklyThread & Engagement)[] = [];
  for (const thread of candidates) {
    posts.push({ ...thread, ...(await getEngagement(thread, token)) });
  }

  const ranked = rankPosts(posts);
  return buildRankingReport(ranked, RANKING_SIZE, referenceMs);
}
async function blog(env: Env, referenceMs: number, rank: boolean): Promise<Content | null> {
  const token = env.DISCORD_TOKEN;
  const guildId = env.DISCORD_GUILD_ID;
  const channelId = env.BLOG_STUDY_CHANNEL_ID;
  const forumChannelId = env.BLOG_STUDY_FORUM_ID;
  const roleId = env.BLOG_STUDY_ROLE_ID;

  const w = computeWeekWindow(referenceMs);
  console.log(
    `[blog] reference=${new Date(referenceMs).toISOString()} ` +
      `window=[${new Date(w.lastMonday9Utc).toISOString()} .. ${new Date(w.thisMonday9Utc).toISOString()}]`,
  );

  // 기수 사이에는 blog 역할이 비어 있다. 판정할 대상이 없으면 포럼도 읽지 않고 넘어간다.
  const memberIds = await listRoleMembers(guildId, roleId, token);
  if (memberIds.length === 0) {
    console.log("[blog] blog 역할 대상자가 없어 건너뜁니다");
    return null;
  }

  const threads = await collectWeeklyThreads(
    guildId,
    forumChannelId,
    token,
    w.lastMonday9Utc,
    w.thisMonday9Utc,
  );

  if (rank)
    return {
      channel: env.ADMIN_CHANNEL_ID,
      body: await ranking(threads, memberIds, token, referenceMs),
      reason: "반응 수 + 댓글 수 × 3 · 상위 5개 · 알림 없음",
    };
  const firstTimes = firstPostTimes(threads);
  const warn: string[] = [];
  const late: string[] = [];
  for (const id of memberIds) {
    switch (classify(firstTimes.get(id), w)) {
      case "late":
        late.push(id);
        break;
      case "warn":
        warn.push(id);
        break;
      // "normal" → 정상 참여, 아무것도 하지 않음
    }
  }

  const weekRange = buildWeekRange(referenceMs);
  return {
    channel: channelId,
    body: buildReport(forumChannelId, warn, late, weekRange),
    reason:
      "월요일 00시부터 지각 · 첫 게시 시각(KST)\n" +
      memberIds
        .map(
          (id) =>
            id +
            " · " +
            (firstTimes.has(id)
              ? new Date(firstTimes.get(id)! + 32400000).toISOString().slice(0, 16).replace("T", " ")
              : "미발행"),
        )
        .join("\n"),
  };
}
// ── 달레UI 주간 업데이트 처리 ──────────────────────────────────────

/** 활동을 수집할 저장소 */
const DALEUI_REPOS = ["daleui", "daleui.com"];

/** 채널 대화에서 읽어올 최근 메시지 수 — 회의 시간 변경 같은 결정이 여기 남는다. */
const DALEUI_CHANNEL_MESSAGES = 30;

export interface DaleuiCollection {
  meetingTitle: string;
  period: string;
  memberCount: number;
  /** 모델에게 넘길 활동 흔적 원문 */
  context: string;
}

/**
 * 게시에 필요한 재료를 모은다. 부수효과가 없는 읽기 전용 단계라
 * 로컬 미리보기(`npm run preview:daleui`)에서도 그대로 재사용한다.
 */
export async function collectDaleuiUpdate(env: Env, referenceMs: number): Promise<DaleuiCollection> {
  const token = env.DISCORD_TOKEN;
  const org = env.GITHUB_ORG;
  const channelId = env.DALEUI_CHANNEL_ID;

  // 역할 멤버를 매번 다시 조회해 탈퇴·합류 변동을 반영한다.
  const roleMemberIds = await listRoleMembers(env.DISCORD_GUILD_ID, env.DALEUI_ROLE_ID, token);
  const members = reconcileMembers(roleMemberIds, parseMembers(env.DALEUI_MEMBER_MAP));

  const { startMs, endMs } = computeWindow(referenceMs);
  const sinceIso = new Date(startMs).toISOString();
  const period = formatPeriod(startMs, endMs);

  console.log(`[daleui] 멤버=${members.length} 기간=${period} since=${sinceIso}`);

  const ghToken = await getInstallationToken(env);

  const [activity, comments, board, meeting, channelMessages] = await Promise.all([
    Promise.all(DALEUI_REPOS.map((repo) => listRecentIssuesAndPulls(org, repo, sinceIso, ghToken))).then(
      (r) => r.flat(),
    ),
    Promise.all(DALEUI_REPOS.map((repo) => listRecentComments(org, repo, sinceIso, ghToken))).then((r) =>
      r.flat(),
    ),
    getProjectItems(org, Number(env.DALEUI_PROJECT_NUMBER), ghToken),
    getLatestMeetingIssue(org, DALEUI_REPOS[0], ghToken),
    listMessages(channelId, token, DALEUI_CHANNEL_MESSAGES),
  ]);

  const meetingTitle = meeting?.title ?? "주간 회의";

  console.log(
    `[daleui] 수집 완료 활동=${activity.length} 코멘트=${comments.length} ` +
      `보드=${board.length} 대화=${channelMessages.length} 회의="${meetingTitle}"`,
  );

  return {
    meetingTitle,
    period,
    memberCount: members.length,
    context: buildContext({
      members,
      meetingTitle,
      period,
      activity,
      comments,
      board,
      discordMessages: channelMessages,
    }),
  };
}

export interface PraiseCollection {
  week: number;
  /** 시작 메시지에서 멘션할 현재 기수 역할 ID */
  cohortRoleId: string;
  prCount: number;
  /** 모델에게 넘길 집계 결과 */
  context: string;
}

/**
 * 방금 끝난 주차의 리뷰를 집계한다. 풀이 PR이 없으면(기수 사이) null.
 * 부수효과가 없는 읽기 전용 단계라 로컬 미리보기(`npm run preview:praise`)에서도 재사용한다.
 */
export async function collectReviewPraise(env: Env, referenceMs: number): Promise<PraiseCollection | null> {
  const org = env.GITHUB_ORG;
  const sinceIso = new Date(referenceMs - LOOKBACK_MS).toISOString();
  const ghToken = await getInstallationToken(env);

  const items = await listRecentIssuesAndPulls(org, LEETCODE_REPO, sinceIso, ghToken);
  const week = pickTargetWeek(items, referenceMs);
  if (week === null) {
    console.log(`[praise] 최근 7일 병합된 풀이 PR 없음 — 건너뜀`);
    return null;
  }
  const prs = selectWeekPrs(items, week, referenceMs);
  // 리뷰는 PR이 열린 직후부터 달리므로, 가장 먼저 열린 PR 시각부터 코멘트를 모은다.
  const commentsSince = prs.map((pr) => pr.createdAt).sort()[0];

  // 가장 최근에 추가된 기수가 현재 진행 중인 기수다.
  const config: RoleTeamConfig[] = JSON.parse(env.ROLE_TEAM_CONFIG);
  const cohortRoleId = config[config.length - 1].discordRoleId;

  const [allComments, assignments, members] = await Promise.all([
    listRecentComments(org, LEETCODE_REPO, commentsSince, ghToken),
    getReviewAssignments(
      org,
      LEETCODE_REPO,
      prs.map((pr) => pr.number),
      ghToken,
    ),
    // 코치 명단은 기수마다 바뀌므로 매번 역할로 조회한다.
    listMembersWithRoles(env.DISCORD_GUILD_ID, [cohortRoleId, env.COACH_ROLE_ID], env.DISCORD_TOKEN),
  ]);

  // 과거 시점을 재생할 때 기준 시각 뒤에 달린 코멘트가 집계에 섞이지 않게 한다.
  const comments = allComments.filter((c) => Date.parse(c.createdAt) <= referenceMs);
  const coaches = members.filter((m) => m.roles.includes(env.COACH_ROLE_ID));
  const review = aggregateReviews({
    week,
    prs,
    comments,
    assignments,
    isCoach: (login) => matchMember(login, coaches) !== undefined,
  });

  const logins = [...review.reviewers.map((r) => r.login), ...review.threads.map((t) => t.prAuthor)];
  const mentions = buildMentions(logins, members);

  console.log(
    `[praise] WEEK ${week} PR=${prs.length} 리뷰받은PR=${review.reviewedPrs} ` +
      `리뷰어=${review.reviewers.length} 코치=${coaches.length} 모범후보=${review.threads.length} ` +
      `멘션매칭=${mentions.size}/${new Set(logins).size}`,
  );

  return {
    week,
    cohortRoleId,
    prCount: prs.length,
    context: buildPraiseContext(review, comments, mentions),
  };
}

export const kinds = ["gratitude", "publish", "ranking", "daleui", "praise", "signup", "verify"] as const;
export type Kind = (typeof kinds)[number];
export type Applicant = { github: string; discord: string; team: string; role: string };
export type Content = {
  channel: string;
  body: string;
  reason: string;
  title?: string;
  starter?: string;
  existing?: string;
  post?: string;
  applicant?: Applicant;
  grant?: { slug: string; roleId: string };
  blocked?: boolean;
};

export function teams(env: Env): RoleTeamConfig[] {
  return JSON.parse(env.ROLE_TEAM_CONFIG);
}

export async function check(
  env: Env,
  input: Applicant,
  post?: { threadId: string; id: string },
): Promise<Content> {
  const config = teams(env);
  const team = config.find((t) => t.value === input.team);
  const role = config.find((t) => t.value === input.role);
  const base = { channel: post?.threadId ?? env.STUDY_JOIN_CHANNEL_ID, post: post?.id };
  if (
    !team ||
    !role ||
    !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(input.github || "") ||
    !/^\d{15,20}$/.test(input.discord)
  ) {
    return {
      ...base,
      blocked: !post,
      reason: "계정·팀 또는 신청 형식을 확인해 주세요.",
      body:
        "⚠️ 올바른 팀과 계정을 입력해 주세요. 포스트 제목 예시\n리트코드 스터디 신청 (github_username, " +
        config[config.length - 1].value +
        ")",
    };
  }
  const applicant = { github: input.github, discord: input.discord, team: team.value, role: role.value };
  const token = await getInstallationToken(env);
  const sponsorship = await checkSponsorship(input.github, env.GITHUB_ORG, env.GH_PAT);
  const since = await getTeamCreatedAt(env.GITHUB_ORG, team.teamSlug, token);
  const total = sponsorship.records.filter((r) => r.createdAt >= since).reduce((sum, r) => sum + r.amount, 0);
  if (!sponsorship.sponsored || total < 5) {
    return {
      ...base,
      applicant,
      blocked: !post,
      reason: "팀 생성 이후 후원 기준 미충족 · 초대와 역할 부여 없음",
      body: "❌ 후원 조건을 확인할 수 없습니다. 후원 내역이 맞다면 운영자에게 문의해 주세요.",
    };
  }
  const membership = await getTeamMembership(env.GITHUB_ORG, team.teamSlug, input.github, token);
  const state =
    membership === "active" ? "기존 멤버" : membership === "pending" ? "초대 수락 대기" : "초대 예정";
  return {
    ...base,
    applicant,
    grant: { slug: team.teamSlug, roleId: role.discordRoleId },
    reason: "후원 기준 충족 · " + state + " · 역할 부여",
    body:
      "✅ **" +
      input.github +
      "**님의 **" +
      team.teamSlug +
      "** 팀 가입 요청과 Discord 역할을 처리했어요. 초대가 대기 중이면 이메일로 수락해 주세요.",
  };
}

export async function applications(env: Env) {
  const posts = await getForumPosts(env.DISCORD_GUILD_ID, env.STUDY_JOIN_CHANNEL_ID, env.DISCORD_TOKEN);
  return posts
    .filter((msg) => !msg.author?.bot && !msg.reactions?.length)
    .map((msg) => {
      const parsed = parseJoinMessage(msg.content ?? "") ?? parseJoinMessage(msg.threadName ?? "");
      return {
        id: msg.id as string,
        threadId: msg.threadId as string,
        input: {
          github: parsed?.githubUsername ?? "",
          discord: msg.author.id as string,
          team: parsed?.team ?? "",
          role: parsed?.team ?? "",
        },
      };
    });
}

export async function prepare(
  env: Env,
  kind: Exclude<Kind, "verify" | "signup">,
  time: number,
): Promise<Content | null> {
  switch (kind) {
    case "gratitude": {
      const title = buildGratitudeThreadName(time);
      const channel = env.GRATITUDE_CHANNEL_ID;
      const existing = await findPublicThread(env.DISCORD_GUILD_ID, channel, title, env.DISCORD_TOKEN);
      return { channel, title, existing, body: title, reason: "한국 날짜 기준 · 공개 스레드 · 알림 없음" };
    }
    case "publish":
    case "ranking":
      return blog(env, time, kind === "ranking");
    case "daleui": {
      const { meetingTitle, context, memberCount, period } = await collectDaleuiUpdate(env, time);
      return {
        channel: env.DALEUI_CHANNEL_ID,
        title: buildThreadName(meetingTitle),
        starter: buildThreadStarter(meetingTitle, env.DALEUI_ROLE_ID),
        reason: period + " · " + memberCount + "명 · GitHub 활동과 보드, 채널 대화",
        body: await generateSummary(SUMMARY_SYSTEM_PROMPT, buildUserPrompt(context), env.AI),
      };
    }
    case "praise": {
      const data = await collectReviewPraise(env, time);
      if (!data) return null;
      return {
        channel: env.LEETCODE_CHANNEL_ID,
        title: buildPraiseThreadName(data.week),
        starter: buildPraiseStarter(data.week, data.cohortRoleId),
        reason: "WEEK " + data.week + " · 병합된 풀이 " + data.prCount + "개 · 배정 및 코치 제외 기준 반영",
        body: await generateSummary(PRAISE_SYSTEM_PROMPT, buildPraisePrompt(data.context), env.AI),
      };
    }
  }
}
