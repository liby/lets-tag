import { defineConfig } from "astro/config";

export default defineConfig({
  base: "/lets-tag/",
  image: { dangerouslyProcessSVG: true },
  build: { inlineStylesheets: "always" },
  devToolbar: { enabled: false },
  vite: {
    envPrefix: "VITE_",
    build: { rolldownOptions: { output: { comments: { legal: true } } } },
  },
});
