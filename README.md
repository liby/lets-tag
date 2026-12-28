<p align="center">
  <img src="docs/header.svg" width="256" alt="红叉区成分表，刷帖时，顺手查个成分">
</p>

用 NGA App 看帖？打开 [Web 端](https://liby.github.io/lets-tag/)，输入 UID、昵称或粘贴个人主页链接就能查成分。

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

截图里的账号都是虚构的。

### Web 端

<details>
<summary>Web 端也能查成分，点证据编号看原帖。</summary>

![纸鸢七号的成分页列出实锤和疑似标签，每行都有证据链接。](https://github.com/user-attachments/assets/d231c131-04ad-4a8d-bec5-8f3c9173f67d)

</details>

<details>
<summary>选个词，看看当时怎么说的。</summary>

![词云里选中了「团战」，下方显示四条回复中的第一条摘录、日期和原帖链接。](https://github.com/user-attachments/assets/978ce7c1-430c-4196-a8b4-3bc0b5bac0f6)

</details>

点「分享」预览图片。有词云或招牌语录时，可以选一组放进图里。有标签时也能「只晒成分」。点「保存图片」，浏览器支持时还能「复制图片」。

<details>
<summary>用词云和成分生成图片，方便分享。</summary>

![纸鸢七号的「张口就来」词云下列出三个标签，右下角是罐头图标。](https://github.com/user-attachments/assets/b8f4ab15-1b43-4420-bdf7-c79b09dee8b6)

</details>

### 扩展端

安装后刷新已打开的帖子，把鼠标移到坛友昵称或成分上。标签带 `?`，说明 AI 也拿不准。是真心话还是在串？点「证据」旁的数字，点开原帖自己看。有误判就点「查错了」。

![楼主作者栏下展开成分卡，列出标签和证据编号。](https://github.com/user-attachments/assets/9ef4eb3e-a21e-42cf-be23-a8ea983ad130)

- **标签怎么来的？** AI 根据坛友的历史回复判断立场。

- **这页都是什么成分？** 看顶部的「本页成分」。同一个人回再多，也只算一次。

- **热评站哪边？** 在第一页的「热点回复」旁点「查看风向」，看看谁在附和楼主，谁在反驳。

<details>
<summary>点「查看风向」，看看热评在帮谁说话。</summary>

![四条热评下分别标出反驳或附和楼主，以及向着哪支队伍或哪位选手。](https://github.com/user-attachments/assets/a7ee91f9-c567-4a60-bd97-8b27dc982545)

</details>

## 隐私和数据

**默认不上传帖子，也能查成分。** 打开所选版面的帖子时，扩展会把本页署名作者的账号编号发到服务器查成分。查询凭证与上传用的安装编号相互独立。浏览器缓存查询结果 10 分钟。服务器按 IP 和查询凭证编号分别计数，限制查询频率。计数只在内存中保留，最长 24 小时。

同意后，扩展会上传你在所选版面看到的帖子、署名回复和作者昵称，用于更新成分表。扩展会尽量把引文和回复者自己的话分开。

服务器长期保留经核验的现用名和曾用名。从未通过核验的昵称会在最后一次被看到的 30 天后，连同相关的安装编号和时间记录一起删除。

Web 端能用 UID、个人主页链接或昵称（含曾用名）查一个账号的成分、人设和近一年的用词，还能生成图片，方便分享。按 UID 查时，Web 端只向项目服务器查昵称。服务器会长期保留提取的词，回复摘录只显示 30 天。

点「隐藏我的成分」并确认后，服务器会立即隐藏你的成分、现用名和曾用名 30 天。这些信息不会被删除，到期后恢复显示。隐藏期间服务器仍会提词，Web 端暂停显示用词和摘录。

为检查 AI 的判断，维护者会长期保存最多 1000 条人工标注的回复和上下文。样本里的作者隐藏成分时，服务器会删除这组样本原文，保留人工判断。引用的主楼也算在内。隐藏到期后，删掉的原文不会恢复。后来收到的楼主编号会按期清除。清除后认不出作者，单凭这个编号就找不到旧样本。只收到楼主编号、没有主楼开头时，服务器也会检查楼主是否隐藏了成分。核对不上作者时，服务器会保留样本，停止使用。隐藏期间重新认出作者，仍会删除样本原文。清理楼主身份存疑的记录时，也会删掉主楼开头和同帖回复里引用的主楼原话、图片地址。比较 AI 的判断时，上下文有人隐藏成分、内容有变或无法核实，就不用这批结果。

[隐私政策](docs/privacy.md)说明了哪些内容会交给第三方 AI 服务、保存多久，以及怎么隐藏自己的成分。
