import { defineConfig } from "eslint/config";
import prettier from "eslint-config-prettier/flat";
import tseslint from "typescript-eslint";

const correctnessRules = new Set([
  "@typescript-eslint/await-thenable",
  "@typescript-eslint/no-floating-promises",
  "@typescript-eslint/no-misused-promises",
  "@typescript-eslint/no-unused-vars",
]);

export default defineConfig({
  files: ["src/**/*.ts", "tests/**/*.ts"],
  extends: [
    // Keep the preset’s TypeScript setup and enable only the selected correctness rules.
    ...tseslint.configs.recommendedTypeChecked.map(({ rules, ...config }) => ({
      ...config,
      ...(rules && {
        rules: Object.fromEntries(
          Object.entries(rules).filter(([rule]) => correctnessRules.has(rule)),
        ),
      }),
    })),
    prettier,
  ],
  languageOptions: {
    parserOptions: { projectService: true },
  },
  rules: {
    "@typescript-eslint/no-unused-vars": [
      "error",
      { ignoreRestSiblings: true },
    ],
    "@typescript-eslint/switch-exhaustiveness-check": "error",
  },
});
