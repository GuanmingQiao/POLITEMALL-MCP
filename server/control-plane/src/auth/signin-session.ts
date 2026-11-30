import type { CDPSession } from "playwright-core";
import type { D2LSchool } from "../types/schools.js";
import { config } from "../utils/config.js";
import { auditLog } from "../utils/audit-log.js";
import {
  VIEWPORT,
  acquireBrowserSlot,
  launchBrowser,
  origins,
  type LaunchedBrowser,
} from "./signin-browser.js";
import type { MintResult } from "./token-mint.js";
import { mintToken } from "./d2l-session.js";
import { createUser, saveBrowserState, saveSchoolSession, type SchoolSession } from "./session-vault.js";
import { hasPersistentMicrosoftCookie, parseBrowserState } from "./microsoft-state.js";
import type { PendingSignin } from "./signin-registry.js";
import { collectSessions } from "./signin-harvest.js";

// One streamed sign-in: a Chromium that exists for exactly this person's sign-in. It is shown to
// them as screencast frames, their pointer and keyboard events are applied to it, and when D2L's
// home is reached the session is harvested, exchanged for a Bearer token, vaulted, and the
// browser is closed. What the person types is forwarded to the page and nowhere else: it is never
// logged, stored or inspected.

const MAX_INPUT_PER_SECOND = 400;

export interface SigninIo {
  frame(jpeg: Buffer): void;
  status(message: string): void;
  done(redirect?: string, notice?: string): void;
  fail(reason: string): void;
}

export interface SigninDeps {
  mint: (opts: { school: D2LSchool; cookieHeader: string; xsrfToken: string }) => Promise<MintResult>;
  launch: (storageState?: string) => Promise<LaunchedBrowser>;
}

const defaultDeps: SigninDeps = { mint: (o) => mintToken(o), launch: (s) => launchBrowser(s, { scale: config.signinScale }) };

// Frames are sent at the browser's device pixel size so they stay sharp when shown large.
const screencastParams = () => ({
  format: "jpeg" as const,
  quality: config.signinJpegQuality,
  maxWidth: Math.round(VIEWPORT.width * config.signinScale),
  maxHeight: Math.round(VIEWPORT.height * config.signinScale),
  everyNthFrame: 1,
});

const KEY_CODES: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Delete: 46, Home: 36, End: 35,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, PageUp: 33, PageDown: 34,
};

const num = (v: unknown, min: number, max: number): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : undefined;

export class SigninSession {
  private launched?: LaunchedBrowser;
  private cdp?: CDPSession;
  private release?: () => void;
  private finished = false;
  private inputWindowStart = 0;
  private inputCount = 0;
  private firstInputTimer?: NodeJS.Timeout;
  // How the sign-in ended, for the stream layer's per-IP accounting.
  endReason?: "done" | "timeout" | "no_input" | "failed";

  constructor(
    private readonly signin: PendingSignin,
    private io: SigninIo,
    private readonly deps: SigninDeps = defaultDeps,
    private readonly overall = config.signinTimeoutMs,
    private readonly firstInputMs = config.signinFirstInputMs
  ) {}

