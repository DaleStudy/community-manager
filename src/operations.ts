import type { Env } from "./types.js";
import {
  applications,
  check,
  kinds,
  prepare,
  teams,
  type Applicant,
  type Content,
  type Kind,
} from "./plans.js";
import { getInstallationToken, getTeamMembership, inviteToTeam } from "./github.js";
import {
  DiscordRejection,
  findPublicThread,
  addReaction,
  assignRole,
  createPublicThread,
  createThread,
  postMessage,
  postMessageWithRoleMention,
  replyToMessage,
  splitForDiscord,
} from "./discord.js";
import { computeWeekWindow } from "./blog.js";

type Status = "ready" | "blocked" | "cancelled" | "running" | "done" | "failed" | "unknown";
type Run = Content & {
  id: string;
  key: string;
  actor: string;
  kind: Kind;
  time: number;
  expires: number;
  status: Status;
  steps: string[];
  url?: string;
  sent?: number;
  thread?: string;
  message?: string;
  pending?: string;
};
type Command = { action: string; kind?: string; input?: Partial<Applicant>; id?: string; body?: string };
const day = 86400000;
const editable = ["publish", "ranking", "daleui", "praise"];
const mentions = (body: string): string[] => body.match(/<@!?\d+>/g) ?? [];
function period(kind: Kind, time: number) {
  const monday = computeWeekWindow(time).thisMonday9Utc;
  const start = monday + (kind === "daleui" ? 5 * day - 3600000 : 0);
  if (kind === "gratitude" || kind === "verify") return Math.floor((time + 32400000) / day);
  return start > time ? start - 7 * day : start;
}
export class Conflict extends Error {}

