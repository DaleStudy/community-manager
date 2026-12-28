import type { Env } from "./types.js";
import { verifySignature } from "./discord.js";
export { collectDaleuiUpdate, collectReviewPraise } from "./plans.js";

export function coordinator(env: Env) {
  return env.RUNS.get(env.RUNS.idFromName(env.DISCORD_GUILD_ID));
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const signature = request.headers.get("X-Signature-Ed25519") ?? "";
    const timestamp = request.headers.get("X-Signature-Timestamp") ?? "";
    const body = await request.text();

    const isValid = await verifySignature(env.DISCORD_PUBLIC_KEY, signature, timestamp, body);
    if (!isValid) {
      return new Response("Unauthorized", { status: 401 });
    }

    const interaction = JSON.parse(body);

    // PING
    if (interaction.type === 1) {
      return Response.json({ type: 1, message: "PONG - Worker is alive" });
    }

    // APPLICATION_COMMAND
    if (interaction.type === 2) {
      ctx.waitUntil(
        handleVerify(interaction, env)
          .then((message) => editFollowup(env.DISCORD_APPLICATION_ID, interaction.token, message))
          .catch(() =>
            editFollowup(env.DISCORD_APPLICATION_ID, interaction.token, "⚠️ 가입 처리 결과를 확인해 주세요."),
          ),
      );
      return Response.json({ type: 5 });
    }

    return new Response("Unknown interaction type", { status: 400 });
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    const jobs: Record<string, string[]> = {
      "0 0 * * MON": ["publish", "praise"],
      "0 0 * * TUE": ["ranking"],
      "0 23 * * FRI": ["daleui"],
      "0 23 * * *": ["gratitude"],
      "*/20 * * * *": ["signup"],
    };
    for (const kind of jobs[event.cron] ?? []) {
      ctx.waitUntil(
        coordinator(env)
          .fetch("https://runs/schedule", {
            method: "POST",
            body: JSON.stringify({ kind, time: event.scheduledTime }),
          })
          .then((res) => {
            if (!res.ok) throw new Error(kind + " 예약 실행 실패");
          }),
      );
    }
  },
};

async function editFollowup(applicationId: string, token: string, content: string): Promise<void> {
  await fetch(`https://discord.com/api/v10/webhooks/${applicationId}/${token}/messages/@original`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });
}

async function handleVerify(interaction: any, env: Env): Promise<string> {
  const options = interaction.data?.options ?? [];
  const githubUsername = options.find((o: any) => o.name === "github_username")?.value as string;
  const roleValue = options.find((o: any) => o.name === "role")?.value as string;
  const teamValue = options.find((o: any) => o.name === "team")?.value as string;
  const discordUserId = options.find((o: any) => o.name === "discord_user_id")?.value as string;

  const res = await coordinator(env).fetch("https://runs/verify", {
    method: "POST",
    body: JSON.stringify({
      github: githubUsername,
      role: roleValue,
      team: teamValue,
      discord: discordUserId,
    }),
  });
  return res.ok ? res.text() : "⚠️ 가입 처리 결과를 확인해 주세요.";
}
