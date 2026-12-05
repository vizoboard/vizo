import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations, DEV_LOGIN: "true", PUBLIC_URL: "http://localhost", ALLOWED_HOSTNAMES: "", GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", STRIPE_SECRET_KEY: "rk_test_dummy", STRIPE_WEBHOOK_SECRET: "whsec_test" },
        },
      }),
    ],
    test: { setupFiles: ["./test/setup.ts"] },
  };
});
