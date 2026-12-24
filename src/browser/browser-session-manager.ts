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
  refreshHeldScreenshot?(screenshotPath: string): Promise<void>;
  closeHeldPage?(): Promise<void>;
  cookies?(url?: string): Promise<SessionCookie[]>;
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
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"]
    });

    return this.context;
  }
}
