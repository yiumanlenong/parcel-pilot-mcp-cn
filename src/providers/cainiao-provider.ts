import { createHash } from "node:crypto";
import { join } from "node:path";
import type { BrowserSession } from "../browser/browser-session-manager.js";
import type { PackageRecord } from "../domain/types.js";
import { parseCainiaoPackageList, parseCainiaoTrack } from "./cainiao-parsing.js";
import type { PackageProvider, ProviderLoginResult, ProviderSyncResult } from "./provider.js";

// Cainiao shares the Taobao account/session. Desktop Taobao login shows a
// QR code (verified 2026-12-24); the H5 login is overseas phone/SMS only.
const CAINIAO_LOGIN_URL = "https://login.taobao.com/member/login.jhtml";
const MTOP_GATEWAY = "https://h5api.m.taobao.com/h5";
const MTOP_APP_KEY = "12574478";
const PACKAGE_LIST_API = "mtop.cainiao.lpc.packageservice.queryPdsPackageDataList";
const TRACK_API = "mtop.cainiao.logisticsdetail.packages.pid.orderCode.mailNo.get";
const CP_API = "mtop.taobao.logisticsDetailTraceQueryService.queryCpByMailNo";
const ALL_TRACE_API = "mtop.taobao.logisticstracedetailservice.queryalltrace";

export interface ProviderOptions {
  artifactDir: string;
  now?: () => Date;
}

export class CainiaoNotLoggedInError extends Error {
  constructor(message = "菜鸟未登录：先调用 login_cainiao，用淘宝 App 扫截图里的二维码，再同步。") {
    super(message);
    this.name = "CainiaoNotLoggedInError";
  }
}

export class CainiaoProvider implements PackageProvider {
  readonly source = "cainiao" as const;

  constructor(
    private readonly session: BrowserSession,
    private readonly options: ProviderOptions
  ) {}

  async isLoggedIn(): Promise<boolean> {
    if (!this.session.cookies) return false;
    const cookies = await this.session.cookies();
    return cookies.some(
      (c) => ["unb", "tracknick"].includes(c.name) && c.value && c.domain.includes("taobao.com")
    );
  }

  async login(): Promise<ProviderLoginResult> {
    const screenshotPath = join(this.options.artifactDir, "login", "cainiao-login.png");
    if (await this.isLoggedIn()) {
      await this.session.closeHeldPage?.();
      return {
        provider: this.source,
        status: "already_logged_in",
        loginUrl: CAINIAO_LOGIN_URL,
        screenshotPath,
        message: "淘宝/菜鸟会话已登录，可直接同步包裹。"
      };
    }
    if (!this.session.openHeldPage) {
      throw new Error("Browser session does not support held login pages");
    }
    // Keep the page open so the QR code stays valid while the user scans.
    const capture = await this.session.openHeldPage(CAINIAO_LOGIN_URL, screenshotPath);
    const text = (await this.session.heldPageText?.()) ?? "";
    const verification = /滑块|拖动|安全验证|账号异常|访问受限/.test(text);
    return {
      provider: this.source,
      status: "manual_action_required",
      loginUrl: capture.url,
      screenshotPath: capture.screenshotPath,
      message: verification
        ? "登录页出现滑块/安全验证，已停下：请本人处理验证，不要自动重试。截图：" + capture.screenshotPath
        : "用淘宝 App 扫截图里的二维码登录（菜鸟与淘宝共用账号）。页面保持打开，扫完后调用 sync_packages。截图：" +
          capture.screenshotPath
    };
  }

  async syncPackages(): Promise<ProviderSyncResult> {
    const screenshotPath = join(this.options.artifactDir, "sync", "cainiao-packages.png");
    if (!(await this.isLoggedIn())) {
      throw new CainiaoNotLoggedInError();
    }
    await this.session.closeHeldPage?.();

    const warnings: string[] = [];
    const byMail = new Map<string, PackageRecord>();
    for (let page = 1; page <= 10; page++) {
      let json: unknown;
      try {
        json = await this.mtop(PACKAGE_LIST_API, {
          pageSize: 50,
          currentPage: page,
          needTemporality: false,
          needDynInfo: "{'needFindTemporality':true,'needAppointment':true}"
        });
      } catch (error) {
        if (byMail.size === 0) throw error;
        warnings.push(`第 ${page} 页同步失败，保留已获取的 ${byMail.size} 个包裹。`);
        break;
      }
      const { packages, totalPage } = parseCainiaoPackageList(json);
      for (const pkg of packages) {
        if (pkg.trackingNumber && !byMail.has(pkg.trackingNumber)) {
          byMail.set(pkg.trackingNumber, pkg);
        }
      }
      if (page >= totalPage || packages.length === 0) break;
    }

    const packages = [...byMail.values()];
    // Fill in trace nodes for active packages (bounded, best-effort).
    let traced = 0;
    for (const pkg of packages) {
      if (traced >= 10 || !pkg.trackingNumber || pkg.status === "delivered") continue;
      traced++;
      const track = await this.track(pkg.trackingNumber).catch(() => undefined);
      if (!track) continue;
      if (track.carrier && !pkg.carrier) pkg.carrier = track.carrier;
      if (track.events.length > 0) {
        pkg.events = track.events;
        pkg.lastEvent = track.events[0]?.description ?? pkg.lastEvent;
        pkg.lastUpdatedAt = track.events[0]?.time ?? pkg.lastUpdatedAt;
      }
    }

    return {
      provider: this.source,
      packages,
      capturedUrl: `${MTOP_GATEWAY}/${PACKAGE_LIST_API.toLowerCase()}/1.0/`,
      screenshotPath,
      warnings
    };
  }

