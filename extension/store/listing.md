# Chrome Web Store 上架信息

Developer Dashboard 里要填的内容。名称和简介来自 `wxt.config.ts` 的 manifest，上传后不能在 Dashboard 里改。改上传内容、发给谁或保存多久时，这里的隐私回答和 README 的「隐私和数据」、`docs/privacy.md`、欢迎页（`entrypoints/welcome/`）一起改。

## 包

```sh
WXT_API_BASE=https://server-production-f3ad0764.up.railway.app pnpm -C extension zip   # .output/*-chrome.zip
```

每次上传前提高 `extension/package.json` 的 `version`，商店拒收不比上一版大的版本号。

## Store listing

- 分类：Just for Fun
- 语言：中文（简体）
- 图标：包里的 `icon/128.png`
- 截图：1280×800，1 到 5 张，展示真实的使用样子；帖子里的昵称、uid 和回复都要是编造的
- 小宣传图：440×280，源文件为 `store/promo.svg`，上传文件为 `store/promo-440x280.png`
- 主页：`https://github.com/liby/lets-tag`
- 支持：`https://github.com/liby/lets-tag/issues`

商店会在「详细说明」上方显示扩展简介。运行 `node extension/store/description.ts`，只把输出粘贴到「详细说明」，不用再加简介。

## Privacy practices

单一用途：

```text
在 NGA 英雄联盟版面的帖子中，用标签显示发帖人对选手、教练和战队的立场。AI 根据坛友的历史回帖判断立场，生成共享成分表。
```

权限说明：

| 权限 | 说明 |
|---|---|
| `storage` | 保存设置、小本本、隐藏名单、凭证、成分表版本、上传开关和待上传页面，在内存中缓存查询结果 |
| `alarms` | 每分钟检查到期的待上传页面，清理过期的查询缓存 |
| 服务端地址的 host 权限 | 领取凭证、按账号编号查成分和曾用名、上传读者同意分享的帖子内容、获取热评风向、提交「查错了」和「隐藏我的成分」申请 |
| `bbs.nga.cn`、`ngabbs.com` 的内容脚本 | 读帖子页上的楼层，在发帖人名下显示标签，读者点「神谕透镜」时读一页回复历史 |

远程代码：否。服务端只返回 JSON 数据。

数据使用，勾选：

- 个人身份信息：打开帖子时发送本页署名作者的 NGA uid（账号编号）查询成分和曾用名。查询凭证与上传用的安装编号相互独立。同意上传后，帖子还会附带楼主和署名回复作者的编号和昵称。现用名和曾用名长期保留，隐藏成分时删除。
- 网络浏览活动：点「查看风向」时发送帖子和热评编号。同意上传后还会发送读者打开的帖子编号、标题和页码。
- 网站内容：同意后上传帖子页上的回复文字、引用和图片地址。普通回复会单独记录识别出的引文，热评会去掉这些引文。

三项承诺全部勾选：不出售或转让给第三方（判断立场所需的模型服务除外），不用于与单一用途无关的目的，不用于判断信用。

隐私政策填「详细说明」里的隐私政策网址。提交前先确认未登录 GitHub 也能打开该页面。

## 分发

- 公开范围：Public
- 审核通过后手动发布（Defer publish），发布前用提交审核的 ZIP 解压后加载，核对欢迎页和成分查询
