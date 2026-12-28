import { beforeEach, expect, it, vi } from "vitest";
import type { Env } from "./types.js";
import { OperationsService } from "./operations.js";
import {
  createPublicThread,
  findPublicThread,
  postMessage,
  splitForDiscord,
  getForumPosts,
  assignRole,
  replyToMessage,
  addReaction,
} from "./discord.js";
import { checkSponsorship, getTeamCreatedAt, getTeamMembership, inviteToTeam } from "./github.js";
vi.mock("./discord.js");
vi.mock("./github.js");
import { memory } from "./memory.test-helper.js";
const env = {
  DISCORD_GUILD_ID: "guild",
  GRATITUDE_CHANNEL_ID: "channel",
  ROLE_TEAM_CONFIG: JSON.stringify([{ value: "team", teamSlug: "team", discordRoleId: "role" }]),
} as Env;
let service: OperationsService;
const now = Date.parse("2026-11-29T23:00Z");
const preview = (kind = "gratitude", input = {}) =>
  service.command("12", { action: "preview", kind, input }, now);
beforeEach(async () => {
  vi.resetAllMocks();
  service = new OperationsService(env, memory());
  vi.mocked(createPublicThread).mockResolvedValue("123");
  vi.mocked(splitForDiscord).mockImplementation(
    (await vi.importActual<typeof import("./discord.js")>("./discord.js")).splitForDiscord,
  );
});
it("미리보기와 취소에는 쓰기가 없고 다른 사용자와 만료된 요청을 막는다", async () => {
  const [draft] = await preview();
  const approve = { action: "approve", id: draft.id };
  await expect(service.command("13", approve, now)).rejects.toThrow();
  await expect(service.command("12", approve, now + 900001)).rejects.toThrow();
  await service.command("12", { ...approve, action: "cancel" }, now);
  await expect(service.command("12", approve, now)).rejects.toThrow();
  expect(createPublicThread).not.toHaveBeenCalled();
});
it("동일한 한국 날짜의 예약, 수동 승인, 이중 클릭은 한 번만 게시한다", async () => {
  const [draft] = await preview();
  const click = () => service.command("12", { action: "approve", id: draft.id }, now);
  await Promise.allSettled([click(), click(), service.schedule("gratitude", now)]);
  expect(createPublicThread).toHaveBeenCalledTimes(1);
  expect((await preview())[0]).toMatchObject({
    status: "done",
    url: "https://discord.com/channels/guild/123",
  });
});
it("기존 스레드가 있으면 연결한다", async () => {
  vi.mocked(findPublicThread).mockResolvedValue("old");
  expect((await preview())[0].url).toContain("/old");
  expect(createPublicThread).not.toHaveBeenCalled();
});
it("응답 유실 시 조회로 확인하기 전에는 다시 쓰지 않는다", async () => {
  vi.mocked(createPublicThread).mockRejectedValue(new Error("timeout"));
  await service.schedule("gratitude", now);
  await service.schedule("gratitude", now);
  expect(createPublicThread).toHaveBeenCalledTimes(1);
  expect((await preview())[0].status).toBe("unknown");
  vi.mocked(findPublicThread).mockResolvedValue("found");
  expect((await preview())[0].url).toContain("/found");
});

