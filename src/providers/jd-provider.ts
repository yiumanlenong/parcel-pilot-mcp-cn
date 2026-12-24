import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BrowserSession } from "../browser/browser-session-manager.js";
import type { PackageRecord } from "../domain/types.js";
import { parseJdOrderList, parseJdTrace } from "./jd-parsing.js";
import type { PackageProvider, ProviderLoginResult, ProviderSyncResult } from "./provider.js";

// JD order data via api.m.jd.com gateway, no h5st signature needed
// (pcorder_center_list verified with a real account in jd-mcp-cn 2026-12-21;
// pcorder_center_traceMultiPackage fields shipId/thirdName/orderTrackInfoList
// per public plugin docs 2026-12-21, live re-verification pending).
// Login: imported cookie file (~/.jd-cn/auth.json, JD_AUTH_FILE overrides,
// same file jd-mcp-cn uses) injected into the persistent browser profile.
// QR scan was risk-rejected from the VM egress and SMS codes did not arrive
// (both 2026-12-24), so cookie import is the primary route; QR/SMS login
// code remains as fallback. Cookie values are never logged or returned.
const JD_LOGIN_URL = "https://passport.jd.com/new/login.aspx";
// QR <img> on the JD passport page (verified 2026-12-24).
export const JD_QR_SELECTOR = "#passport-main-qrcode-img";
// SMS-login form on the same page (verified 2026-12-24 by DOM probe:
// tab #sms-login, inputs #mobile-number / #sms-code, buttons
// #send-sms-code-btn / #sms-login-submit; no slider shown initially).
export const JD_SMS_SELECTORS = {
  tab: "#sms-login",
  phone: "#mobile-number",
  code: "#sms-code",
  send: "#send-sms-code-btn",
  submit: "#sms-login-submit"
} as const;
// Slider / risk-control signals. Deliberately does NOT match bare 验证码:
// the SMS form itself contains that word.
const JD_VERIFICATION_RE =
  /滑块|拖动.*验证|安全验证|图形验证|拼图验证|账号异常|访问受限|登录失败|存在风险|改用密码登录|操作过于频繁|发送过于频繁/;
const JD_SMS_ERROR_RE =
  /手机号格式|请输入正确|验证码错误|验证码已过期|验证码失效|发送失败|发送频繁|请稍后再试|获取验证码失败|未注册|账号不存在/;
const JD_API = "https://api.m.jd.com/client.action";
const ORDER_LIST_URL = "https://order.jd.com/center/list.action";
// status s param, verified in jd-mcp-cn: 128=wait_receive, 1024=completed
const STATUS_WAIT_RECEIVE = 128;
const STATUS_COMPLETED = 1024;

export interface ProviderOptions {
  artifactDir: string;
  now?: () => Date;
}

export class JdNotLoggedInError extends Error {
  constructor(
    message = "京东未登录：请在自己已登录京东的 Chrome 导出 .jd.com 域 cookie，用 jd-import-auth 导入 ~/.jd-cn/auth.json 后再同步（扫码曾被风控拒绝）。"
  ) {
    super(message);
    this.name = "JdNotLoggedInError";
  }
}

export class JdProvider implements PackageProvider {
  readonly source = "jd" as const;

  constructor(
    private readonly session: BrowserSession,
    private readonly options: ProviderOptions
  ) {}

  /** Inject cookies from the imported auth file, if present. Returns count. */
  private async importAuthCookies(): Promise<number> {
    if (!this.session.addCookies) return 0;
    const path = process.env.JD_AUTH_FILE ?? join(homedir(), ".jd-cn", "auth.json");
    let cookieString = "";
    try {
      const data = JSON.parse(await readFile(path, "utf8")) as { cookie?: string };
      cookieString = data.cookie ?? "";
    } catch {
      return 0;
    }
    const cookies = cookieString
      .split(/;\s*/)
      .map((pair) => {
        const eq = pair.indexOf("=");
        return eq > 0 ? { name: pair.slice(0, eq), value: pair.slice(eq + 1), domain: ".jd.com" } : undefined;
      })
      .filter((c): c is { name: string; value: string; domain: string } => Boolean(c?.value));
    if (cookies.length === 0) return 0;
    await this.session.addCookies(cookies);
    return cookies.length;
  }

