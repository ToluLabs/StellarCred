/**
 * The Postgres leg of the DB matrix points every test file at one shared
 * database (TEST_POSTGRES_URL), so parallel workers see each other's rows and
 * the aggregation/pagination assertions race. Run serially whenever a Postgres
 * URL is configured; the SQLite leg stays parallel because each file gets its
 * own database file.
 */
const usesSharedPostgres = Boolean(
  process.env.TEST_POSTGRES_URL ?? process.env.DATABASE_URL,
);

/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  ...(usesSharedPostgres ? { maxWorkers: 1 } : {}),
  preset: "ts-jest",
  testEnvironment: "node",
  roots: ["<rootDir>/src", "<rootDir>/tests"],
  testMatch: ["**/*.test.ts"],
  moduleFileExtensions: ["ts", "js", "json"],
  transform: {
    "^.+\\.tsx?$": [
      "ts-jest",
      {
        diagnostics: {
          ignoreCodes: [151002],
        },
      },
    ],
  },
};
