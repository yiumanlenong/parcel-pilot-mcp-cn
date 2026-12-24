# parcel-pilot-mcp-cn

私有快递查询 MCP（Model Context Protocol，模型上下文协议）：用你自己的浏览器登录态，让 AI 客户端查你的包裹、待取件取件码、驿站和物流轨迹。

本仓库基于开源项目 [jieyangxchen/parcel-pilot-mcp](https://github.com/jieyangxchen/parcel-pilot-mcp)（MIT 许可证，见 [LICENSE](LICENSE)）。上游的菜鸟部分只有适配框架（打开菜鸟官网首页，抓不到包裹）；本仓库在 2026-12-24 补全了菜鸟实现，并以独立仓库形式自维护。淘宝解析器来自上游；京东已于 2026-12-24 按订单接口路线补全（见下），真实账号已验证（2026-12-24 同步 51 单）。

## 京东补全内容（2026-12-24）

- 登录：导入 cookie 为主。在自己已登录京东的 Chrome 导出 .jd.com 域 cookie，导入到 ~/.jd-cn/auth.json（可用 JD_AUTH_FILE 覆盖路径，格式 {"cookie":"名=值; ..."}），同步时自动注入浏览器 profile。扫码登录在虚拟机出口曾被京东风控拒绝（提示改用密码登录），短信验证码也曾未收到，所以扫码/短信只作备选（login_jd 扫码、src/cli/login-jd-sms.ts 短信）；出现滑块/安全验证时停下由本人处理，不自动重试。cookie 过期后重新导出导入。
- 数据：京东订单接口（api.m.jd.com 网关，免签名）拉待收货/已完成订单，再逐单调物流接口拿运单号、快递公司、轨迹节点和预计送达，合并进统一包裹列表。`sync_packages` 传 `{"source":"jd"}`。
- 限制：京东自提取件码主要在京东 App/京东快递小程序里，订单接口预计拿不到取件码和驿站，字段留空；菜鸟里也不会有京东包裹，两边数据不互通。
- 状态：订单列表接口已在 jd-mcp-cn 用真实账号验证（2026-12-21）；物流接口字段按公开资料映射，真实账号扫码后还需复核。

## 菜鸟补全内容

- 登录：菜鸟与淘宝共用账号。打开桌面淘宝扫码登录页并保持页面打开等待扫码（二维码截图保存在 `var/login/`，每 60 秒刷新）；出现滑块/安全验证时停下，由本人处理，不绕过风控。
- 会话补齐：桌面扫码只有桌面会话，菜鸟的移动端接口（MTOP）不认。同步前先用同一会话访问移动端「我的淘宝」页补齐会话，再调菜鸟接口。
- 数据：菜鸟包裹列表接口（包裹、取件码、驿站名称/地址、快递公司、预计送达）和物流详情接口（轨迹节点），字段按真实返回映射；已签收包裹不展示历史取件码。
- 模型：新增 `awaiting_pickup`（待取件）状态和 `pickupCode`、`stationName`、`stationAddress`、`eta` 字段。
- 健壮性：会话过期、风控明确报错不循环重试；请求超时 15 秒；响应经代理偶发中断时有限重试。

真实账号验证（2026-12-24）：扫码登录后同步到 31 个包裹（30 已签收、1 派送中），快递公司、最新节点、驿站字段齐全；当时没有待取件包裹，活取件码字段路径已确认、待有待取件时实测。

## 工具

| 工具 | 用途 |
| --- | --- |
| `login_cainiao` | 检查菜鸟/淘宝登录状态，或打开扫码登录页并返回二维码截图路径 |
| `login_jd` | 检查京东登录状态，或打开扫码登录页并返回二维码截图路径 |
| `login_taobao` | 上游的淘宝登录流程 |
| `sync_packages` | 从指定平台同步包裹到本地缓存，如 `{"source":"cainiao"}` |
| `get_my_packages` | 查缓存包裹，可按来源/状态筛选，`awaiting_pickup` 为待取件（含取件码和驿站） |
| `track_package` | 按包裹 id 或运单号查单个包裹及轨迹节点 |
| `get_delivered_today` | 查今天已签收的包裹（按配置时区） |

## 快速开始

需要 Node.js 20+。

```bash
npm install        # postinstall 会用 Playwright 下载 Chromium
npm run build
npm test
```

如果 Chromium 下载失败或已有现成浏览器，可跳过安装脚本并指定路径：

```bash
npm install --ignore-scripts
PACKAGE_ASSISTANT_CHROMIUM_PATH=/path/to/chromium npm run build
```

复制 `.env.example` 为 `.env` 并按需修改数据、登录态、截图目录和时区。

首次菜鸟登录（交互式，页面保持打开等你扫码，默认等 10 分钟）：

```bash
node dist/cli/login-cainiao.js
```

用淘宝 App 扫截图里的二维码。退出码：0 登录成功，2 等待超时（重跑即可），3 出现滑块/安全验证（停下，本人处理）。

登录后同步并查询：

```bash
node dist/cli/call-tool.js sync_packages '{"source":"cainiao"}'
node dist/cli/call-tool.js get_my_packages '{"source":"cainiao","status":"awaiting_pickup"}'
```

## MCP 客户端配置

任意支持 stdio 的 MCP 客户端：

```json
{
  "mcpServers": {
    "parcel-pilot-cn": {
      "command": "node",
      "args": ["/absolute/path/parcel-pilot-mcp-cn/dist/server.js"],
      "env": {
        "PACKAGE_ASSISTANT_DATA_DIR": "/absolute/path/parcel-pilot-mcp-cn/data",
        "PACKAGE_ASSISTANT_PROFILE_DIR": "/absolute/path/parcel-pilot-mcp-cn/browser-profiles",
        "PACKAGE_ASSISTANT_ARTIFACT_DIR": "/absolute/path/parcel-pilot-mcp-cn/var",
        "PACKAGE_ASSISTANT_HEADLESS": "true",
        "PACKAGE_ASSISTANT_TIMEZONE": "Asia/Shanghai"
      }
    }
  }
}
```

## 风险提示

- `browser-profiles/` 等同已登录的浏览器：拿到它的人可能看到订单、物流、收货地址和账号页面。按凭证保护，权限收紧，绝不提交到 GitHub；`data/`、`var/`（含二维码截图）、`.env` 同样不要提交（已在 `.gitignore` 排除）。
- 只用于你自己的账号和自己控制的机器；不要把 MCP 进程、远程浏览器暴露到公网。建议关闭小额免密支付等低摩擦支付能力。
- 这不是淘宝、京东或菜鸟的官方接口。页面和接口改版、风控策略变化都可能让它失效，需要自己维护；登录会话会过期，过期后重新扫码或重新导入 cookie。
- 本项目不绕过验证码、滑块、短信验证或平台风控。

## 来源与许可证

- 上游：[jieyangxchen/parcel-pilot-mcp](https://github.com/jieyangxchen/parcel-pilot-mcp)，MIT。
- 本仓库的菜鸟补全与后续维护：yiumanlenong。
- 许可证：MIT，见 [LICENSE](LICENSE)。