  async isLoggedIn(): Promise<boolean> {
    // After a successful scan the passport page navigates away to jd.com;
    // that is a login signal even before cookies settle.
    const url = this.session.heldPageUrl?.() ?? "";
    if (url && url.includes("jd.com") && !url.includes("passport.jd.com")) return true;
    if (!this.session.cookies) return false;
    const cookies = await this.session.cookies();
    return cookies.some(
      (c) => ["thor", "pin", "pt_pin"].includes(c.name) && c.value && c.domain.includes("jd.com")
    );
  }

  async login(): Promise<ProviderLoginResult> {
    const screenshotPath = join(this.options.artifactDir, "login", "jd-login.png");
    if (await this.isLoggedIn()) {
      await this.session.closeHeldPage?.();
      return {
        provider: this.source,
        status: "already_logged_in",
        loginUrl: JD_LOGIN_URL,
        screenshotPath,
        message: "京东会话已登录，可直接同步包裹。"
      };
    }
    if (!this.session.openHeldPage) throw new Error("Browser session does not support held login pages");
    const capture = await this.session.openHeldPage(JD_LOGIN_URL, screenshotPath);
    // Replace the full-page shot with an enlarged QR-only shot (and click
    // refresh first if the code already shows expired).
    await this.session.refreshHeldQr?.(screenshotPath, JD_QR_SELECTOR).catch(() => undefined);
    const text = (await this.session.heldPageText?.()) ?? "";
    const verification = /滑块|拖动|安全验证|账号异常|访问受限|验证码|登录失败|扫码存在风险|改用密码登录/.test(text);
    return {
      provider: this.source,
      status: "manual_action_required",
      loginUrl: capture.url,
      screenshotPath: capture.screenshotPath,
      message: verification
        ? "登录页出现滑块/安全验证，已停下：请本人处理验证，不要自动重试。截图：" + capture.screenshotPath
        : "用京东 App 扫截图里的二维码登录。页面保持打开，扫完后调用 sync_packages。截图：" + capture.screenshotPath
    };
  }

  /**
   * SMS login, step 1: open the passport page and switch to the 短信登录
   * tab. No phone number is entered and no SMS is sent here.
   * QR scan was risk-rejected from this VM on 2026-12-24
   * (登录失败！本次扫码存在风险，请改用密码登录); SMS is the fallback the
   * user asked for. Whether clicking 获取验证码 triggers a slider from
   * this egress IP is unknown until the first real send.
   */
  async smsLoginStart(): Promise<ProviderLoginResult> {
    const screenshotPath = join(this.options.artifactDir, "login", "jd-login-sms.png");
    if (await this.isLoggedIn()) {
      await this.session.closeHeldPage?.();
      return {
        provider: this.source,
        status: "already_logged_in",
        loginUrl: JD_LOGIN_URL,
        screenshotPath,
        message: "京东会话已登录，可直接同步包裹。"
      };
    }
    if (!this.session.openHeldPage || !this.session.heldPageClick) {
      throw new Error("Browser session does not support held login pages");
    }
    const capture = await this.session.openHeldPage(JD_LOGIN_URL, screenshotPath);
    await this.session.heldPageClick(JD_SMS_SELECTORS.tab);
    await this.session.heldPageWait?.(1500);
    await this.session.refreshHeldScreenshot?.(screenshotPath);
    const text = (await this.session.heldPageText?.()) ?? "";
    const verification = JD_VERIFICATION_RE.test(text);
    return {
      provider: this.source,
      status: "manual_action_required",
      loginUrl: capture.url,
      screenshotPath,
      message: verification
        ? "短信登录页出现滑块/安全验证，已停下：请本人处理验证，不要自动重试。截图：" + screenshotPath
        : "已切到短信登录，等待确认手机号后发送验证码。截图：" + screenshotPath
    };
  }

