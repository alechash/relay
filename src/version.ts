import { operations } from "./ops";
import { jsonSchema } from "./ops/run";
import { SCHEMA_VERSION } from "./db";

/**
 * API_VERSION is the /api/v1 contract. Within v1, changes are additive only: new operations, new
 * optional inputs, new response fields. Clients must ignore unknown fields and unknown enum values.
 * Anything breaking ships as /api/v2.
 */
export const API_VERSION = 1;

let cached: string | undefined;
/**
 * Server version, `1.<operation count>.<hash>`. Changes whenever any operation's name, access or
 * input/output schema changes, so clients that cache tool lists or generated code can tell.
 */
export function serverVersion(): string {
  if (cached) return cached;
  const sig = JSON.stringify(operations.map((o) => [o.name, o.access, jsonSchema(o.input), o.output ? jsonSchema(o.output, "output") : null]));
  let h = 2166136261;
  for (let i = 0; i < sig.length; i++) h = Math.imul(h ^ sig.charCodeAt(i), 16777619);
  return (cached = `${API_VERSION}.${operations.length}.${(h >>> 0).toString(36)}`);
}

export const versionInfo = () => ({ api_version: API_VERSION, server_version: serverVersion(), schema_version: SCHEMA_VERSION });
