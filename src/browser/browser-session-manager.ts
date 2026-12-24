import { chmod, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import type { PackageSource } from "../domain/types.js";

export interface PageCapture {
  url: string;
  title: string;
  screenshotPath: string;
  html: string;
}

export interface SessionCookie {
  name: string;
  value: string;
  domain: string;
}

export interface BrowserSession {
  capturePage(url: string, screenshotPath: string): Promise<PageCapture>;
  /** Open a page and keep it open (login QR). Returns after screenshot. */
  openHeldPage?(url: string, screenshotPath: string): Promise<PageCapture>;
  heldPageText?(): Promise<string>;
  heldPageUrl?(): string;
  refreshHeldScreenshot?(screenshotPath: string): Promise<void>;
  /**
   * Screenshot just the QR element (enlarged). If the page shows the QR
   * as expired, click its refresh button first and wait for a fresh code.
   * Returns whether a refresh happened. JD QR codes expire after a few
   * minutes and the page does NOT auto-refresh (verified 2026-12-24:
   * re-screenshotting alone kept sending the expired overlay).
   */
  refreshHeldQr?(screenshotPath: string, qrSelector: string): Promise<{ refreshed: boolean }>;
  /** Click an element on the held page (e.g. JD SMS-login tab / send code). */
  heldPageClick?(selector: string): Promise<void>;
  /** Fill an input on the held page. Value is never logged by the session. */
  heldPageFill?(selector: string, value: string): Promise<void>;
  /** Wait on the held page (page-side timers / redirects). */
  heldPageWait?(ms: number): Promise<void>;
  /** Visually mask inputs (phone / SMS code) before a screenshot. */
  heldPageMaskInputs?(selectors: string[]): Promise<void>;
  closeHeldPage?(): Promise<void>;
  cookies?(url?: string): Promise<SessionCookie[]>;
  /** Inject imported login cookies into the persistent profile. Values never logged. */
  addCookies?(cookies: SessionCookie[]): Promise<void>;
  requestJson?(url: string, headers?: Record<string, string>): Promise<unknown>;
  postJson?(url: string, formBody: string, headers?: Record<string, string>): Promise<unknown>;
  /** Visit a page briefly (e.g. to bootstrap MTOP token cookies). */
  warmUp?(url: string): Promise<void>;
  close?(): Promise<void>;
}

export interface BrowserSessionManagerOptions {
  profileRoot: string;
  headless: boolean;
  navigationTimeoutMs?: number;
  proxyUrl?: string;
  executablePath?: string;
}

export class BrowserSessionManager {
  private readonly sessions = new Map<PackageSource, PlaywrightBrowserSession>();

  constructor(private readonly options: BrowserSessionManagerOptions) {}

  getSession(source: PackageSource): BrowserSession {
    const existing = this.sessions.get(source);
    if (existing) {
      return existing;
    }

    const session = new PlaywrightBrowserSession({
      profileDir: join(this.options.profileRoot, source),
      headless: this.options.headless,
      navigationTimeoutMs: this.options.navigationTimeoutMs,
      proxyUrl: this.options.proxyUrl,
      executablePath: this.options.executablePath
    });
    this.sessions.set(source, session);
    return session;
  }

  async close(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.close()));
    this.sessions.clear();
  }
}

interface PlaywrightBrowserSessionOptions {
  profileDir: string;
  headless: boolean;
  navigationTimeoutMs?: number;
  proxyUrl?: string;
  executablePath?: string;
}

class PlaywrightBrowserSession implements BrowserSession {
  private context?: BrowserContext;
  private heldPage?: Page;

  constructor(private readonly options: PlaywrightBrowserSessionOptions) {}