  async track(mailNo: string) {
    const primary = await this.mtop(TRACK_API, { mailNo }).catch(() => undefined);
    const first = primary ? parseCainiaoTrack(primary) : undefined;
    if (first && first.events.length > 0) return first;

    let cpCode = "";
    const cp = await this.mtop(CP_API, { mailNo }).catch(() => undefined);
    if (cp) {
      const data = (cp as Record<string, unknown>).data as Record<string, unknown> | undefined;
      const result = Array.isArray(data?.result) ? (data.result[0] as Record<string, unknown>) : undefined;
      cpCode = String(result?.tpCode ?? result?.cpCode ?? "");
    }
    const alternate = await this.mtop(ALL_TRACE_API, {
      mailNo,
      cpCode,
      actor: "RECEIVER",
      isShowAllDetail: true,
      isShowExceptionDetail: true,
      isShowExpressMan: true,
      isShowConsignDetail: true,
      isShowDeliveryProgress: true,
      isShowStationProxyOrder: true,
      isShowServiceProvider: true,
      isStandard: true,
      isUnique: true,
      ignoreInvalidNode: true
    }).catch(() => undefined);
    if (alternate) {
      const second = parseCainiaoTrack(alternate);
      if (second.events.length > 0 || second.statusText) {
        return { ...second, carrier: second.carrier ?? first?.carrier };
      }
    }
    return first;
  }

  private async mtop(api: string, data: Record<string, unknown>): Promise<unknown> {
    if (!this.session.cookies || !this.session.requestJson) {
      throw new Error("Browser session does not support MTOP requests");
    }
    const json = JSON.stringify(data);
    // Seed H5 session cookies up front when missing (fresh desktop login).
    const initial = await this.session.cookies("https://h5api.m.taobao.com");
    if (!initial.some((c) => c.name === "_m_h5_tk" && c.value)) {
      await this.session.warmUp?.("https://h5.m.taobao.com/mlapp/mytaobao.html");
    }
    let lastFailure = "MTOP 请求失败";
    for (let attempt = 0; attempt < 3; attempt++) {
      const cookies = await this.session.cookies("https://h5api.m.taobao.com");
      const token = cookies.find((c) => c.name === "_m_h5_tk")?.value.split("_")[0] ?? "";
      const time = String(Date.now());
      const sign = createHash("md5").update(`${token}&${time}&${MTOP_APP_KEY}&${json}`).digest("hex");
      const params = new URLSearchParams({
        jsv: "2.7.4",
        appKey: MTOP_APP_KEY,
        t: time,
        sign,
        api,
        v: "1.0",
        type: "originaljson",
        dataType: "json",
        data: json
      });
      const url = `${MTOP_GATEWAY}/${api.toLowerCase()}/1.0/?${params.toString()}`;
      const result = (await this.session.requestJson(url, {
        Referer: "https://h5.m.taobao.com/"
      })) as Record<string, unknown>;
      const ret = Array.isArray(result.ret) ? String(result.ret[0] ?? "") : "";
      if (ret.startsWith("SUCCESS")) return result;
      lastFailure = ret || lastFailure;
      const recoverable = ["TOKEN_EMPTY", "TOKEN_EXPIRED", "TOKEN_EXOIRED", "ILLEGAL_ACCESS", "SESSION_EXPIRED"].some(
        (k) => ret.toUpperCase().includes(k)
      );
      if (!recoverable || attempt === 2) break;
      // Desktop QR login alone does not seed the H5 session cookies
      // (_m_h5_tk / unb); MTOP then returns FAIL_SYS_SESSION_EXPIRED.
      // Visiting the H5 "my Taobao" page with the desktop session seeds
      // them (verified 2026-12-24; h5.m.taobao.com root does not).
      await this.session.warmUp?.("https://h5.m.taobao.com/mlapp/mytaobao.html");
    }
    if (/SESSION_EXPIRED|FAIL_SYS_SESSION/i.test(lastFailure)) {
      throw new CainiaoNotLoggedInError(
        "菜鸟接口会话已过期（SESSION_EXPIRED）：重新调用 login_cainiao 扫码后再同步。"
      );
    }
    if (/RGV587|USER_VALIDATE|TRAFFIC_LIMIT/i.test(lastFailure)) {
      throw new Error(`菜鸟接口触发风控（${lastFailure}），已停下，不要循环重试。`);
    }
    throw new Error(`菜鸟 MTOP 请求失败：${lastFailure}`);
  }
}
