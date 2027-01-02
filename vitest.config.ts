import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        // Worker 코드는 wrangler.jsonc의 호환성 날짜로 실제 런타임(workerd)에서 검증한다
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            // AI 바인딩은 원격 전용이라 켜 두면 로그인 없는 CI에서 풀이 시작하지 못한다
            remoteBindings: false,
          }),
        ],
        test: { name: "worker", include: ["src/**/*.test.ts"] },
      },
      {
        // scripts/는 로컬에서 Node로 실행하는 스크립트다
        test: { name: "scripts", include: ["scripts/**/*.test.ts"], environment: "node" },
      },
    ],
  },
});
