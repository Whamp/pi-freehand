import { defineConfig } from "deepsec/config";
import { generatedMatchersPlugin } from "./generated-matchers.js";

export default defineConfig({
  projects: [
    { id: "pi-freehand", root: ".." },
    // <deepsec:projects-insert-above>
  ],
  plugins: [generatedMatchersPlugin],
  ai: { mode: "local", provider: "local" },
  defaultAgent: "codex",
  defaultModel: "gpt-6.2-sol",
});
