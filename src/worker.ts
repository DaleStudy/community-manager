import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { coordinator } from "./index.js";
import { OperationsService } from "./operations.js";
import type { Env } from "./types.js";

export { default } from "./index.js";

export class Operations extends WorkerEntrypoint<Env> {
  async fetch(request: Request) {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    return coordinator(this.env).fetch("https://runs/agent", { method: "POST", body: await request.text() });
  }
}

export class CommunityRuns extends DurableObject<Env> {
  private service = new OperationsService(this.env, this.ctx.storage.kv);
  fetch(request: Request) {
    return this.service.handle(request);
  }
}
