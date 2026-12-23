import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    environment: "node",
    include: ["service/test/**/*.test.ts"],
    // Integration files share one DynamoDB Local, so a test with many table calls can pass 5 s.
    testTimeout: 20_000,
  },
});