  /**
   * SMS login, step 2: fill the phone number and click 获取验证码 ONCE.
   * Returns "sms_sent" when no slider/error is visible, or
   * "verification_required" / "error" with the page wording. Never
   * retries the send (JD rate-limits SMS; repeated clicks risk a lock).
   * The phone number is not logged or returned.
   */
  async sendSmsCode(phone: string): Promise<{ status: "sms_sent" | "verification_required" | "error"; screenshotPath: string; message: string }> {
    const screenshotPath = join(this.options.artifactDir, "login", "jd-login-sms.png");
    if (!/^1\d{10}$/.test(phone)) throw new Error("手机号格式不正确：需要 11 位大陆手机号。");
    if (!this.session.heldPageFill || !this.session.heldPageClick) {
      throw new Error("Browser session does not support held login pages");
    }
    await this.session.heldPageFill(JD_SMS_SELECTORS.phone, phone);
    await this.session.heldPageWait?.(500);
    await this.session.heldPageClick(JD_SMS_SELECTORS.send);
    await this.session.heldPageWait?.(3000);
    const text = (await this.session.heldPageText?.()) ?? "";
    // Mask the entered number before any screenshot leaves this machine.
    await this.session.heldPageMaskInputs?.([JD_SMS_SELECTORS.phone, JD_SMS_SELECTORS.code]);
    await this.session.refreshHeldScreenshot?.(screenshotPath);
    if (JD_VERIFICATION_RE.test(text)) {
      return {
        status: "verification_required",
        screenshotPath,
        message: "点击获取验证码后出现滑块/安全验证，已停下：请本人处理，不要自动重试。截图：" + screenshotPath
      };
    }
    const err = text.match(JD_SMS_ERROR_RE);
    if (err) {
      return {
        status: "error",
        screenshotPath,
        message: `京东页面提示「${err[0]}」，验证码可能未发送。截图：` + screenshotPath
      };
    }
    return {
      status: "sms_sent",
      screenshotPath,
      message: "已点击获取验证码（只点一次），页面未出现滑块或错误提示，等待用户提供收到的验证码。截图：" + screenshotPath
    };
  }

  /**
   * SMS login, step 3: fill the one-time code and submit ONCE, then poll
   * for the session. The code is not logged or returned. A wrong/expired
   * code is reported, not retried.
   */
  async submitSmsCode(code: string): Promise<{ status: "logged_in" | "verification_required" | "error"; screenshotPath: string; message: string }> {
    const screenshotPath = join(this.options.artifactDir, "login", "jd-login-sms.png");
    if (!/^\d{4,8}$/.test(code)) throw new Error("验证码格式不正确：需要 4-8 位数字。");
    if (!this.session.heldPageFill || !this.session.heldPageClick) {
      throw new Error("Browser session does not support held login pages");
    }
    await this.session.heldPageFill(JD_SMS_SELECTORS.code, code);
    await this.session.heldPageWait?.(500);
    await this.session.heldPageClick(JD_SMS_SELECTORS.submit);
    for (let i = 0; i < 10; i++) {
      await this.session.heldPageWait?.(2000);
      if (await this.isLoggedIn()) {
        return { status: "logged_in", screenshotPath, message: "LOGIN_OK 京东会话已登录（短信验证码）。" };
      }
      const text = (await this.session.heldPageText?.()) ?? "";
      if (JD_VERIFICATION_RE.test(text) || JD_SMS_ERROR_RE.test(text)) break;
    }
    const text = (await this.session.heldPageText?.()) ?? "";
    await this.session.heldPageMaskInputs?.([JD_SMS_SELECTORS.phone, JD_SMS_SELECTORS.code]);
    await this.session.refreshHeldScreenshot?.(screenshotPath);
    if (JD_VERIFICATION_RE.test(text)) {
      return {
        status: "verification_required",
        screenshotPath,
        message: "提交后出现滑块/安全验证，已停下：请本人处理，不要自动重试。截图：" + screenshotPath
      };
    }
    const err = text.match(JD_SMS_ERROR_RE);
    return {
      status: "error",
      screenshotPath,
      message: err
        ? `登录未成功，京东页面提示「${err[0]}」。截图：` + screenshotPath
        : "登录未成功且页面无明确错误提示。截图：" + screenshotPath
    };
  }

