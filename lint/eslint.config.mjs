// Lint gate settings: three typed rules against forgotten waits (a promise
// that nobody waits for, a promise handed where none is expected, a wait on
// something that is not a promise). The CI job "lint" runs it from the
// repository root:
//   lint/node_modules/.bin/eslint --config lint/eslint.config.mjs src scripts
// With --config, the file patterns below are relative to the working folder.
// The linter's packages live in lint/ with their own lockfile; nothing here is
// installed on the host that runs the service.
import path from "node:path";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

const repoRoot = path.resolve(import.meta.dirname, "..");

export default defineConfig({
  files: ["src/**/*.ts", "scripts/**/*.ts"],
  plugins: { "@typescript-eslint": tseslint.plugin },
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: {
      project: ["./tsconfig.test.json"],
      tsconfigRootDir: repoRoot,
    },
  },
  linterOptions: { reportUnusedDisableDirectives: "off" },
  rules: {
    "@typescript-eslint/no-floating-promises": "error",
    "@typescript-eslint/no-misused-promises": "error",
    "@typescript-eslint/await-thenable": "error",
  },
});
