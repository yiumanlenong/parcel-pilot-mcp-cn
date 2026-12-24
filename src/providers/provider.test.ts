import { describe, expect, it } from "vitest";
import { CainiaoProvider } from "./cainiao-provider.js";
import { JdProvider } from "./jd-provider.js";
import { TaobaoProvider } from "./taobao-provider.js";
import type { BrowserSession, PageCapture } from "../browser/browser-session-manager.js";

class FakeBrowserSession implements BrowserSession {
  public readonly captures: Array<{ url: string; screenshotPath: string }> = [];

  constructor(private readonly html: string = "<html></html>") {}

  async capturePage(url: string, screenshotPath: string): Promise<PageCapture> {
    this.captures.push({ url, screenshotPath });
    return {
      url,
      title: "fake page",
      screenshotPath,
      html: this.html
    };
  }
}

describe("TaobaoProvider", () => {
  it("returns a manual QR login instruction with a screenshot path", async () => {
    const session = new FakeBrowserSession();
    const provider = new TaobaoProvider(session, {
      artifactDir: "/tmp/artifacts",
      now: () => new Date("2026-05-06T08:00:00.000+08:00")
    });

    const result = await provider.login();

    expect(result).toMatchObject({
      provider: "taobao",
      status: "manual_action_required",
      screenshotPath: "/tmp/artifacts/login/taobao-login.png"
    });
    expect(session.captures[0].url).toContain("login.taobao.com");
  });

  it("syncs Taobao packages from captured HTML", async () => {
    const session = new FakeBrowserSession(`
      <article data-package-card data-id="tb-1001">
        <h3 data-title>Keyboard</h3>
        <span data-status>运输中</span>
        <span data-tracking-number>YT123</span>
      </article>
    `);
    const provider = new TaobaoProvider(session, { artifactDir: "/tmp/artifacts" });

    const result = await provider.syncPackages();

    expect(result.packages).toHaveLength(1);
    expect(result.packages[0]).toMatchObject({
      id: "tb-1001",
      source: "taobao",
      trackingNumber: "YT123"
    });
  });
});

describe("JdProvider", () => {
  class FakeJdSession extends FakeBrowserSession {
    heldUrl = "";
    constructor(private readonly loggedIn: boolean) { super(); }
    async openHeldPage(url: string, screenshotPath: string) {
      this.heldUrl = url;
      return { url, title: "京东登录", screenshotPath, html: "<html>扫码登录</html>" };
    }
    async heldPageText() { return "扫码登录"; }
    async closeHeldPage() {}
    async cookies() {
      return this.loggedIn ? [{ name: "thor", value: "x", domain: ".jd.com" }] : [];
    }
    async postJson(url: string) {
      if (url.includes("pcorder_center_traceMultiPackage")) {
        return { success: true, data: { packages: [{ shipId: "JDVA0001", thirdName: "京东快递",
          orderTrackInfoList: [{ time: "2026-12-24 09:00:00", title: "包裹正在派送" }] }] } };
      }
      if (url.includes("pcorder_center_list")) {
        return { success: true, data: { totalNum: 1, orderList: [
          { orderId: "300000000001", statusInfo: { orderStateName: "等待收货" }, wareList: [{ name: "示例商品" }] }
        ] } };
      }
      return { success: true, data: {} };
    }
  }

  it("opens JD QR login and keeps the page held", async () => {
    const session = new FakeJdSession(false);
    const provider = new JdProvider(session, { artifactDir: "/tmp/artifacts" });
    const result = await provider.login();
    expect(result).toMatchObject({ provider: "jd", status: "manual_action_required",
      screenshotPath: "/tmp/artifacts/login/jd-login.png" });
    expect(session.heldUrl).toContain("passport.jd.com");
  });

  it("syncs JD orders via order API with trace", async () => {
    const session = new FakeJdSession(true);
    const provider = new JdProvider(session, { artifactDir: "/tmp/artifacts" });
    const result = await provider.syncPackages();
    expect(result.packages).toHaveLength(1);
    expect(result.packages[0]).toMatchObject({ id: "jd-300000000001", source: "jd",
      status: "in_transit", trackingNumber: "JDVA0001", carrier: "京东快递" });
    expect(result.packages[0].events).toHaveLength(1);
  });

  class FakeJdSmsSession extends FakeJdSession {
    clicks: string[] = [];
    fills: Array<{ selector: string; value: string }> = [];
    pageText = "密码登录 短信登录 +86 获取验证码 登录";
    loggedInAfterSubmit = false;
    constructor() { super(false); }
    heldPageUrl() { return this.heldUrl; }
    async heldPageText() { return this.pageText; }
    async heldPageClick(selector: string) {
      this.clicks.push(selector);
      if (selector === "#sms-login-submit" && this.loggedInAfterSubmit) {
        this.heldUrl = "https://www.jd.com/";
      }
    }
    async heldPageFill(selector: string, value: string) {
      this.fills.push({ selector, value });
    }
    async heldPageWait() {}
    async heldPageMaskInputs() {}
    async refreshHeldScreenshot() {}
  }

  it("SMS login: starts on the tab, sends once, submits once, logs in", async () => {
    const session = new FakeJdSmsSession();
    session.loggedInAfterSubmit = true;
    const provider = new JdProvider(session, { artifactDir: "/tmp/artifacts" });
    const start = await provider.smsLoginStart();
    expect(start.status).toBe("manual_action_required");
    expect(session.clicks).toEqual(["#sms-login"]);
    const sent = await provider.sendSmsCode("13800000000");
    expect(sent.status).toBe("sms_sent");
    expect(sent.message).not.toContain("13800000000");
    const done = await provider.submitSmsCode("123456");
    expect(done.status).toBe("logged_in");
    expect(done.message).not.toContain("123456");
    expect(session.clicks).toEqual(["#sms-login", "#send-sms-code-btn", "#sms-login-submit"]);
  });

  it("SMS login: slider after send stops without retry", async () => {
    const session = new FakeJdSmsSession();
    const provider = new JdProvider(session, { artifactDir: "/tmp/artifacts" });
    await provider.smsLoginStart();
    session.pageText = "请拖动滑块完成验证";
    const sent = await provider.sendSmsCode("13800000000");
    expect(sent.status).toBe("verification_required");
    expect(session.clicks.filter((c) => c === "#send-sms-code-btn")).toHaveLength(1);
  });

  it("SMS login: rejects malformed phone/code before touching the page", async () => {
    const session = new FakeJdSmsSession();
    const provider = new JdProvider(session, { artifactDir: "/tmp/artifacts" });
    await expect(provider.sendSmsCode("12345")).rejects.toThrow(/手机号格式/);
    await expect(provider.submitSmsCode("ab")).rejects.toThrow(/验证码格式/);
    expect(session.fills).toHaveLength(0);
  });

  it("throws not-logged-in when session is empty", async () => {
    const provider = new JdProvider(new FakeJdSession(false), { artifactDir: "/tmp/artifacts" });
    await expect(provider.syncPackages()).rejects.toThrow(/未登录/);
  });
});