  // Starts the browser and runs until the sign-in succeeds, fails or times out.
  async run(): Promise<void> {
    if (this.signin.state !== "open") return;
    const release = acquireBrowserSlot();
    if (!release) {
      this.signin.state = "failed";
      this.signin.failure = "busy";
      this.io.fail("Other sign-ins are in progress right now. Please try again in a minute.");
      return;
    }
    this.release = release;
    this.signin.state = "running";
    try {
      this.launched = await this.deps.launch();
      const { page, context } = this.launched;
      this.cdp = await context.newCDPSession(page);
      this.cdp.on("Page.screencastFrame", (frame: { data: string; sessionId: number }) => {
        if (!this.finished) this.io.frame(Buffer.from(frame.data, "base64"));
        void this.cdp?.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => undefined);
      });
      await this.cdp.send("Page.startScreencast", screencastParams());
      this.io.status("Sign in with your Microsoft account.");
      this.firstInputTimer = setTimeout(() => void this.noInput(), this.firstInputMs);
      this.firstInputTimer.unref?.();

      await page.goto(`${origins.politemall}/d2l/home`, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => undefined);
      const sessions = await this.waitForSessions();
      if (this.finished) return;
      if (sessions.size === 0) {
        this.endReason = "timeout";
        throw new Error("The sign-in did not finish in time.");
      }

      const userId = this.signin.userId ?? (await createUser());
      for (const [school, session] of sessions) await saveSchoolSession(userId, school, session);
      const stateJson = JSON.stringify(await context.storageState());
      await saveBrowserState(userId, stateJson);
      // Whether Microsoft will remember this sign-in (it does when "Stay signed in?" was answered
      // Yes); without it the saved state stops working within about a day.
      const persistent = hasPersistentMicrosoftCookie(parseBrowserState(stateJson));
      const redirect = await this.signin.onSuccess?.(userId);
      const notice = persistent ? undefined : "Microsoft did not keep you signed in, so you may need to sign in again within about a day.";
      this.signin.redirectUrl = redirect;
      this.signin.state = "done";
      // Recorded before the browser is closed, so a viewer who reconnects at this moment is still told.
      this.signin.outcome = { type: "done", redirect, notice };
      auditLog("signin_ok", { schools: [...sessions.keys()], persistent });
      this.endReason = "done";
      await this.stop();
      this.io.done(redirect, notice);
    } catch (err) {
      const reason = err instanceof Error ? err.message : "The sign-in failed.";
      this.endReason ??= "failed";
      this.signin.state = "failed";
      this.signin.failure = reason;
      this.signin.outcome = { type: "fail", reason };
      auditLog("signin_failed", {});
      await this.stop();
      this.io.fail(reason);
    }
  }

  // Waits for D2L's home on each school; the loop itself is shared with the local sign-in.
  private waitForSessions(): Promise<Map<D2LSchool, SchoolSession>> {
    return collectSessions({
      page: this.launched!.page,
      context: this.launched!.context,
      mint: this.deps.mint,
      overallMs: this.overall,
      cancelled: () => this.finished,
      status: (m) => this.io.status(m),
    });
  }

  // No accepted input arrived in time: close the browser and free the slot.
  private async noInput(): Promise<void> {
    if (this.finished) return;
    const reason = "No input received, so the sign-in was closed. Ask for a new sign-in link to try again.";
    this.endReason = "no_input";
    this.signin.state = "failed";
    this.signin.failure = "no_input";
    this.signin.outcome = { type: "fail", reason };
    auditLog("signin_failed", { reason: "no_input" });
    await this.stop();
    this.io.fail(reason);
  }

  // A viewer (re)connected: send everything from now on to `io` and redraw the current page at
  // once. Frames, status and the outcome that arrive while nobody is attached go to whatever `io`
  // was last attached, which the stream layer makes a holder.
  async attach(io: SigninIo, redraw = true): Promise<void> {
    this.io = io;
    if (redraw && this.cdp && !this.finished) {
      // Starting a screencast that is already running sends nothing until the page changes, so it
      // is stopped first: the restart draws the current page straight away.
      await this.cdp.send("Page.stopScreencast").catch(() => undefined);
      await this.cdp.send("Page.startScreencast", screencastParams()).catch(() => undefined);
    }
  }

  // The person pressed Back, Forward or Reload so they can recover from a wrong click.
  async navigate(action: unknown): Promise<void> {
    if (this.finished || !this.launched) return;
    const page = this.launched.page;
    this.acceptedInput();
    try {
      if (action === "back") await page.goBack({ waitUntil: "domcontentloaded", timeout: 20_000 });
      else if (action === "forward") await page.goForward({ waitUntil: "domcontentloaded", timeout: 20_000 });
      else if (action === "reload") await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
    } catch {
      // Nothing to go back to, or the page is mid-navigation; the view simply stays put.
    }
  }

  // The person asked for a particular tenant's page.
  async openSchool(school: unknown): Promise<void> {
    if (this.finished || !this.launched || (school !== "politemall" && school !== "nyp")) return;
    await this.launched.page.goto(`${origins[school]}/d2l/home`, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => undefined);
  }

  // Applies one pointer/keyboard message from the viewer. Malformed or excessive input is ignored.
  async input(msg: unknown): Promise<void> {
    if (this.finished || !this.cdp || typeof msg !== "object" || msg === null) return;
    const now = Date.now();
    if (now - this.inputWindowStart > 1000) {
      this.inputWindowStart = now;
      this.inputCount = 0;
    }
    if (++this.inputCount > MAX_INPUT_PER_SECOND) return;

    const m = msg as Record<string, unknown>;
    const cdp = this.cdp;
    try {
      if (m.t === "mouse") {
        const type = m.type === "down" ? "mousePressed" : m.type === "up" ? "mouseReleased" : m.type === "wheel" ? "mouseWheel" : m.type === "move" ? "mouseMoved" : undefined;
        const x = num(m.x, 0, VIEWPORT.width);
        const y = num(m.y, 0, VIEWPORT.height);
        if (!type || x === undefined || y === undefined) return;
        this.acceptedInput();
        await cdp.send("Input.dispatchMouseEvent", {
          type, x, y,
          button: m.button === 2 ? "right" : m.button === 1 ? "middle" : type === "mouseMoved" || type === "mouseWheel" ? "none" : "left",
          clickCount: type === "mousePressed" || type === "mouseReleased" ? 1 : 0,
          deltaX: num(m.dx, -2000, 2000) ?? 0,
          deltaY: num(m.dy, -2000, 2000) ?? 0,
        });
      } else if (m.t === "key" && typeof m.key === "string" && m.key.length <= 20) {
        const printable = m.key.length === 1 && !m.ctrl && !m.meta;
        const code = KEY_CODES[m.key];
        if (!printable && code === undefined) return;
        this.acceptedInput();
        const modifiers = (m.alt ? 1 : 0) | (m.ctrl ? 2 : 0) | (m.meta ? 4 : 0) | (m.shift ? 8 : 0);
        await cdp.send("Input.dispatchKeyEvent", {
          type: printable || m.key === "Enter" ? "keyDown" : "rawKeyDown",
          key: m.key,
          text: printable ? m.key : m.key === "Enter" ? "\r" : undefined,
          windowsVirtualKeyCode: code,
          modifiers,
        });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: m.key, windowsVirtualKeyCode: code, modifiers });
      } else if (m.t === "text" && typeof m.text === "string" && m.text.length > 0 && m.text.length <= 512) {
        this.acceptedInput();
        await cdp.send("Input.insertText", { text: m.text });
      }
    } catch {
      // The page may be navigating; a lost input event is harmless.
    }
  }

  private acceptedInput(): void {
    clearTimeout(this.firstInputTimer);
    this.firstInputTimer = undefined;
  }

  // Ends the browser session and releases its slot. Safe to call more than once.
  async stop(): Promise<void> {
    this.finished = true;
    clearTimeout(this.firstInputTimer);
    await this.cdp?.send("Page.stopScreencast").catch(() => undefined);
    await this.launched?.close();
    this.launched = undefined;
    this.release?.();
    this.release = undefined;
    if (this.signin.state === "running") this.signin.state = "failed";
  }
}