export class OperationsService {
  constructor(
    private env: Env,
    private kv: SyncKvStorage,
  ) {}
  private save(run: Run) {
    this.kv.put(run.id, run);
    return run;
  }
  private previous(key: string) {
    const id = this.kv.get<string>("job:" + key);
    if (id) return this.kv.get<Run>(id);
  }
  private link(channel: string) {
    return "https://discord.com/channels/" + this.env.DISCORD_GUILD_ID + "/" + channel;
  }
  private draft(actor: string, kind: Kind, time: number, key: string, content: Content): Run {
    const status = content.existing ? "done" : content.blocked ? "blocked" : "ready";
    const run: Run = {
      ...content,
      actor,
      kind,
      time,
      key,
      status,
      id: "run:" + time + ":" + crypto.randomUUID(),
      expires: time + 900000,
      steps: [],
    };
    if (content.existing) {
      run.url = this.link(content.existing);
      run.steps.push("기존 스레드 연결");
      this.kv.put("job:" + key, run.id);
    }
    return this.save(run);
  }
  private async preview(actor: string, kind: Kind, time: number, input?: Partial<Applicant>): Promise<Run[]> {
    if (kind === "signup") {
      const results: Run[] = [];
      for (const post of await applications(this.env)) {
        const key = "signup:" + post.id;
        try {
          const last = this.previous(key);
          results.push(last ?? this.draft(actor, kind, time, key, await check(this.env, post.input, post)));
        } catch {
          results.push(
            this.draft(actor, kind, time, key, {
              channel: post.threadId,
              post: post.id,
              blocked: true,
              reason: "신청 조회 실패",
              body: "다음 예약에서 다시 확인합니다.",
            }),
          );
        }
      }
      return results;
    }
    const slot = period(kind, time);
    if (kind === "verify") {
      if (!input) throw new Conflict();
      const content = await check(this.env, input as Applicant);
      const key = [kind, slot, input.github?.toLowerCase(), input.discord, input.team, input.role].join(":");
      const previous = this.previous(key);
      if (previous?.status === "failed" && (previous.actor !== actor || time >= previous.expires)) {
        return [this.draft(actor, kind, time, key, content)];
      }
      return [
        content.blocked
          ? this.draft(actor, kind, time, key, content)
          : (previous ?? this.draft(actor, kind, time, key, content)),
      ];
    }
    const key = kind + ":" + slot;
    const last = this.previous(key);
    if (last?.status === "failed" && actor !== "cron" && (last.actor !== actor || time >= last.expires)) {
      return [
        this.save({
          ...last,
          id: "run:" + time + ":" + crypto.randomUUID(),
          actor,
          time,
          expires: time + 900000,
        }),
      ];
    }
    if (last && !(kind === "gratitude" && (last.status === "unknown" || last.status === "running")))
      return [last];
    const content = await prepare(this.env, kind, kind === "publish" || kind === "ranking" ? slot : time);
    if (last && !content?.existing) return [last];
    return content ? [this.draft(actor, kind, time, key, content)] : [];
  }
  async command(actor: string, command: Command, time = Date.now()): Promise<Run[]> {
    if (!/^\d+$/.test(actor)) throw new Conflict();
    const { action, id, body, kind } = command;
    if (action === "history") {
      return [...this.kv.list<Run>({ prefix: "run:", reverse: true, limit: 120 })]
        .map(([, r]) => r)
        .filter((r) => r.actor === actor || !["ready", "cancelled", "blocked"].includes(r.status))
        .slice(0, 40);
    }
    if (action === "preview" && kinds.some((k) => k === kind))
      return this.preview(actor, kind as Kind, time, command.input);
    const run = id?.startsWith("run:") && this.kv.get<Run>(id);
    if (!run || run.actor !== actor || !["ready", "failed"].includes(run.status)) throw new Conflict();
    if (action === "cancel" && run.status === "ready") return [this.save({ ...run, status: "cancelled" })];
    if (
      time >= run.expires ||
      (run.kind !== "signup" && period(run.kind, time) !== period(run.kind, run.time))
    )
      throw new Conflict();
    if (
      action === "edit" &&
      run.status === "ready" &&
      editable.includes(run.kind) &&
      body?.trim() &&
      body.length <= 12000
    ) {
      if (/<@&|@everyone|@here/.test(body) || mentions(body).some((m) => !mentions(run.body).includes(m)))
        throw new Conflict();
      this.save({ ...run, status: "cancelled" });
      return [this.draft(actor, run.kind, time, run.key, { ...run, body: body.trim() })];
    }
    if (action !== "approve") throw new Conflict();
    return [await this.execute(run)];
  }
  async schedule(kind: Exclude<Kind, "verify">, time: number) {
    if (kind === "signup") {
      for (const [id, old] of this.kv.list<Run>({
        prefix: "run:",
        end: "run:" + (time - 30 * day),
        limit: 100,
      })) {
        if (this.kv.get("job:" + old.key) === id) this.kv.delete("job:" + old.key);
        this.kv.delete(id);
      }
    }
    let runs: Run[];
    try {
      runs = await this.preview("cron", kind, time);
    } catch (error) {
      if (kind === "ranking")
        await postMessage(
          this.env.ADMIN_CHANNEL_ID,
          "⚠️ 블로그 순위 집계에 실패했습니다: " +
            (error instanceof Error ? error.message.slice(0, 300) : "조회 오류"),
          this.env.DISCORD_TOKEN,
        );
      throw error;
    }
    for (const run of runs) {
      if (run.status === "ready" || run.status === "failed") await this.execute(run);
    }
  }
  async verify(input: Applicant) {
    const [run] = await this.preview("discord", "verify", Date.now(), input);
    const result = run.status === "ready" || run.status === "failed" ? await this.execute(run) : run;
    return result.status === "done" || result.status === "blocked"
      ? result.body
      : "⚠️ 가입 처리 결과를 확인해 주세요.";
  }
  private async execute(run: Run): Promise<Run> {
    const previous = this.previous(run.key);
    if (
      previous?.status === "failed" &&
      previous.id !== run.id &&
      (run.kind === "signup" ||
        previous.body !== run.body ||
        previous.starter !== run.starter ||
        previous.sent !== run.sent ||
        previous.message !== run.message ||
        previous.thread !== run.thread)
    ) {
      return previous;
    }
    if (previous && previous.status !== "failed") {
      if (previous.id !== run.id) this.save({ ...run, status: "cancelled" });
      return previous;
    }
    // 같은 길드의 모든 요청이 첫 await 전에 이 키를 선점한다.
    this.kv.put("job:" + run.key, run.id);
    run.status = "running";
    this.save(run);
    try {
      if (run.kind === "signup" || run.kind === "verify") await this.join(run);
      else await this.publish(run);
      run.status = "done";
    } catch (error) {
      if (error instanceof DiscordRejection) {
        run.steps.push(run.pending + " 요청 거절 · Discord 권한과 제한 확인");
        delete run.pending;
      }
      if (error instanceof Conflict) {
        run.status = "blocked";
        run.steps.push("대상 또는 조건 변경 · 다시 미리보기");
        this.kv.delete("job:" + run.key);
      } else {
        run.status = run.pending ? "unknown" : "failed";
        if (!(error instanceof DiscordRejection))
          run.steps.push(
            run.pending ? run.pending + " 결과 확인 필요 · 자동 반복 중지" : "조회 또는 권한 처리 실패",
          );
      }
    }
    return this.save(run);
  }
  private async send<T>(run: Run, label: string, write: () => Promise<T>) {
    run.pending = label;
    this.save(run);
    const result = await write();
    delete run.pending;
    run.steps.push(label + " 완료");
    return result;
  }
  private async publish(run: Run) {
    const env = this.env;
    const destinations: Partial<Record<Kind, string>> = {
      gratitude: env.GRATITUDE_CHANNEL_ID,
      publish: env.BLOG_STUDY_CHANNEL_ID,
      ranking: env.ADMIN_CHANNEL_ID,
      daleui: env.DALEUI_CHANNEL_ID,
      praise: env.LEETCODE_CHANNEL_ID,
    };
    if (run.channel !== destinations[run.kind]) throw new Conflict();
    const role = run.kind === "daleui" ? env.DALEUI_ROLE_ID : teams(env).slice(-1)[0]?.discordRoleId;
    if (run.starter && !run.starter.includes("<@&" + role + ">")) throw new Conflict();
    const token = env.DISCORD_TOKEN;
    const { channel, body, starter, title } = run;
    if (run.kind === "gratitude") {
      const thread =
        (await findPublicThread(env.DISCORD_GUILD_ID, channel, body, token)) ??
        (await this.send(run, "공개 스레드", () => createPublicThread(channel, body, token)));
      run.url = this.link(thread);
      return;
    }
    if (starter && title) {
      run.message ??= await this.send(run, "역할 멘션", () =>
        postMessageWithRoleMention(channel, starter, token),
      );
      run.thread ??= await this.send(run, "스레드", () => createThread(channel, run.message!, title, token));
      run.url = this.link(run.thread);
    }
    const target = run.thread ?? channel;
    for (const chunk of splitForDiscord(body).slice(run.sent ?? 0)) {
      const id = await this.send(run, "본문 게시", () =>
        postMessage(target, chunk, token, run.kind !== "ranking"),
      );
      run.sent = (run.sent ?? 0) + 1;
      run.url ??= this.link(target) + "/" + id;
    }
  }
  private async join(run: Run) {
    const env = this.env;
    const post = run.post
      ? (await applications(env)).find((p) => p.id === run.post && p.threadId === run.channel)
      : undefined;
    if (run.post && !post) throw new Conflict();
    const input = post?.input ?? run.applicant;
    if (!input) throw new Conflict();
    const fresh = await check(env, input, post);
    if (
      JSON.stringify([fresh.applicant, fresh.grant, fresh.body]) !==
      JSON.stringify([run.applicant, run.grant, run.body])
    )
      throw new Conflict();
    if (run.grant) {
      const lock = "grant:" + run.grant.slug + ":" + input.github.toLowerCase();
      const held = this.kv.get<number>(lock);
      if (held && held > Date.now()) throw new Error("이미 가입 처리 중");
      this.kv.put(lock, Date.now() + 120000);
      try {
        const { slug, roleId } = run.grant;
        const token = await getInstallationToken(env);
        const state =
          (await getTeamMembership(env.GITHUB_ORG, slug, input.github, token)) ??
          (await inviteToTeam(env.GITHUB_ORG, slug, input.github, token));
        const result = state === "active" ? "GitHub 팀 가입 완료" : "GitHub 초대 수락 대기";
        if (!run.steps.includes(result)) run.steps.push(result);
        this.save(run);
        if (!run.steps.includes("Discord 역할 부여 완료")) {
          await assignRole(env.DISCORD_GUILD_ID, input.discord, roleId, env.DISCORD_TOKEN);
          run.steps.push("Discord 역할 부여 완료");
          this.save(run);
        }
      } finally {
        this.kv.delete(lock);
      }
    }
    if (run.post) {
      run.url = this.link(run.channel) + "/" + run.post;
      if (!run.steps.includes("답글 완료")) {
        await this.send(run, "답글", () =>
          replyToMessage(run.channel, run.post!, run.body, env.DISCORD_TOKEN),
        );
        this.save(run);
      }
      const emoji = run.grant ? "✅" : "❌";
      await addReaction(run.channel, run.post, emoji, env.DISCORD_TOKEN);
      run.steps.push(emoji + " 반응 완료");
    }
  }
  async handle(request: Request) {
    const path = new URL(request.url).pathname;
    const data = await request.json<
      { actor: string; command: Command; kind: Exclude<Kind, "verify">; time: number } & Applicant
    >();
    if (path === "/schedule") {
      await this.schedule(data.kind, data.time);
      return new Response(null, { status: 204 });
    }
    if (path === "/verify") return new Response(await this.verify(data));
    if (path !== "/agent" || !data.command) return new Response(null, { status: 400 });
    try {
      const runs = (await this.command(data.actor, data.command)).map(
        ({ key, thread, message, existing, pending, ...run }) => ({ ...run, own: run.actor === data.actor }),
      );
      return Response.json({ runs, teams: teams(this.env).map((t) => t.value) });
    } catch (error) {
      return Response.json(
        {
          error:
            error instanceof Conflict
              ? "대상이나 승인 기한을 확인하고 다시 미리보기 해 주세요."
              : "자료를 조회하지 못했어요. 잠시 후 다시 시도해 주세요.",
        },
        { status: error instanceof Conflict ? 409 : 502 },
      );
    }
  }
}
