<p align="center">
  <img src="docs/header.svg" width="256" alt="红叉区成分表，刷帖时，顺手查个成分">
</p>

## 安装

| 浏览器 | 安装方式 |
| --- | --- |
| Chrome | [从 Chrome 网上应用店安装][store] |
| Edge | [打开商店][store]，按提示允许来自其他商店的扩展 |
| Firefox 140+ | [下载 ZIP](https://github.com/liby/lets-tag/releases/latest/download/lets-tag-firefox.zip)，[临时加载](docs/install.md#firefox)。每次重启 Firefox 后都要重新加载 |

暂不支持 Safari 和 Tampermonkey（油猴）。

[store]: https://chromewebstore.google.com/detail/hmcnkekhfjljhchiiajndcpdekajapbm

<details>
<summary>其他安装方式</summary>

你可以选择[手动安装](docs/install.md)。也可以把下面这段话发给 AI 助手帮你完成安装。

> 帮我安装这个插件，告诉我还需要在浏览器里做哪些设置。https://github.com/liby/lets-tag

</details>

## 怎么查成分

安装后，刷新已打开的 NGA 英雄联盟版面帖子。把鼠标移到坛友昵称上，就能查看成分。

- **标签怎么来的？** AI 根据坛友的历史回帖判断立场。点「证据」旁的数字，就能看到对应发言。

- **这页谁的粉丝多？** 看顶部的「本页成分」。每个标签下，同一人只算一次。

- **热评站哪边？** 在第一页的「热点回复」旁点「查看风向」，看看谁在附和楼主，谁在反驳。

标签带 `?`，说明 AI 也拿不准。是真心话还是在串？点开回帖自己看。有误判就点「查错了」。

## 隐私和数据

**默认不上传帖子，也能查成分。** 打开所选版面的帖子时，扩展会把本页署名作者的账号编号发到服务器查成分。查询凭证与上传用的安装编号相互独立。浏览器缓存查询结果 10 分钟。

同意后，扩展会上传你在所选版面看到的帖子、署名回复和作者昵称，用于更新成分表。扩展会尽量把引文和回帖者自己的话分开。

服务器长期保留经核验的现用名和曾用名。从未通过核验的昵称会在最后一次被看到的 30 天后，连同相关的安装编号和时间记录一起删除。

点「隐藏我的成分」并确认后，服务器会立即隐藏你的成分、现用名和曾用名 30 天。这些信息不会被删除，到期后恢复显示。

[隐私政策](docs/privacy.md)说明了哪些内容会交给第三方 AI 服务、保存多久，以及怎么隐藏自己的成分。
