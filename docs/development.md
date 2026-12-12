# 开发和测试

需要 Node.js（版本见 `package.json` 的 `engines`）和 pnpm。

```sh
pnpm install
pnpm typecheck
pnpm test
```

| 目录 | 内容 |
|---|---|
| `extension/` | WXT 扩展，出 Chrome/Edge 和 Firefox 两个 MV3 包 |
| `server/` | 收观测、判断回复、发布成分表的服务端，运行、测试和运维见 [server/README.md](../server/README.md) |
| `shared/` | 扩展和服务端共用的接口定义 |
| `glossary/` | 词表和生成脚本，见 [glossary/README.md](../glossary/README.md) |
| `docs/` | [产品规则](design.md)和[待办](todo.md) |

本地联调时先按 `server/README.md` 起服务端，再用 `WXT_API_BASE=http://localhost:7457` 构建扩展，或在 `extension/` 里跑 `pnpm dev`。

端到端测试在 Chromium 里加载扩展，回放一个保存下来的 NGA 帖子页（登录状态下 `read.php` 返回的原始 GBK HTML），用本地模拟的服务端检查标签、成分卡片、成分栏和上传。这一页要是第 1 页，有 3 条以上 NGA 热点回复、至少 6 条署名回帖、3 个以上不同的作者，还要有一楼引用了别的楼：

```sh
cd extension
pnpm exec playwright install chromium
LETS_TAG_FIXTURE=/path/to/read.php.html pnpm exec playwright test
```
