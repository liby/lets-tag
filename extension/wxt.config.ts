import { defineConfig } from "wxt";

export default defineConfig({
  imports: false,
  // Off WXT's default 3000, which other local dev servers often hold.
  dev: { server: { port: 3100, strictPort: true } },
  manifest: ({ browser }) => ({
    name: "红叉区成分表",
    description: "在 NGA 英雄联盟版面，想查谁的成分，就把鼠标移到谁的昵称上。仅供娱乐。",
    permissions: ["storage", "unlimitedStorage", "alarms"],
    host_permissions: [`${new URL(process.env.WXT_API_BASE ?? "http://localhost:7457").origin}/*`],
    ...(browser === "firefox" && {
      browser_specific_settings: {
        gecko: {
          id: "lets-tag@liby.github.io",
          // Firefox 140, and 142 on Android, are the first to read data_collection_permissions.
          strict_min_version: "140.0",
          // Uploading the replies a reader sees is how the shared label table gets built.
          data_collection_permissions: { required: ["websiteContent"] },
        },
        gecko_android: { strict_min_version: "142.0" },
      },
    }),
  }),
});
