// ESLint flat config. Rule ids in messages map to rules/rules.json.
import comments from "@eslint-community/eslint-plugin-eslint-comments/configs";
import simpleImportSort from "eslint-plugin-simple-import-sort";
import tseslint from "typescript-eslint";

export default tseslint.config(
  ...tseslint.configs.strictTypeChecked,
  comments.recommended,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    // An unused eslint-disable is an error, so stale suppressions can't pile up (STY-004).
    linterOptions: { reportUnusedDisableDirectives: "error" },
    plugins: { "simple-import-sort": simpleImportSort },
    rules: {
      "simple-import-sort/imports": "error", // STY-002
      // Nest modules are empty classes carrying a @Module decorator.
      "@typescript-eslint/no-extraneous-class": ["error", { allowWithDecorator: true }],
      "@typescript-eslint/naming-convention": [
        "error", // STY-003
        { selector: "default", format: ["camelCase"] },
        // PascalCase too: a constant used like a type (a constructor from a factory, a schema).
        { selector: "variable", modifiers: ["const", "global"], format: ["camelCase", "UPPER_CASE", "PascalCase"] },
        // Decorator factories (Nest's createParamDecorator, SetMetadata) are PascalCase by convention.
        { selector: "variable", modifiers: ["const", "global"], types: ["function"], format: ["camelCase", "PascalCase"] },
        // An unused parameter may be named _ (or start with _).
        { selector: "parameter", format: ["camelCase"], leadingUnderscore: "allow", filter: { regex: "^_+$", match: false } },
        { selector: "parameter", filter: { regex: "^_+$", match: true }, format: null },
        { selector: "typeLike", format: ["PascalCase"] },
        // Decorator factories (class-validator's IsEmail, Nest's custom decorators) are PascalCase by convention.
        { selector: "function", format: ["camelCase", "PascalCase"] },
        // Type properties often mirror data named elsewhere: AWS SDK shapes (TagKey),
        // wire formats (pay_to), environment variables (RRF_WEIGHT_BM25).
        { selector: "typeProperty", format: ["camelCase", "PascalCase", "snake_case", "UPPER_CASE"] },
        // DTO classes mirror the same outside data: env-var DTOs (NODE_ENV), wire fields (job_id).
        { selector: "classProperty", format: ["camelCase", "PascalCase", "snake_case", "UPPER_CASE"] },
        { selector: "objectLiteralProperty", format: null },
        { selector: "import", format: null },
      ],
      "@eslint-community/eslint-comments/require-description": "error", // STY-004
      "@eslint-community/eslint-comments/no-unlimited-disable": "error", // STY-004
      "@typescript-eslint/no-floating-promises": "error", // STY-005
      "no-console": "error", // STY-006
      complexity: ["error", 10], // STY-008
      "@typescript-eslint/no-explicit-any": "error", // STY-009
      "no-nested-ternary": "error", // STY-012
      // STY-013: a bare number says nothing about what it is. 0, 1 and -1 are
      // arithmetic; enum members, readonly class fields and number types name themselves.
      "@typescript-eslint/no-magic-numbers": [
        "error",
        { ignore: [0, 1, -1], ignoreEnums: true, ignoreReadonlyClassProperties: true, ignoreNumericLiteralTypes: true, ignoreTypeIndexes: true },
      ],
      // STY-014: a switch over a union covers every member; any other switch has a default.
      "@typescript-eslint/switch-exhaustiveness-check": ["error", { considerDefaultExhaustiveForUnions: true, requireDefaultForNonUnion: true }],
      // Passing an object literal where a class type is expected is how Nest takes
      // options (NestApplicationContextOptions) and class-validator DTOs are built.
      "@typescript-eslint/no-unsafe-class-instance-assignment": "off",
    },
  },
  {
    // Tests, wherever a project keeps them: a test prints, branches over cases, and
    // asserts with `!` and loosely typed fixtures. Production rules don't fit there.
    files: ["**/*.test.ts", "**/*-test.ts", "**/*.spec.ts", "**/test/**/*.ts", "**/tests/**/*.ts"],
    rules: {
      "no-console": "off",
      complexity: "off",
      // Tests spell out the values they check (sizes, counts, status codes).
      "@typescript-eslint/no-magic-numbers": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-return": "off",
    },
  },
  {
    // BE-001: controllers call services, never repositories or the database driver.
    files: ["**/*.controller.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          // Drivers, query builders and ORMs: all of them are the database.
          // A type-only import is no dependency on the database, so it is allowed.
          paths: ["pg", "postgres", "mysql2", "better-sqlite3", "typeorm", "@prisma/client", "knex", "kysely", "sequelize", "@mikro-orm/core", "mongoose"].map((name) => ({
            name,
            allowTypeImports: true,
            message: "BE-001: controllers call services, never the database. Move the query into a *.repository.ts and call it through a service.",
          })),
          patterns: [
            {
              group: ["**/*.repository", "**/*.repository.js", "drizzle-orm", "drizzle-orm/*"],
              allowTypeImports: true,
              message: "BE-001: controllers call services, never repositories or the database. Add a service method instead.",
            },
          ],
        },
      ],
    },
  },
);