const applicant = { github: "alice", discord: "123456789012345678", team: "team", role: "team" };
function sponsor(amount = 5) {
  vi.mocked(getTeamCreatedAt).mockResolvedValue("2026-01-01");
  vi.mocked(checkSponsorship).mockResolvedValue({
    sponsored: true,
    records: [
      { createdAt: "2025-12-30", amount: 99, isOneTimePayment: true },
      { createdAt: "2026-01-01", amount, isOneTimePayment: true },
    ],
  });
  vi.mocked(getTeamMembership).mockResolvedValue(null);
  vi.mocked(inviteToTeam).mockResolvedValue("pending");
}
const approve = (id: string) => service.command("12", { action: "approve", id }, now);
it("후원 기준일과 금액을 승인할 때 다시 확인한다", async () => {
  sponsor();
  const [draft] = await preview("verify", applicant);
  expect(draft.status).toBe("ready");
  expect(JSON.stringify(draft)).not.toContain("2025-12-30");
  sponsor(4);
  expect((await approve(draft.id))[0].status).toBe("blocked");
  expect(assignRole).not.toHaveBeenCalled();
  expect(inviteToTeam).not.toHaveBeenCalled();
});
it("초대 성공 뒤 역할만 다시 부여한다", async () => {
  sponsor();
  vi.mocked(assignRole).mockRejectedValueOnce(new Error());
  const [draft] = await preview("verify", applicant);
  expect((await approve(draft.id))[0].status).toBe("failed");
  vi.mocked(getTeamMembership).mockResolvedValue("pending");
  expect((await approve(draft.id))[0].status).toBe("done");
  expect(inviteToTeam).toHaveBeenCalledTimes(1);
  expect(assignRole).toHaveBeenCalledTimes(2);
});
it("선택한 신청만 답글을 보내며 미선택 신청은 예약에서 처리한다", async () => {
  sponsor();
  const post = { author: { id: applicant.discord }, id: "a", threadId: "1", threadName: "(alice, team)" };
  vi.mocked(getForumPosts).mockResolvedValue([
    post,
    { ...post, id: "b", threadId: "2", threadName: "신청" },
    { ...post, id: "c", reactions: [{}] },
  ]);
  const plans = await preview("signup");
  expect(plans).toHaveLength(2);
  await approve(plans[0].id);
  expect(replyToMessage).toHaveBeenCalledTimes(1);
  await service.schedule("signup", now);
  expect(replyToMessage).toHaveBeenCalledTimes(2);
  expect(addReaction).toHaveBeenLastCalledWith("2", "b", "❌", env.DISCORD_TOKEN);
  expect(inviteToTeam).toHaveBeenCalledTimes(1);
});
it("수정 후 이전 승인을 폐기하고, 운영진 순위표에는 알림을 보내지 않는다", async () => {
  const { listRoleMembers, collectWeeklyThreads } = await import("./discord.js");
  vi.mocked(listRoleMembers).mockResolvedValue(["1"]);
  vi.mocked(collectWeeklyThreads).mockResolvedValue([]);
  const [draft] = await preview("ranking");
  await expect(
    service.command("12", { action: "edit", id: draft.id, body: "@everyone" }, now),
  ).rejects.toThrow();
  const [edited] = await service.command("12", { action: "edit", id: draft.id, body: "수정한 순위표" }, now);
  await expect(approve(draft.id)).rejects.toThrow();
  await approve(edited.id);
  expect(postMessage).toHaveBeenCalledWith(env.ADMIN_CHANNEL_ID, "수정한 순위표", env.DISCORD_TOKEN, false);
});

it("Discord가 두 번째 조각을 거절하면 성공한 첫 메시지는 재게시하지 않는다", async () => {
  const { listRoleMembers, collectWeeklyThreads, DiscordRejection } = await import("./discord.js");
  vi.mocked(listRoleMembers).mockResolvedValue(["1"]);
  vi.mocked(collectWeeklyThreads).mockResolvedValue([]);
  const [draft] = await preview("ranking");
  const [edited] = await service.command(
    "12",
    { action: "edit", id: draft.id, body: "가".repeat(2000) + "나" },
    now,
  );
  vi.mocked(postMessage)
    .mockResolvedValueOnce("ok")
    .mockRejectedValueOnce(new DiscordRejection())
    .mockResolvedValueOnce("ok2");
  expect((await approve(edited.id))[0].status).toBe("failed");
  expect((await approve(edited.id))[0].status).toBe("done");
  expect(postMessage).toHaveBeenCalledTimes(3);
  expect(vi.mocked(postMessage).mock.calls[1][1]).toBe(vi.mocked(postMessage).mock.calls[2][1]);
});
