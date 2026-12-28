import { OperationsService } from "./operations.js";
import {memory} from "./memory.test-helper.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityItem, CommentItem } from "./github.js";
import type { Env } from "./types.js";
import worker, { collectReviewPraise } from "./index.js";
import { getInstallationToken, getReviewAssignments, listRecentComments, listRecentIssuesAndPulls } from "./github.js";
import { createThread, listMembersWithRoles, postMessage, postMessageWithRoleMention, splitForDiscord } from "./discord.js";
import { collectWeeklyThreads, getEngagement, listRoleMembers } from "./discord.js";
import { createPublicThread, getForumPosts } from "./discord.js";
import { generateSummary } from "./claude.js";

vi.mock("./github.js");
vi.mock("./discord.js");
vi.mock("./claude.js");

// 2026-11-09 09:00 KST = 2026-11-09 00:00 UTC (cron "0 0 * * MON" 발화 시각, 9기 1주차 직후)
const REF = Date.parse("2026-11-09T00:00:00Z");

const env = {
  GITHUB_ORG: "DaleStudy",
  DISCORD_TOKEN: "discord-token",
  DISCORD_GUILD_ID: "guild",
  LEETCODE_CHANNEL_ID: "leetcode-channel",
  COACH_ROLE_ID: "coach-role",
  ADMIN_CHANNEL_ID: "admin-channel",
  BLOG_STUDY_FORUM_ID: "blog-forum",
  BLOG_STUDY_ROLE_ID: "blog-role",
  GRATITUDE_CHANNEL_ID: "gratitude-channel",
  AI: {} as Ai,
  // 마지막 항목이 현재 진행 중인 기수다.
  ROLE_TEAM_CONFIG: JSON.stringify([
    { value: "leetcode08", label: "8기", discordRoleId: "role-8", teamSlug: "leetcode08" },
    { value: "leetcode09", label: "9기", discordRoleId: "role-9", teamSlug: "leetcode09" },
  ]),
} as unknown as Env;

function pr(number: number, author: string, overrides: Partial<ActivityItem> = {}): ActivityItem {
  return {
    repo: "leetcode-study",
    number,
    title: `[${author}] WEEK 01 Solutions`,
    url: `https://github.com/DaleStudy/leetcode-study/pull/${number}`,
    state: "closed",
    author,
    assignees: [],
    labels: [],
    createdAt: "2026-11-03T00:00:00Z",
    updatedAt: "2026-11-08T00:00:00Z",
    isPullRequest: true,
    mergedAt: "2026-11-08T00:00:00Z",
    ...overrides,
  };
}

function comment(id: number, number: number, author: string, createdAt: string): CommentItem {
  return {
    id,
    inReplyTo: null,
    repo: "leetcode-study",
    number,
    author,
    body: `${author}의 리뷰`,
    url: `https://github.com/DaleStudy/leetcode-study/pull/${number}#discussion_r${id}`,
    createdAt,
    isReviewComment: true,
  };
}

function scheduledEvent(cron: string, scheduledTime: number): ScheduledEvent {
  return { cron, scheduledTime } as ScheduledEvent;
}

/** waitUntil 에 넘긴 작업을 모아 두었다가 테스트에서 끝날 때까지 기다린다. */
function fakeContext() {
  const tasks: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => tasks.push(p) } as unknown as ExecutionContext;
  return { ctx, settle: () => Promise.allSettled(tasks) };
}

