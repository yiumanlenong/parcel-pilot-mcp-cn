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
  it("returns a manual QR login instruction with a screenshot path", async () => {
    const session = new FakeBrowserSession();
    const provider = new JdProvider(session, {
      artifactDir: "/tmp/artifacts",
      now: () => new Date("2026-05-06T08:00:00.000+08:00")
    });

    const result = await provider.login();

    expect(result).toMatchObject({
      provider: "jd",
      status: "manual_action_required",
      screenshotPath: "/tmp/artifacts/login/jd-login.png"
    });
    expect(session.captures[0].url).toContain("passport.jd.com");
  });

  it("syncs JD packages from captured HTML", async () => {
    const session = new FakeBrowserSession(`
      <section class="package-card" data-id="jd-2001">
        <div class="package-title">Coffee beans</div>
        <div class="package-status">派送中</div>
        <div class="tracking-number">JD123</div>
      </section>
    `);
    const provider = new JdProvider(session, { artifactDir: "/tmp/artifacts" });

    const result = await provider.syncPackages();

    expect(result.packages).toHaveLength(1);
    expect(result.packages[0]).toMatchObject({
      id: "jd-2001",
      source: "jd",
      status: "out_for_delivery",
      trackingNumber: "JD123"
    });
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
