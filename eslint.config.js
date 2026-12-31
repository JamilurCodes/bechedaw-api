import js from "@eslint/js";
import importPlugin from "eslint-plugin-import";
import globals from "globals";

export default [
  {
    ignores: ["node_modules/**", "uploads/**", "coverage/**"],
  },

  js.configs.recommended,

  importPlugin.flatConfigs.recommended,

  {
    files: ["**/*.js"],

    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: globals.node,
    },

    rules: {
      "import/no-unresolved": [
        "error",
        {
          // Both packages resolve at runtime but expose non-standard entry maps.
          ignore: ["^dotenv/config$", "^pdfkit$"],
        },
      ],

      "import/named": "error",

      "no-undef": "error",

      "no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
    },
  },
];