describe("CainiaoProvider", () => {
  class FakeCainiaoSession extends FakeBrowserSession {
    heldUrl = "";
    constructor(private readonly loggedIn: boolean) { super(); }
    async openHeldPage(url: string, screenshotPath: string) {
      this.heldUrl = url;
      return { url, title: "登录", screenshotPath, html: "<html>手机扫码登录</html>" };
    }
    async heldPageText() { return "手机扫码登录"; }
    async closeHeldPage() {}
    async cookies() {
      return this.loggedIn
        ? [
            { name: "unb", value: "123", domain: ".taobao.com" },
            { name: "_m_h5_tk", value: "token_999", domain: ".taobao.com" }
          ]
        : [{ name: "_m_h5_tk", value: "token_999", domain: ".taobao.com" }];
    }
    async requestJson(url: string) {
      if (url.includes("querypdspackagedatalist")) {
        return {
          ret: ["SUCCESS::调用成功"],
          data: { data: { totalPage: 1, packages: [
            { mailNo: "YT0001", cpName: "圆通速递", statusDesc: "待取件",
              packageStation: { pointName: "示例驿站", authCode: "1-1-0001" },
              packageItem: [{ itemTitle: "示例商品" }] }
          ] } }
        };
      }
      return { ret: ["SUCCESS::调用成功"], data: { data: { result: [{ detailList: [
        { time: "2026-12-24 10:00:00", standerdDesc: "已到达示例驿站" }
      ] }] } } };
    }
    async warmUp() {}
  }

  it("opens Taobao QR login and keeps the page held", async () => {
    const session = new FakeCainiaoSession(false);
    const provider = new CainiaoProvider(session, { artifactDir: "/tmp/artifacts" });
    const result = await provider.login();
    expect(result).toMatchObject({
      provider: "cainiao",
      status: "manual_action_required",
      screenshotPath: "/tmp/artifacts/login/cainiao-login.png"
    });
    expect(session.heldUrl).toContain("login.taobao.com");
  });

  it("reports already_logged_in when session cookies exist", async () => {
    const provider = new CainiaoProvider(new FakeCainiaoSession(true), { artifactDir: "/tmp/artifacts" });
    expect((await provider.login()).status).toBe("already_logged_in");
  });

  it("syncs packages with pickup code via MTOP", async () => {
    const provider = new CainiaoProvider(new FakeCainiaoSession(true), { artifactDir: "/tmp/artifacts" });
    const result = await provider.syncPackages();
    expect(result.packages).toHaveLength(1);
    expect(result.packages[0]).toMatchObject({
      source: "cainiao",
      status: "awaiting_pickup",
      trackingNumber: "YT0001",
      pickupCode: "1-1-0001",
      stationName: "示例驿站"
    });
    expect(result.packages[0].events[0].description).toContain("驿站");
  });

  it("throws a clear not-logged-in error when syncing logged out", async () => {
    const provider = new CainiaoProvider(new FakeCainiaoSession(false), { artifactDir: "/tmp/artifacts" });
    await expect(provider.syncPackages()).rejects.toThrow(/未登录/);
  });
});
