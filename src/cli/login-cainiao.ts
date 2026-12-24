#!/usr/bin/env node
// Interactive Cainiao/Taobao QR login: opens the login page, saves a QR
// screenshot, then polls the session cookies until the user scans
// (exit 0), a slider/security verification appears (exit 3, stop and let
// the user handle it), or the timeout passes (exit 2).
import { loadConfig } from "../config.js";
import { BrowserSessionManager } from "../browser/browser-session-manager.js";
import { CainiaoProvider } from "../providers/cainiao-provider.js";

const TIMEOUT_MS = Number(process.env.CAINIAO_LOGIN_TIMEOUT_MS ?? 10 * 60 * 1000);

async function main(): Promise<void> {
  const config = loadConfig();
  const sessions = new BrowserSessionManager({
    profileRoot: config.profileDir,
    headless: config.headless,
    proxyUrl: config.proxyUrl,
    executablePath: config.executablePath
  });
  const session = sessions.getSession("cainiao");
  const provider = new CainiaoProvider(session, { artifactDir: config.artifactDir });
  try {
    const result = await provider.login();
    console.log(JSON.stringify(result, null, 2));
    if (result.status === "already_logged_in") return;

    const deadline = Date.now() + TIMEOUT_MS;
    let lastShot = Date.now();
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3000));
      if (await provider.isLoggedIn()) {
        console.log("LOGIN_OK 菜鸟/淘宝会话已登录");
        return;
      }
      const text = (await session.heldPageText?.()) ?? "";
      if (/滑块|拖动.*验证|安全验证|账号异常|访问受限/.test(text)) {
        await session.refreshHeldScreenshot?.(result.screenshotPath);
        console.log("LOGIN_VERIFICATION_REQUIRED 出现滑块/安全验证，已停下，请本人处理。截图：" + result.screenshotPath);
        process.exitCode = 3;
        return;
      }
      if (Date.now() - lastShot > 60_000) {
        lastShot = Date.now();
        await session.refreshHeldScreenshot?.(result.screenshotPath).catch(() => undefined);
        console.log("等待扫码中，二维码截图已刷新：" + result.screenshotPath);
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
