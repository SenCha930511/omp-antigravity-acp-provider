import { test } from "node:test";
import assert from "node:assert/strict";
import { redactSensitiveText } from "../extension/redact.ts";

const SENSITIVE_QUERY_KEYS = [
  "access_token",
  "refresh_token",
  "client_secret",
  "id_token",
  "api_key",
  "password",
  "code",
  "code_challenge",
  "code_verifier",
  "state",
  "token",
];

test("masks sensitive URL query values", () => {
  for (const key of SENSITIVE_QUERY_KEYS) {
    const url = `https://accounts.example.com/cb?${key}=sekrit-value&next=1`;
    assert.equal(redactSensitiveText(url), `https://accounts.example.com/cb?${key}=***&next=1`, key);
  }
});

test("masks URL userinfo credentials", () => {
  assert.equal(redactSensitiveText("https://user:pass@example.com/x"), "https://***@example.com/x");
  assert.equal(redactSensitiveText("postgres://dbuser:sekrit@db.internal:5432/app"), "postgres://***@db.internal:5432/app");
});

test("masks bearer tokens", () => {
  assert.equal(redactSensitiveText("Authorization: Bearer ya29.a0ARrdaM-9x"), "Authorization: Bearer ***");
});

test("masks bare and quoted OAuth pairs", () => {
  assert.equal(redactSensitiveText("code_challenge=KxYz123abc"), "code_challenge=***");
  assert.equal(redactSensitiveText("code_challenge: KxYz123abc"), "code_challenge: ***");
  assert.equal(redactSensitiveText('{"access_token":"ya29.xyz","ok":true}'), '{"access_token":"***","ok":true}');
  assert.equal(redactSensitiveText("'refresh_token': 'rt42'"), "'refresh_token': \"***\"");
});

test("masks camelCase, hyphenated, header and bare token shapes", () => {
  assert.equal(redactSensitiveText('{"apiKey":"secret"}'), '{"apiKey":"***"}');
  assert.equal(redactSensitiveText('{\\"access_token\\":\\"ya29.esc\\",\\"refresh_token\\":\\"ref_esc\\",\\"client_secret\\":\\"GOCSPX-mySecretClientKey12345\\"}'),
    '{\\"access_token\\":\\"***\\",\\"refresh_token\\":\\"***\\",\\"client_secret\\":\\"***\\"}');
  assert.equal(redactSensitiveText("api-key=secret"), "api-key=***");
  assert.equal(redactSensitiveText("accessToken: secret"), "accessToken: ***");
  assert.equal(redactSensitiveText("Authorization: Basic dXNlcjpwYXNz"), "Authorization: Basic ***");
  assert.equal(redactSensitiveText("Authorization: Token my_secret_token"), "Authorization: Token ***");
  assert.equal(redactSensitiveText("Authorization: raw_secret failed"), "Authorization: *** failed");
  assert.equal(redactSensitiveText("Cookie: SID=abc; HSID=def"), "Cookie: ***");
  assert.equal(redactSensitiveText('{"authorization":"Bearer ya29.secret"}'), '{"authorization":"***"}');
  assert.equal(redactSensitiveText("upstream returned ya29.a0ARrdaM-9x"), "upstream returned ***");
  assert.equal(redactSensitiveText("refresh 1//0g-abc_DEF"), "refresh ***");
  assert.equal(redactSensitiveText("secret GOCSPX-mySecretClientKey12345"), "secret ***");
  assert.equal(redactSensitiveText("key AIzaSyDUMMYKEY1234567890"), "key ***");
  assert.equal(redactSensitiveText("tok sk-antigravity123456"), "tok ***");
  assert.equal(redactSensitiveText("npm npm_1234567890abcdef"), "npm ***");
  assert.equal(redactSensitiveText("gh ghp_1234567890abcdef"), "gh ***");
  assert.equal(redactSensitiveText("https://oauth_secret_token@example.com/api"), "https://***@example.com/api");
  assert.equal(redactSensitiveText("http://localhost:8080/callback#code=4/0AeanS0secret&state=xyz123"),
    "http://localhost:8080/callback#code=***&state=***");
});

test("masks quoted, Digest, Token, and ApiKey Authorization headers", () => {
  assert.equal(redactSensitiveText('Authorization: "Bearer another-secret-654321"'), 'Authorization: "Bearer ***"');
  assert.equal(redactSensitiveText("Authorization: 'Basic dXNlcjpwYXNz'"), "Authorization: 'Basic ***'");
  assert.equal(redactSensitiveText('Authorization: "raw_secret" x'), 'Authorization: "***" x');
  assert.equal(redactSensitiveText('Authorization: Digest username="u", response="secret"'), "Authorization: Digest ***");
  assert.equal(redactSensitiveText("Authorization: Token my_secret_token"), "Authorization: Token ***");
  assert.equal(redactSensitiveText("Authorization: ApiKey secret123"), "Authorization: ApiKey ***");
  assert.equal(redactSensitiveText('Authorization: Bearer "secret with space"'), "Authorization: Bearer ***");
});

test("keeps diagnostics with ambiguous keys intact", () => {
  assert.equal(redactSensitiveText("process exited with failure, exit code=1"), "process exited with failure, exit code=1");
  assert.equal(redactSensitiveText("state=running"), "state=running");
  assert.equal(redactSensitiveText("token expired, sign in again"), "token expired, sign in again");
});

test("empty and null input return an empty string", () => {
  assert.equal(redactSensitiveText(""), "");
  assert.equal(redactSensitiveText(null), "");
  assert.equal(redactSensitiveText(undefined), "");
});

test("masks quoted values with backslash-escaped quotes and unclosed quotes through end of line", () => {
  assert.equal(redactSensitiveText('Authorization: "Bearer abc\\"def"'), 'Authorization: "Bearer ***"');
  assert.equal(redactSensitiveText("Authorization: 'Bearer abc\\'def'"), "Authorization: 'Bearer ***'");
  assert.equal(redactSensitiveText('Authorization: Bearer "abc\\"def"'), "Authorization: Bearer ***");
  assert.equal(redactSensitiveText('Authorization: Bearer "abc'), "Authorization: Bearer ***");
  assert.equal(redactSensitiveText('Bearer "abc\\"def"'), "Bearer ***");
  assert.equal(redactSensitiveText('access_token: "abc\\"def"'), "access_token: ***");
});

test("masks quoted Authorization containing inner apostrophe and double-encoded access_token containing escaped quotes", () => {
  const header = redactSensitiveText('Authorization: "Bearer abc\'def"');
  assert.equal(header, 'Authorization: "Bearer ***"');
  assert.doesNotMatch(header, /abc|def/);

  const nested = redactSensitiveText(JSON.stringify({
    payload: JSON.stringify({ access_token: 'tok"tail-secret' }),
  }));
  assert.equal(nested, '{"payload":"{\\"access_token\\":\\"***\\"}"}');
  assert.doesNotMatch(nested, /tail-secret|tok\\?"/);
});
