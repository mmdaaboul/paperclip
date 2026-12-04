import { describe, expect, it } from "vitest";
import { redactRunnerCredentialKeys, runnerSensitiveKey, RUNNER_REDACTED } from "./runner-credential-keys.js";

// Cases mirror runner-core/src/durable/state.rs tests for sensitive_key and
// protocol_authorization_boundary (goal_usage_fields_are_not_mistaken_for_credentials,
// protocol_authorization_boundary_is_not_redacted_as_a_credential, the
// openai_api_key/clientSecret/refreshToken redaction cases).
describe("Runner credential-key redaction parity", () => {
  it.each([
    ["apiKey", "x", true], ["api_key", "x", true], ["API-KEY", "x", true], ["apiKeyValue", "x", true], ["openai_api_key", "x", true],
    ["openaiApiKey", "x", true], ["clientSecret", "x", true], ["refreshToken", "x", true], ["accessToken", "secret-value", true],
    ["authorization", "Bearer x", true], ["cookieHeader", "x", true], ["passwordProduction", "x", true], ["webhookSecretPrimary", "x", true],
    ["privateKey", "x", true], ["connectionString", "x", true], ["credentials", {}, true], ["apiKey", { type: "string" }, true],
    ["tokenBudgetControl", true, false], ["tokenBudgetControl", "x", true],
    ["tokenBudget", 4096, false], ["tokensUsed", 128, false], ["tokenBudget", null, false], ["tokensUsed", "synthetic credential", true],
    ["inputTokens", 12, false], ["inputTokens", "12", true], ["cachedReadTokens", 3, false],
    ["credentialConnectionId", "uuid", false], ["applicationId", "uuid", false], ["tokenizer", "x", false], ["value", "x", false],
    ["description", "Use your apiKey", false], ["schema", {}, false], ["status", "ok", false],
  ] as const)("%s (%j) sensitive=%s", (key, value, sensitive) => {
    expect(runnerSensitiveKey(key, value)).toBe(sensitive);
  });

  it("keeps authorization boundaries, redacts credential keys at any depth and leaves text alone", () => {
    const value = {
      authorizationBoundary: "active_task",
      nested: { authorizationBoundary: "Bearer secret-value" },
      authorization: "Bearer secret-value",
      schema: { type: "object", properties: { apiKey: { type: "string", minLength: 1 }, applicationId: { type: "string", format: "uuid" } } },
      list: [{ password: "x" }, "plain text with token=abc"],
      count: 3, flag: false, missing: null,
    };
    expect(redactRunnerCredentialKeys(value)).toEqual({
      authorizationBoundary: "active_task",
      // Not a credential key: the Runner's own text redaction handles this value.
      nested: { authorizationBoundary: "Bearer secret-value" },
      authorization: RUNNER_REDACTED,
      schema: { type: "object", properties: { apiKey: RUNNER_REDACTED, applicationId: { type: "string", format: "uuid" } } },
      list: [{ password: RUNNER_REDACTED }, "plain text with token=abc"],
      count: 3, flag: false, missing: null,
    });
    // Idempotent: the Runner's own key pass finds nothing left to change.
    expect(redactRunnerCredentialKeys(redactRunnerCredentialKeys(value))).toEqual(redactRunnerCredentialKeys(value));
  });
});
