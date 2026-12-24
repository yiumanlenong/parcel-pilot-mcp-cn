#!/usr/bin/env node
// Interactive JD QR login: opens the login page, saves a QR
// screenshot, then polls the session cookies until the user scans
// (exit 0), a slider/security verification appears (exit 3, stop and let
// the user handle it), or the timeout passes (exit 2).
import { loadConfig } from "../config.js";
import { BrowserSessionManager } from "../browser/browser-session-manager.js";
import { JdProvider, JD_QR_SELECTOR } from "../providers/jd-provider.js";

const TIMEOUT_MS = Number(process.env.JD_LOGIN_TIMEOUT_MS ?? 10 * 60 * 1000);

async function main(): Promise<void> {
  const config = loadConfig();
  const sessions = new BrowserSessionManager({
    profileRoot: config.profileDir,
    headless: config.headless,
    proxyUrl: config.proxyUrl,
    executablePath: config.executablePath
  });
  const session = sessions.getSession("jd");
  const provider = new JdProvider(session, { artifactDir: config.artifactDir });
  try {
    const result = await provider.login();
    console.log(JSON.stringify(result, null, 2));
    if (result.status === "already_logged_in") return;

    const deadline = Date.now() + TIMEOUT_MS;
    let lastShot = Date.now();
    let scannedLogged = false;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3000));
      if (await provider.isLoggedIn()) {
        console.log("LOGIN_OK 京东会话已登录");
        return;
      }
      const text = (await session.heldPageText?.()) ?? "";
      if (/滑块|拖动.*验证|安全验证|账号异常|访问受限|登录失败|扫码存在风险|改用密码登录/.test(text)) {
        await session.refreshHeldScreenshot?.(result.screenshotPath);
        console.log("LOGIN_VERIFICATION_REQUIRED 出现滑块/安全验证，已停下，请本人处理。截图：" + result.screenshotPath);
        process.exitCode = 3;
        return;
      }
      if (!scannedLogged && /扫描成功|已扫描|请在手机上确认|确认登录/.test(text)) {
        scannedLogged = true;
        console.log("LOGIN_SCANNED 已扫码，等待手机上确认登录。");
      }
      // JD QR codes expire after a few minutes and the page does not
      // auto-refresh: check every poll, click 刷新 when expired, and
      // re-shoot the enlarged QR immediately. Also re-shoot every 15 s
      // so a screenshot the user is sent is never minutes old.
      const expired = /二维码已失效|二维码失效|二维码已过期/.test(text);
      if (expired || Date.now() - lastShot > 15_000) {
        lastShot = Date.now();
        const shot = await session
          .refreshHeldQr?.(result.screenshotPath, JD_QR_SELECTOR)
          .catch(() => undefined);
        console.log(
          (shot?.refreshed
            ? "二维码已失效，已点击刷新生成新码，截图已更新："
            : "等待扫码中，二维码截图已刷新：") +
            result.screenshotPath +
            " " +
            new Date().toISOString()
        );
      }
    }
    console.log("LOGIN_TIMEOUT 等待扫码超时，重新运行登录即可。");
    process.exitCode = 2;
  } finally {
    await sessions.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
