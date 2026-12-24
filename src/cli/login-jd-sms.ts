#!/usr/bin/env node
// Interactive JD SMS login. The page stays open across three steps driven
// by stdin lines, so the parent agent can relay the user's confirmed phone
// number and then the one-time code from separate chat turns:
//   1. prints READY_FOR_PHONE + screenshot path (短信登录 tab, nothing sent)
//   2. reads one line: phone number -> fills it, clicks 获取验证码 ONCE,
//      prints SMS_SENT_WAITING_CODE (or LOGIN_VERIFICATION_REQUIRED, exit 3)
//   3. reads one line: SMS code -> fills it, submits ONCE,
//      prints LOGIN_OK (exit 0) / LOGIN_FAILED (exit 4) / verification (3)
// Phone and code are never logged, echoed, or written to disk. EOF or the
// timeout exits 2 without sending anything further. A slider/security
// verification stops the flow for the user to handle personally; the send
// and submit buttons are each clicked at most once (no retry loops).
import { createInterface } from "node:readline";
import { loadConfig } from "../config.js";
import { BrowserSessionManager } from "../browser/browser-session-manager.js";
import { JdProvider } from "../providers/jd-provider.js";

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

  const rl = createInterface({ input: process.stdin, terminal: false });
  const lines: string[] = [];
  let notify: (() => void) | undefined;
  let closed = false;
  rl.on("line", (line) => {
    lines.push(line.trim());
    notify?.();
  });
  rl.on("close", () => {
    closed = true;
    notify?.();
  });

  const deadline = Date.now() + TIMEOUT_MS;
  async function nextLine(what: string): Promise<string | undefined> {
    while (lines.length === 0) {
      if (closed) return undefined;
      const remain = deadline - Date.now();
      if (remain <= 0) return undefined;
      await Promise.race([
        new Promise<void>((r) => (notify = r)),
        new Promise<void>((r) => setTimeout(r, Math.min(remain, 5000)))
      ]);
    }
    const value = lines.shift();
    if (!value) {
      console.log(`LOGIN_TIMEOUT 等待${what}时输入为空/已关闭，未发送任何验证码。`);
      return undefined;
    }
    return value;
  }

  try {
    const start = await provider.smsLoginStart();
    console.log(JSON.stringify(start, null, 2));
    if (start.status === "already_logged_in") {
      console.log("LOGIN_OK 京东会话已登录");
      return;
    }
    if (/滑块|安全验证/.test(start.message)) {
      console.log("LOGIN_VERIFICATION_REQUIRED 短信登录页出现验证，已停下，请本人处理。截图：" + start.screenshotPath);
      process.exitCode = 3;
      return;
    }
    console.log("READY_FOR_PHONE 已切到短信登录，未发送验证码。把用户确认的手机号作为一行写入 stdin。截图：" + start.screenshotPath);

    const phone = await nextLine("手机号");
    if (!phone) {
      process.exitCode = 2;
      return;
    }
    const sent = await provider.sendSmsCode(phone);
    console.log(sent.message);
    if (sent.status === "verification_required") {
      console.log("LOGIN_VERIFICATION_REQUIRED 已停下，请本人处理验证。截图：" + sent.screenshotPath);
      process.exitCode = 3;
      return;
    }
    if (sent.status === "error") {
      console.log("LOGIN_FAILED 验证码发送未成功，未重试。截图：" + sent.screenshotPath);
      process.exitCode = 4;
      return;
    }
    console.log("SMS_SENT_WAITING_CODE 验证码已发送（只点一次），把用户收到的一次性验证码作为一行写入 stdin。");

    const code = await nextLine("验证码");
    if (!code) {
      process.exitCode = 2;
      return;
    }
    const result = await provider.submitSmsCode(code);
    console.log(result.message);
    if (result.status === "logged_in") return;
    process.exitCode = result.status === "verification_required" ? 3 : 4;
  } finally {
    rl.close();
    await sessions.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
