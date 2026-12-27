// Structural redaction of OAuth material from diagnostic text. Only fixed key
// lists and URL/Bearer shapes are masked, so failure keywords such as "quota"
// or "timeout" survive. Bare `code`, `state` and `token` pairs are deliberately
// not masked outside URLs; diagnostics like `exit code=1` must stay intact.

const MASK = "***";

const SENSITIVE_QUERY_KEYS = [
  "code_challenge",
  "code_verifier",
  "access_token",
  "refresh_token",
  "client_secret",
  "id_token",
  "api_key",
  "apiKey",
  "api-key",
  "accessToken",
  "refreshToken",
  "clientSecret",
  "idToken",
  "codeChallenge",
  "codeVerifier",
  "password",
  "state",
  "token",
  "code",
];

const OAUTH_PAIR_KEYS = [
  "code_challenge",
  "code_verifier",
  "codeChallenge",
  "codeVerifier",
  "access_token",
  "accessToken",
  "refresh_token",
  "refreshToken",
  "client_secret",
  "clientSecret",
  "id_token",
  "idToken",
  "api_key",
  "apiKey",
  "api-key",
  "authorization",
  "cookie",
];

const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/?#\s@]+@/gi;
const SENSITIVE_QUERY_PARAM = new RegExp(`([?&#](?:${SENSITIVE_QUERY_KEYS.join("|")})=)([^&#\\s"']*)`, "gi");
const QUOTED_OAUTH_PAIR = new RegExp(
  `((?:["'])(?:${OAUTH_PAIR_KEYS.join("|")})(?:["'])\\s*:\\s*)("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s,}\\]]+)`,
  "gi",
);
const ESCAPED_QUOTED_OAUTH_PAIR = new RegExp(
  `(\\\\"(?:${OAUTH_PAIR_KEYS.join("|")})\\\\"\\s*:\\s*)(\\\\"(?:\\\\\\\\\\\\\\\\|\\\\\\\\\\\\"|\\\\\\\\[^"\\\\]|\\\\[^"\\\\]|[^"\\\\])*\\\\"|[^\\s,}\\]]+)`,
  "gi",
);
// Header-shaped keys have dedicated handling above; the generic bare-pair
// rule must not turn `Authorization: Bearer ***` into `Authorization: *** ***`.
const BARE_PAIR_KEYS = OAUTH_PAIR_KEYS.filter(key => key !== "authorization" && key !== "cookie");
const QUOTED_VALUE = String.raw`"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?`;
const QUOTED_OR_BARE_VALUE = String.raw`(?:${QUOTED_VALUE}|[^\s"']+)`;
const BARE_OAUTH_PAIR = new RegExp(
  String.raw`\b(${BARE_PAIR_KEYS.join("|")})(\s*[:=]\s*)(?:${QUOTED_VALUE}|[^\s,;&)"'}\]]+)`,
  "gi",
);
const BEARER_TOKEN = new RegExp(String.raw`\b(Bearer\s+)${QUOTED_OR_BARE_VALUE}`, "gi");
const AUTHORIZATION_DIGEST = /\b(authorization\s*:\s*)(["']?)(Digest)([ \t]+)[^\r\n]*/gi;
const AUTHORIZATION_DOUBLE_QUOTED = new RegExp(
  String.raw`\b(authorization\s*:\s*)(")(?:(Bearer|Basic|Token|ApiKey|API-Key|OAuth|Negotiate)([ \t]+))?(?:\\.|[^"\\\r\n])*"?`,
  "gi",
);
const AUTHORIZATION_SINGLE_QUOTED = new RegExp(
  String.raw`\b(authorization\s*:\s*)(')(?:(Bearer|Basic|Token|ApiKey|API-Key|OAuth|Negotiate)([ \t]+))?(?:\\.|[^'\\\r\n])*'?`,
  "gi",
);
const AUTHORIZATION_SCHEME = new RegExp(
  String.raw`\b(authorization\s*:\s*)(Bearer|Basic|Token|ApiKey|API-Key|OAuth|Negotiate)([ \t]+)${QUOTED_OR_BARE_VALUE}`,
  "gi",
);
const AUTHORIZATION_HEADER = /\b(authorization\s*:\s*)(?!["']|(?:Bearer|Basic|Token|Digest|ApiKey|API-Key|OAuth|Negotiate)\b)[^\s"']+/gi;
const BASIC_TOKEN = new RegExp(String.raw`\b(Basic\s+)${QUOTED_OR_BARE_VALUE}`, "gi");
const COOKIE_HEADER = /\b(cookie\s*:\s*)[^\r\n]+/gi;
const GOOGLE_TOKEN = /\b(?:ya29\.[A-Za-z0-9._-]+|1\/\/[A-Za-z0-9._-]+|GOCSPX-[A-Za-z0-9_-]{12,})/g;
const API_KEY_TOKEN = /\b(?:AIza|sk-|npm_|gh[opurs]_)[A-Za-z0-9_-]{12,}/g;

function replaceQuotedAuthorization(_match: string, prefix: string, quote: string, scheme?: string, space?: string): string {
  return scheme ? `${prefix}${quote}${scheme}${space}${MASK}${quote}` : `${prefix}${quote}${MASK}${quote}`;
}

export function redactSensitiveText(text: string | undefined | null): string {
  if (!text) return "";
  return text
    .replace(URL_USERINFO, `$1${MASK}@`)
    .replace(AUTHORIZATION_DIGEST, `$1$2$3$4${MASK}`)
    .replace(AUTHORIZATION_DOUBLE_QUOTED, replaceQuotedAuthorization)
    .replace(AUTHORIZATION_SINGLE_QUOTED, replaceQuotedAuthorization)
    .replace(AUTHORIZATION_SCHEME, `$1$2$3${MASK}`)
    .replace(AUTHORIZATION_HEADER, `$1${MASK}`)
    .replace(COOKIE_HEADER, `$1${MASK}`)
    .replace(QUOTED_OAUTH_PAIR, `$1"${MASK}"`)
    .replace(ESCAPED_QUOTED_OAUTH_PAIR, `$1\\"${MASK}\\"`)
    .replace(SENSITIVE_QUERY_PARAM, `$1${MASK}`)
    .replace(BARE_OAUTH_PAIR, `$1$2${MASK}`)
    .replace(BEARER_TOKEN, `$1${MASK}`)
    .replace(BASIC_TOKEN, `$1${MASK}`)
    .replace(GOOGLE_TOKEN, MASK)
    .replace(API_KEY_TOKEN, MASK);
}
