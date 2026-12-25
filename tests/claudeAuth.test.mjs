import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeEnv, isLoginError } from "../server/src/agent/session.ts";

test("claude auth: sign-in errors are told apart from token counts and limits", () => {
  assert.equal(isLoginError("Not logged in · Please run /login"), true);
  assert.equal(isLoginError("OAuth token has expired. Please obtain a new token or refresh your existing token."), true);
  assert.equal(isLoginError("API Error: 401 authentication_error"), true);
  assert.equal(isLoginError("prompt is too long: 210000 tokens > 200000 maximum"), false);
  assert.equal(isLoginError("input length and max_tokens exceed context limit"), false);
  assert.equal(isLoginError("Claude AI usage limit reached"), false);
});

test("claude auth: the long-lived token goes to the CLI only when it is set", () => {
  assert.equal(claudeEnv("").CLAUDE_CODE_OAUTH_TOKEN, process.env.CLAUDE_CODE_OAUTH_TOKEN);
  assert.equal(claudeEnv("  sk-ant-oat01-example  ").CLAUDE_CODE_OAUTH_TOKEN, "sk-ant-oat01-example");
  assert.equal(claudeEnv(undefined).CLAUDE_AGENT_SDK_CLIENT_APP, "robo/0.1.0");
});
