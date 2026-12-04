/**
 * The Runner's credential-key redaction, applied to a semantic tool result
 * before the result is handed to paperclip-runnerd.
 *
 * paperclip-runnerd records each settled external-provider operation as a
 * durable event. Before saving it, the Runner replaces the value of every
 * credential-named key with "[REDACTED]" and refuses the event if that changed
 * anything under an identity-named key (`schema`, `type`, `status`, `*Id`, ...).
 * A refusal ends the Runner process (CAR-82: a search_api result documenting an
 * `apiKey` request property inside an OpenAPI `schema` object).
 *
 * Applying the same key rule here first gives the Runner a value its key
 * redaction leaves unchanged. The Dot receives what the Runner would have
 * stored; the Runner's own check is unchanged and still fails closed.
 *
 * Exact port of `sensitive_key`, `protocol_authorization_boundary` and
 * `sanitized_object_field` in runner-core/src/durable/state.rs. Text-based
 * redaction of string values stays with the Runner.
 */
export const RUNNER_REDACTED = "[REDACTED]";

const CREDENTIAL_SUFFIXES = ["value", "header", "production", "prod", "development", "dev", "test", "staging", "primary", "secondary"];
const CREDENTIAL_NEEDLES = ["authorization", "authorizationcode", "bearer", "browsercode", "cookie", "connectionstring", "jwt", "loginurl",
  "password", "passwords", "passwd", "privatekey", "secret", "secrets", "token", "ticket", "apikey", "credential", "credentials"];
const NUMERIC_TOKEN_COUNTERS = new Set(["inputtokens", "outputtokens", "cachereadtokens", "cachewritetokens", "cachedreadtokens",
  "cachedwritetokens", "thoughttokens", "totaltokens", "pretokens", "posttokens"]);
const AUTHORIZATION_BOUNDARIES = new Set(["company", "actor", "active_task", "grant", "governed_action", "lock", "revision"]);

const isNumber = (value: unknown) => typeof value === "number";
// Rust uses to_ascii_lowercase / eq_ignore_ascii_case: only ASCII letters change.
const asciiLower = (text: string) => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

export function runnerSensitiveKey(key: string, value: unknown): boolean {
  const normalized = asciiLower(key).replace(/[-_]/g, "");
  if (normalized === "tokenbudgetcontrol") return typeof value !== "boolean";
  if (normalized === "tokenbudget" || normalized === "tokensused") return !isNumber(value) && value !== null;
  if (NUMERIC_TOKEN_COUNTERS.has(normalized)) return !isNumber(value);
  const suffix = CREDENTIAL_SUFFIXES.find(candidate => normalized.endsWith(candidate));
  const credentialName = suffix === undefined ? normalized : normalized.slice(0, normalized.length - suffix.length);
  return CREDENTIAL_NEEDLES.some(needle => credentialName.endsWith(needle));
}

function protocolAuthorizationBoundary(key: string, value: unknown): boolean {
  return asciiLower(key) === "authorizationboundary" && typeof value === "string" && AUTHORIZATION_BOUNDARIES.has(value);
}

export function redactRunnerCredentialKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactRunnerCredentialKeys);
  if (value === null || typeof value !== "object") return value;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    output[key] = protocolAuthorizationBoundary(key, entry) ? entry
      : runnerSensitiveKey(key, entry) ? RUNNER_REDACTED
      : redactRunnerCredentialKeys(entry);
  }
  return output;
}
