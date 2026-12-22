import { defineConfig } from "vitest/config";

// React Router / Cloudflare の Vite プラグインと競合させないため設定を分離する
export default defineConfig({
  test: {
    environment: "node",
    include: ["app/**/*.test.ts", "workers/**/*.test.ts"],
  },
});