  async capturePage(url: string, screenshotPath: string): Promise<PageCapture> {
    const context = await this.getContext();
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(this.options.navigationTimeoutMs ?? 60_000);

    try {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1500);
      await mkdir(dirname(screenshotPath), { recursive: true });
      await page.screenshot({ path: screenshotPath, fullPage: true });

      return {
        url: page.url(),
        title: await page.title(),
        screenshotPath,
        html: await page.content()
      };
    } finally {
      await page.close();
    }
  }

  async openHeldPage(url: string, screenshotPath: string): Promise<PageCapture> {
    const context = await this.getContext();
    await this.closeHeldPage();
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(this.options.navigationTimeoutMs ?? 60_000);
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(4000);
    await mkdir(dirname(screenshotPath), { recursive: true });
    await page.screenshot({ path: screenshotPath });
    this.heldPage = page;
    return {
      url: page.url(),
      title: await page.title(),
      screenshotPath,
      html: await page.content()
    };
  }

  async heldPageText(): Promise<string> {
    if (!this.heldPage || this.heldPage.isClosed()) return "";
    try {
      return await this.heldPage.evaluate(() => document.body?.innerText || "");
    } catch {
      return "";
    }
  }

  async refreshHeldScreenshot(screenshotPath: string): Promise<void> {
    if (!this.heldPage || this.heldPage.isClosed()) return;
    await mkdir(dirname(screenshotPath), { recursive: true });
    await this.heldPage.screenshot({ path: screenshotPath });
  }

  heldPageUrl(): string {
    if (!this.heldPage || this.heldPage.isClosed()) return "";
    return this.heldPage.url();
  }

  async refreshHeldQr(
    screenshotPath: string,
    qrSelector: string
  ): Promise<{ refreshed: boolean }> {
    if (!this.heldPage || this.heldPage.isClosed()) return { refreshed: false };
    const page = this.heldPage;
    let refreshed = false;
    const text = await this.heldPageText();
    if (/二维码已失效|二维码失效|二维码已过期/.test(text)) {
      const before = await page
        .locator(qrSelector)
        .first()
        .getAttribute("src")
        .catch(() => null);
      const btn = page.locator("a.refresh-btn, .refresh-btn").first();
      if (await btn.count().catch(() => 0)) {
        await btn.click({ timeout: 5000 }).catch(() => undefined);
        // Wait for the QR image to be replaced with a fresh code.
        await page
          .waitForFunction(
            (args: { sel: string; before: string | null }) => {
              const img = document.querySelector(args.sel) as HTMLImageElement | null;
              const expired = /二维码已失效|二维码失效|二维码已过期/.test(
                document.body?.innerText || ""
              );
              return !expired && !!img && img.src !== args.before;
            },
            { sel: qrSelector, before },
            { timeout: 15000 }
          )
          .catch(() => undefined);
        refreshed = true;
      }
    }
    await mkdir(dirname(screenshotPath), { recursive: true });
    const qr = page.locator(qrSelector).first();
    if (await qr.count().catch(() => 0)) {
      // Element-only shot, padded via clip so the code fills the image
      // the user scans from their screen instead of a 172px corner of a
      // full-page screenshot.
      const box = await qr.boundingBox().catch(() => null);
      if (box) {
        const pad = 24;
        await page.screenshot({
          path: screenshotPath,
          clip: {
            x: Math.max(0, box.x - pad),
            y: Math.max(0, box.y - pad),
            width: box.width + pad * 2,
            height: box.height + pad * 2
          },
          scale: "device"
        });
        return { refreshed };
      }
    }
    await page.screenshot({ path: screenshotPath });
    return { refreshed };
  }

  async heldPageClick(selector: string): Promise<void> {
    if (!this.heldPage || this.heldPage.isClosed()) throw new Error("Held page is not open");
    await this.heldPage.locator(selector).first().click({ timeout: 10_000 });
  }

  async heldPageFill(selector: string, value: string): Promise<void> {
    if (!this.heldPage || this.heldPage.isClosed()) throw new Error("Held page is not open");
    const input = this.heldPage.locator(selector).first();
    await input.click({ timeout: 10_000 });
    await input.fill(value);
    // Some JD form validation listens to key/input events; fill dispatches
    // input, but nudge change/blur too so the submit button enables.
    await input.evaluate((el) => {
      el.dispatchEvent(new Event("change", { bubbles: true }));
      (el as HTMLElement).blur();
    }).catch(() => undefined);
  }

  async heldPageWait(ms: number): Promise<void> {
    if (!this.heldPage || this.heldPage.isClosed()) return;
    await this.heldPage.waitForTimeout(ms);
  }

  async heldPageMaskInputs(selectors: string[]): Promise<void> {
    if (!this.heldPage || this.heldPage.isClosed()) return;
    await this.heldPage.evaluate((sels) => {
      for (const sel of sels) {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (el) {
          el.style.setProperty("-webkit-text-security", "disc");
          el.style.color = "transparent";
          el.style.textShadow = "0 0 8px rgba(0,0,0,.6)";
        }
      }
    }, selectors).catch(() => undefined);
  }

  async closeHeldPage(): Promise<void> {
    if (this.heldPage && !this.heldPage.isClosed()) {
      await this.heldPage.close().catch(() => undefined);
    }
    this.heldPage = undefined;
  }

  async cookies(url?: string): Promise<SessionCookie[]> {
    const context = await this.getContext();
    const list = url ? await context.cookies(url) : await context.cookies();
    return list.map((c) => ({ name: c.name, value: c.value, domain: c.domain }));
  }

  async addCookies(cookies: SessionCookie[]): Promise<void> {
    const context = await this.getContext();
    await context.addCookies(
      cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: "/" }))
    );
  }

  async requestJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
    const context = await this.getContext();
    // MTOP responses through the egress relay intermittently abort
    // mid-body (verified 2026-12-24); retry twice before giving up.
    let response;
    let lastError: unknown;
    for (let attempt = 0; attempt < 3 && !response; attempt++) {
      try {
        response = await context.request.get(url, { headers, timeout: 15_000 });
      } catch (error) {
        lastError = error;
      }
    }
    if (!response) {
      const detail = lastError instanceof Error ? lastError.message.split("\n")[0] : String(lastError);
      throw new Error(`请求 ${new URL(url).hostname} 失败（15 秒超时或网络错误，已重试 2 次）：${detail}`);
    }
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Non-JSON response (HTTP ${response.status()}) from ${new URL(url).hostname}`);
    }
  }

  async postJson(url: string, formBody: string, headers: Record<string, string> = {}): Promise<unknown> {
    const context = await this.getContext();
    let response;
    let lastError: unknown;
    for (let attempt = 0; attempt < 3 && !response; attempt++) {
      try {
        response = await context.request.post(url, {
          headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
          data: formBody,
          timeout: 15_000
        });
      } catch (error) {
        lastError = error;
      }
    }
    if (!response) {
      const detail = lastError instanceof Error ? lastError.message.split("\n")[0] : String(lastError);
      throw new Error(`请求 ${new URL(url).hostname} 失败（15 秒超时或网络错误，已重试 2 次）：${detail}`);
    }
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Non-JSON response (HTTP ${response.status()}) from ${new URL(url).hostname}`);
    }
  }

  async warmUp(url: string): Promise<void> {
    const context = await this.getContext();
    const page = await context.newPage();
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => undefined);
      await page.waitForTimeout(1500);
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    await this.closeHeldPage();
    await this.context?.close();
    this.context = undefined;
  }

  private async getContext(): Promise<BrowserContext> {
    if (this.context) {
      return this.context;
    }

    await mkdir(this.options.profileDir, { recursive: true, mode: 0o700 });
    await chmod(this.options.profileDir, 0o700).catch(() => undefined);
    this.context = await chromium.launchPersistentContext(this.options.profileDir, {
      headless: this.options.headless,
      executablePath: this.options.executablePath,
      proxy: this.options.proxyUrl ? { server: this.options.proxyUrl } : undefined,
      // The loopback relay forwards to the sandbox egress proxy whose MITM
      // CA is not in this Chromium build's trust store (same as xhs-kit).
      ignoreHTTPSErrors: Boolean(this.options.proxyUrl),
      viewport: { width: 1366, height: 900 },
      // 2x screenshots so a QR code scanned off the user's screen stays sharp.
      deviceScaleFactor: 2,
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"]
    });

    return this.context;
  }
}
