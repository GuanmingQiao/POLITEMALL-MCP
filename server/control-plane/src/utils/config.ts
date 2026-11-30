// The npx entry point sets POLITEMALL_HOST=local before anything else loads. A local run uses the
// same tools, D2L client and session handling as the hosted server; only where credentials and
// their key are kept (src/local) and how a person signs in differ.
import { join } from "node:path";
import { localDataDir } from "../local/paths.js";

const local = process.env.POLITEMALL_HOST === "local";
const localDir = local ? localDataDir() : "";
const port = Number(process.env.PORT ?? 3000);

// on/off switches: anything other than an explicit on/off value (unset, blank, junk) is the default.
export function parseSwitch(raw: string | undefined, defaultOn: boolean): boolean {
  const v = raw?.trim().toLowerCase();
  if (v === "on" || v === "1" || v === "true") return true;
  if (v === "off" || v === "0" || v === "false") return false;
  return defaultOn;
}

// Evidence links, provenance, Singapore-time companions and citation guidance. Read on every call
// so the switch works without touching code.
export function sourceLinksEnabled(): boolean {
  return parseSwitch(process.env.SOURCE_LINKS, true);
}
// Also emit MCP resource_link blocks (clients differ in whether they show them). Only meaningful
// while sourceLinksEnabled().
export function resourceLinksEnabled(): boolean {
  return sourceLinksEnabled() && parseSwitch(process.env.SOURCE_RESOURCE_LINKS, false);
}

export const config = {
  local,
  localDir,
  port,
  keyVaultUrl: process.env.AZURE_KEY_VAULT_URL ?? "",
  keyVaultSecretName: process.env.AZURE_KEY_VAULT_SECRET_NAME ?? "master-key",
  storeFile: process.env.STORE_FILE ?? (local ? join(localDir, "tokens.json") : "/data/tokens.json"),
  publicOrigin: process.env.PUBLIC_ORIGIN ?? "",
  rateLimitPerMinute: Number(process.env.RATE_LIMIT_PER_MINUTE ?? 30),
  // Per-user sign-in state (encrypted Microsoft browser state, D2L sessions and tokens) and the
  // OAuth server's clients/tokens live next to the original token store.
  sessionFile: process.env.SESSION_FILE ?? (local ? join(localDir, "sessions.json") : "/data/sessions.json"),
  oauthFile: process.env.OAUTH_FILE ?? (local ? join(localDir, "oauth.json") : "/data/oauth.json"),
  // How long saved Microsoft sign-in state is kept after its last successful use.
  msStateRetentionDays: Number(process.env.MS_STATE_RETENTION_DAYS ?? 30),
  // Streamed sign-in browsers: how many at once, and how long one may stay open.
  signinMaxConcurrent: Number(process.env.SIGNIN_MAX_CONCURRENT ?? 1),
  signinTimeoutMs: Number(process.env.SIGNIN_TIMEOUT_MS ?? 5 * 60 * 1000),
  // Sharpness of the streamed view: the browser renders at this device pixel ratio (1 to 3) and the
  // frames are sent at that size, so text stays crisp on high-density screens. JPEG quality is 1-100.
  signinScale: Math.min(3, Math.max(1, Number(process.env.SIGNIN_SCALE ?? 2) || 2)),
  signinJpegQuality: Math.min(100, Math.max(10, Number(process.env.SIGNIN_JPEG_QUALITY ?? 75) || 75)),
  // A started browser is closed when its viewer sends no input within this time.
  signinFirstInputMs: Number(process.env.SIGNIN_FIRST_INPUT_MS ?? 60 * 1000),
  // Per client IP: browsers that may be started per window, how many sign-ins in a row may end
  // without success before new starts from that IP pause, and how long the pause lasts.
  signinStartsPerWindow: Number(process.env.SIGNIN_STARTS_PER_WINDOW ?? 20),
  signinStartWindowMs: Number(process.env.SIGNIN_START_WINDOW_MS ?? 10 * 60 * 1000),
  signinStrikesBeforePause: Number(process.env.SIGNIN_STRIKES_BEFORE_PAUSE ?? 5),
  signinPauseMs: Number(process.env.SIGNIN_PAUSE_MS ?? 5 * 60 * 1000),
  // Open, never-started anonymous sign-in links: per client IP and overall.
  signinMaxPendingPerIp: Number(process.env.SIGNIN_MAX_PENDING_PER_IP ?? 10),
  signinMaxPending: Number(process.env.SIGNIN_MAX_PENDING ?? 200),
  // How long a sign-in link can wait to be opened (it is read from a chat message, so it needs
  // longer than the sign-in itself). Once the browser starts, the sign-in limit above governs.
  signinLinkTtlMs: Number(process.env.SIGNIN_LINK_TTL_MS ?? 60 * 60 * 1000),
  // How long a sign-in browser is kept after its viewer disconnects (for example a phone browser
  // sent to the background to approve a push in Authenticator) so the viewer can come back.
  signinReattachGraceMs: Number(process.env.SIGNIN_REATTACH_GRACE_MS ?? 2 * 60 * 1000),
  // How long a background (silent) re-login may take before it gives up.
  silentReloginTimeoutMs: Number(process.env.SILENT_RELOGIN_TIMEOUT_MS ?? 30 * 1000),
  // How often every stored D2L session is renewed in the background to keep it alive.
  keepAliveIntervalMs: Number(process.env.KEEPALIVE_INTERVAL_MS ?? 60 * 60 * 1000),
};
