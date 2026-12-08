export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ADMIN_TOKEN?: string;
  OWNER_NAME?: string;
  /** "1" in tests: every response is checked against its declared output schema. */
  VALIDATE_OUTPUT?: string;
}