  async syncPackages(): Promise<ProviderSyncResult> {
    const screenshotPath = join(this.options.artifactDir, "sync", "jd-packages.png");
    if (!(await this.isLoggedIn())) {
      await this.importAuthCookies().catch(() => 0);
      if (!(await this.isLoggedIn())) throw new JdNotLoggedInError();
    }
    await this.session.closeHeldPage?.();

    const warnings: string[] = [];
    const byOrder = new Map<string, PackageRecord>();
    for (const status of [STATUS_WAIT_RECEIVE, STATUS_COMPLETED]) {
      for (let page = 1; page <= 5; page++) {
        let json: unknown;
        try {
          json = await this.api("pcorder_center_list", { page, d: 1, s: status });
        } catch (error) {
          if (byOrder.size === 0) throw error;
          warnings.push(`京东订单第 ${page} 页同步失败，保留已获取的 ${byOrder.size} 单。`);
          break;
        }
        const { packages } = parseJdOrderList(json);
        for (const pkg of packages) if (pkg.orderId && !byOrder.has(pkg.orderId)) byOrder.set(pkg.orderId, pkg);
        if (packages.length === 0) break;
      }
    }

    const packages = [...byOrder.values()];
    // Fill tracking number/carrier/events for active orders (bounded).
    let traced = 0;
    for (const pkg of packages) {
      if (traced >= 12 || !pkg.orderId || pkg.status === "delivered" || pkg.status === "pending_shipment") continue;
      traced++;
      const trace = await this.trace(pkg.orderId).catch(() => undefined);
      if (!trace) continue;
      if (trace.trackingNumber) pkg.trackingNumber = trace.trackingNumber;
      if (trace.carrier) pkg.carrier = trace.carrier;
      if (trace.eta) pkg.eta = trace.eta;
      if (trace.events.length > 0) {
        pkg.events = trace.events;
        pkg.lastEvent = trace.events[0]?.description ?? pkg.lastEvent;
        pkg.lastUpdatedAt = trace.events[0]?.time ?? pkg.lastUpdatedAt;
      }
    }

    return { provider: this.source, packages, capturedUrl: JD_API, screenshotPath, warnings };
  }

  async trace(orderId: string) {
    const json = await this.api("pcorder_center_traceMultiPackage", { orderId });
    return parseJdTrace(json);
  }

  private async api(functionId: string, body: Record<string, unknown>): Promise<unknown> {
    if (!this.session.postJson) throw new Error("Browser session does not support POST requests");
    const params = new URLSearchParams({
      functionId,
      source: "pc_order_center",
      appid: "order-jd-com",
      client: "pc",
      clientVersion: "1.0.0",
      loginType: "3"
    });
    const form = new URLSearchParams({ body: JSON.stringify(body) }).toString();
    const result = (await this.session.postJson(`${JD_API}?${params.toString()}`, form, {
      Referer: ORDER_LIST_URL,
      Origin: "https://order.jd.com"
    })) as Record<string, unknown>;
    if (result.success === false) {
      const msg = String(result.errMessage ?? result.echo ?? result.code ?? "");
      if (/登录|login|thor|pin/i.test(msg)) {
        throw new JdNotLoggedInError(`京东接口会话已过期（${msg}）：重新导出 cookie 导入 ~/.jd-cn/auth.json 后再同步。`);
      }
      throw new Error(`京东接口请求失败（${functionId}）：${msg || "unknown"}`);
    }
    return result;
  }
}