beforeEach(async () => {
  const service = new OperationsService(env,memory());
  env.RUNS = {idFromName:vi.fn(),get:()=>({fetch:(url:string,init:RequestInit)=>service.handle(new Request(url,init))})} as unknown as DurableObjectNamespace;
  vi.mocked(getInstallationToken).mockResolvedValue("gh-token");
  vi.mocked(getReviewAssignments).mockResolvedValue(new Map());
  vi.mocked(listMembersWithRoles).mockResolvedValue([]);
  vi.mocked(listRecentComments).mockResolvedValue([]);
  vi.mocked(generateSummary).mockResolvedValue("### 이번 주 리뷰\n좋은 리뷰가 많았어요.");
  vi.mocked(postMessageWithRoleMention).mockResolvedValue("starter-id");
  vi.mocked(createThread).mockResolvedValue("thread-id");
  // 메시지 분할은 순수 함수라 실제 구현을 쓴다.
  const actual = await vi.importActual<typeof import("./discord.js")>("./discord.js");
  vi.mocked(splitForDiscord).mockImplementation(actual.splitForDiscord);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe("collectReviewPraise", () => {
  it("기수 사이처럼 최근 병합된 풀이 PR이 없으면 null", async () => {
    vi.mocked(listRecentIssuesAndPulls).mockResolvedValue([]);
    expect(await collectReviewPraise(env, REF)).toBeNull();
  });

  it("기준 시각 뒤에 열린 PR과 달린 코멘트는 집계에서 뺀다", async () => {
    vi.mocked(listRecentIssuesAndPulls).mockResolvedValue([
      pr(1, "alice"),
      // 다음 기수의 같은 주차 PR
      pr(2, "carol", { createdAt: "2027-02-02T00:00:00Z", mergedAt: "2027-02-07T00:00:00Z" }),
    ]);
    vi.mocked(listRecentComments).mockResolvedValue([
      comment(10, 1, "bob", "2026-11-05T00:00:00Z"),
      comment(11, 1, "dave", "2026-11-20T00:00:00Z"),
    ]);

    const collection = await collectReviewPraise(env, REF);

    expect(collection?.week).toBe(1);
    expect(collection?.prCount).toBe(1);
    expect(collection?.context).toContain("bob");
    expect(collection?.context).not.toContain("dave");
  });
});

describe("월요일 cron 의 모범 리뷰 칭찬", () => {
  it("현재 기수 역할은 시작 메시지에서 한 번만 멘션하고, 본문은 스레드에 올린다", async () => {
    vi.mocked(listRecentIssuesAndPulls).mockResolvedValue([pr(1, "alice")]);
    const { ctx, settle } = fakeContext();

    await worker.scheduled(scheduledEvent("0 0 * * MON", REF), env, ctx);
    await settle();

    expect(postMessageWithRoleMention).toHaveBeenCalledTimes(1);
    const [channelId, starter] = vi.mocked(postMessageWithRoleMention).mock.calls[0];
    expect(channelId).toBe("leetcode-channel");
    expect(starter).toContain("<@&role-9>");
    expect(starter).not.toContain("<@&role-8>");

    expect(createThread).toHaveBeenCalledWith(
      "leetcode-channel",
      "starter-id",
      expect.stringContaining("WEEK 1"),
      "discord-token",
    );
    expect(postMessage).toHaveBeenCalled();
    for (const [target, content] of vi.mocked(postMessage).mock.calls) {
      expect(target).toBe("thread-id");
      expect(content).not.toContain("<@&");
    }
  });

  it("기수 사이에는 아무것도 게시하지 않는다", async () => {
    vi.mocked(listRecentIssuesAndPulls).mockResolvedValue([]);
    const { ctx, settle } = fakeContext();

    await worker.scheduled(scheduledEvent("0 0 * * MON", REF), env, ctx);
    await settle();

    expect(generateSummary).not.toHaveBeenCalled();
    expect(postMessageWithRoleMention).not.toHaveBeenCalled();
    expect(createThread).not.toHaveBeenCalled();
  });
});

describe("화요일 cron 의 블로그 순위표", () => {
  // 2026-11-10 09:00 KST, 11/02 ~ 11/08 주차 마감 다음 날
  const TUE = Date.parse("2026-11-10T00:00:00Z");

  it("지난주 월 09:00 ~ 이번 주 월 09:00 게시글로 순위표를 운영진 채널에 올린다", async () => {
    vi.mocked(listRoleMembers).mockResolvedValue(["u1"]);
    vi.mocked(collectWeeklyThreads).mockResolvedValue([
      { threadId: "t1", ownerId: "u1", createdMs: Date.parse("2026-11-05T00:00:00Z"), title: "글" },
    ]);
    vi.mocked(getEngagement).mockResolvedValue({ reactions: 2, comments: 1 });
    const { ctx, settle } = fakeContext();

    await worker.scheduled(scheduledEvent("0 0 * * TUE", TUE), env, ctx);
    await settle();

    expect(collectWeeklyThreads).toHaveBeenCalledWith(
      "guild",
      "blog-forum",
      "discord-token",
      Date.parse("2026-11-02T00:00:00Z"),
      Date.parse("2026-11-09T00:00:00Z"),
    );
    const [channelId, report] = vi.mocked(postMessage).mock.calls[0];
    expect(channelId).toBe("admin-channel");
    expect(report).toContain("블로그 11/02 - 11/08 순위");
    expect(report).toContain("<#t1>");
  });

  it("집계에 실패하면 운영진 채널에 알린다", async () => {
    vi.mocked(listRoleMembers).mockRejectedValue(new Error("rate limited"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { ctx, settle } = fakeContext();

    await worker.scheduled(scheduledEvent("0 0 * * TUE", TUE), env, ctx);
    await settle();

    expect(postMessage).toHaveBeenCalledWith(
      "admin-channel",
      expect.stringContaining("rate limited"),
      "discord-token",
    );
  });
});

describe("매일 cron 의 감사일기 스레드", () => {
  it("08:00 KST 에 그날 날짜로 감사일기 채널에 스레드를 연다", async () => {
    vi.mocked(createPublicThread).mockResolvedValue("gratitude-thread");
    const { ctx, settle } = fakeContext();

    // 2026-11-29 23:00 UTC = 2026-11-30 08:00 KST
    await worker.scheduled(scheduledEvent("0 23 * * *", Date.parse("2026-11-29T23:00:00Z")), env, ctx);
    await settle();

    expect(createPublicThread).toHaveBeenCalledWith("gratitude-channel", "2026년 11월 30일 월요일", "discord-token");
    expect(getForumPosts).not.toHaveBeenCalled();
  });
});

describe("Agent에서 주간 스레드 검토", () => {
  it.each(["daleui", "praise"])("%s 요약을 다시 만들지 않고 승인한 문안만 나누어 게시한다", async (kind) => {
    const { getProjectItems } = await import("./github.js");
    const { listMessages } = await import("./discord.js");
    vi.mocked(getProjectItems).mockResolvedValue([]);
    vi.mocked(listMessages).mockResolvedValue([]);
    vi.mocked(listRoleMembers).mockResolvedValue(["member"]);
    vi.mocked(listRecentIssuesAndPulls).mockResolvedValue([pr(1, "alice")]);
    const service = new OperationsService({
      ...env, DALEUI_CHANNEL_ID:"design", DALEUI_ROLE_ID:"ui", DALEUI_MEMBER_MAP:"[]",
    },memory());
    const [draft]=await service.command("42",{action:"preview",kind},REF);
    expect(generateSummary).toHaveBeenCalledTimes(1);
    expect(postMessageWithRoleMention).not.toHaveBeenCalled();
    const [edited]=await service.command("42",{action:"edit",id:draft.id,body:"검토한 내용".repeat(500)},REF);
    const [result]=await service.command("42",{action:"approve",id:edited.id},REF);
    expect(result.status).toBe("done");
    expect(generateSummary).toHaveBeenCalledTimes(1);
    expect(postMessageWithRoleMention).toHaveBeenCalledTimes(1);
    expect(vi.mocked(postMessage).mock.calls.length).toBeGreaterThan(1);
    for(const [channel,text] of vi.mocked(postMessage).mock.calls){
      expect(channel).toBe("thread-id");
      expect(text.length).toBeLessThanOrEqual(2000);
      expect(text).not.toContain("<@&");
    }
  });
});
