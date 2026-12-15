# 开发和测试

需要 Node.js（版本见 `package.json` 的 `engines`）和 pnpm。在项目根目录运行以下命令。

```sh
pnpm install
pnpm typecheck
pnpm test
```

`pnpm test` 默认跳过 PostgreSQL 测试。要跑这组测试，先按[服务端测试说明](../server/README.md#test)设置 `TEST_DATABASE_URL`。

按[产品规则](design.md)核对当前行为，[待办](todo.md)里的提案尚未生效。

Web 端、扩展端和服务端共用 `shared/` 的接口定义。改词表前，先看[哪些文件需要重新生成](../glossary/README.md)。

## Web 端

运行 `pnpm -C web dev`，打开终端里以 `/lets-tag/` 结尾的地址。展开「DEV · 虚构样例」就能试查昵称、分享图片或重试失败的查询，无需启动服务端。

要联调，先[启动本地服务端](../server/README.md#run)，再运行 `VITE_API_BASE=http://localhost:7457 pnpm -C web dev`。此时只有按昵称查人才会访问 NGA。Turnstile 默认用 Cloudflare 的测试站点密钥。

`pnpm -C web build` 把静态文件写到 `web/dist/`。构建时用 `VITE_API_BASE` 指定服务端地址，默认是 `http://localhost:7457`。

要构建可独立预览的演示版，运行 `VITE_DEMO=true pnpm -C web build`。演示版只查虚构数据，即使设置了 `VITE_API_BASE` 也一样。用 `pnpm -C web exec astro preview` 预览。

推送到 `main` 时，只有改到 [Pages 工作流](../.github/workflows/pages.yml)列出的路径才会自动部署 `web/dist/`。工作流从同名仓库变量读取 `VITE_TURNSTILE_SITE_KEY`，未设置时改用计算题。

## 扩展端

启动本地服务端后，在 `extension/` 里运行 `pnpm dev`。要构建 Chrome、Edge 和 Firefox 的 MV3 包，在根目录运行 `WXT_API_BASE=http://localhost:7457 pnpm -C extension build`。

### 在 Chromium 里回放帖子

Playwright 加载扩展，用模拟服务端检查标签、成分卡片、成分栏和上传。登录 NGA 后，保存 `read.php` 返回的原始 GBK HTML。选一个符合以下条件的帖子页，文件留在仓库外。

- 帖子第一页，至少有 3 条热点回复。
- 至少有 6 条署名回复，来自至少 3 名作者。
- 至少有一条回复引用了其他楼层。

在项目根目录运行以下命令。

```sh
cd extension
pnpm exec playwright install chromium
LETS_TAG_FIXTURE=/path/to/read.php.html pnpm exec playwright test
```
