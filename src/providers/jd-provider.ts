import { join } from "node:path";
import type { BrowserSession } from "../browser/browser-session-manager.js";
import type { PackageRecord } from "../domain/types.js";
import { parseJdOrderList, parseJdTrace } from "./jd-parsing.js";
import type { PackageProvider, ProviderLoginResult, ProviderSyncResult } from "./provider.js";

// JD order data via api.m.jd.com gateway, no h5st signature needed
// (pcorder_center_list verified with a real account in jd-mcp-cn 2026-12-21;
// pcorder_center_traceMultiPackage fields shipId/thirdName/orderTrackInfoList
// per public plugin docs 2026-12-21, live re-verification pending).
// Login: QR scan in a persistent browser profile (same as Cainiao), so the
// session renews itself; cookies are read from the profile, never exported.
const JD_LOGIN_URL = "https://passport.jd.com/new/login.aspx";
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
  constructor(message = "京东未登录：先调用 login_jd，用京东 App 扫截图里的二维码，再同步。") {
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

  async isLoggedIn(): Promise<boolean> {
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
    const text = (await this.session.heldPageText?.()) ?? "";
    const verification = /滑块|拖动|安全验证|账号异常|访问受限|验证码/.test(text);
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

  async syncPackages(): Promise<ProviderSyncResult> {
    const screenshotPath = join(this.options.artifactDir, "sync", "jd-packages.png");
    if (!(await this.isLoggedIn())) throw new JdNotLoggedInError();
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
        throw new JdNotLoggedInError(`京东接口会话已过期（${msg}）：重新调用 login_jd 扫码后再同步。`);
      }
      throw new Error(`京东接口请求失败（${functionId}）：${msg || "unknown"}`);
    }
    return result;
  }
}
