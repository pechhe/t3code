import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";

export const PI_STDERR_TAIL_MAX_CHARS = 4_096;

const PAIRING_URL_PATTERN = /https?:\/\/[^\s]*\/pair#[^\s]*/gi;
const SIGN_IN_URL_PATTERN = /https?:\/\/accounts\.google\.com[^\s]*/gi;
const URL_CREDENTIAL_PARAM_PATTERN =
  /([?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|password|auth|code)=)[^&\s#]+/gi;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._\-+=/]+/gi;
const BASIC_AUTH_PATTERN = /\bAuthorization:\s*Basic\s+\S+/gi;
const API_KEY_HEADER_PATTERN = /\bx-api-key:\s*\S+/gi;
const ENV_SECRET_ASSIGNMENT_PATTERN =
  /\b([A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)[A-Z0-9_]*)\s*=\s*[^\s&#]+/gi;
const SECRET_TOKEN_PATTERN =
  /\b(?:sk-[A-Za-z0-9][A-Za-z0-9_-]{7,}|gh[pou]_[A-Za-z0-9]+|xox[a-zA-Z]-[A-Za-z0-9-]+)\b/g;

export function appendPiStderrTail(current: string, chunk: string): string {
  const next = `${current}${chunk}`;
  return next.length <= PI_STDERR_TAIL_MAX_CHARS ? next : next.slice(-PI_STDERR_TAIL_MAX_CHARS);
}

export function sanitizePiStderrTail(
  text: string,
  environment: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = NodeOS.homedir(),
): string {
  let result = NodeUtil.stripVTControlCharacters(text).replaceAll("\0", "");
  const homes = [environment.HOME, environment.USERPROFILE, homeDirectory].filter(
    (value): value is string => typeof value === "string" && value.length > 1,
  );
  for (const home of new Set(homes)) {
    result = result.split(home).join("~");
  }
  result = result
    .replace(PAIRING_URL_PATTERN, "[pairing-url]")
    .replace(SIGN_IN_URL_PATTERN, "[sign-in-url]")
    .replace(URL_CREDENTIAL_PARAM_PATTERN, "$1[redacted]")
    .replace(BEARER_TOKEN_PATTERN, "Bearer [redacted]")
    .replace(BASIC_AUTH_PATTERN, "Authorization: Basic [redacted]")
    .replace(API_KEY_HEADER_PATTERN, "x-api-key: [redacted]")
    .replace(ENV_SECRET_ASSIGNMENT_PATTERN, "$1=[redacted]")
    .replace(SECRET_TOKEN_PATTERN, "[redacted]");
  return result.trim();
}
