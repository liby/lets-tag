# 手动安装

Firefox 用户可以直接[下载并加载 ZIP](#firefox)。

## 从源码构建

需要 Node.js 24 或更高版本和 pnpm。下载并解压[源码](https://github.com/liby/lets-tag/archive/refs/heads/main.zip)，在项目根目录运行以下命令。构建时要指定线上服务地址，否则扩展只会连接本机。

```sh
pnpm install --frozen-lockfile
WXT_API_BASE=https://server-production-f3ad0764.up.railway.app pnpm -C extension build
```

在 Windows PowerShell 里，把第二条命令换成下面两行。

```powershell
$env:WXT_API_BASE = "https://server-production-f3ad0764.up.railway.app"
pnpm -C extension build
```

## Chrome 和 Edge

1. 在地址栏打开 `chrome://extensions` 或 `edge://extensions`，开启开发者模式。
2. 点「加载已解压的扩展程序」，选择 `extension/.output/chrome-mv3`。不要删除这个目录。
3. 刷新 NGA 帖子。更新时重新构建，再到扩展管理页点重新加载。

## Firefox

1. [下载 Firefox 版 ZIP](https://github.com/liby/lets-tag/releases/latest/download/lets-tag-firefox.zip)，不用解压。
2. 在 Firefox 140 或更高版本的桌面浏览器里打开 `about:debugging#/runtime/this-firefox`。
3. 点「临时载入附加组件」，选择下载的 ZIP。每次重启 Firefox 后，都需要重新加载这个 ZIP。

如果从源码构建，第 3 步选择 `extension/.output/firefox-mv3/manifest.json`。
