# BiliAdAutoSkip

B 站广告口播自动跳过（Manifest V3）。当前版本 **0.1.0**，已在本机 Chrome 159 实测通过全链路。

## 它解决什么

小电视空降助手（SponsorBlock）没有该视频的众包片段时，本插件接管：

```
小电视空降助手上没有这段的片段数据
      ↓
B 站自带字幕（页面世界 fetch → x/player/wbi/v2 → aisubtitle.hdslb.com）
      ↓ 无字幕
音频流（player/playurl → dash.audio）→ 页面世界 fetch
      ↓
识别：① 本地识别（浏览器内 whisper，免 Key）  ② 云端 API（OpenAI 兼容，需 Key）
      ↓
多级正则（单视频规则 > 全局规则，同组按 order，首个命中即停）
      ↓ 一条都没命中
LLM 兜底（可选）：时间轴丢给 Ollama / OpenAI 兼容接口，直接要广告区间
      ↓
生成 [start, end] 片段 → video.currentTime 跳到 end
```

全都没命中 → 什么都不做。

## 默认自带一条可跑的示例规则

`示例·OPGaming口播`（单视频规则，绑定 `BV1Y7CPzbECQ`）：

```jsonc
{
  "pattern": "(?:OPGaming\\.cn|更系统地提升)",
  "flags": "gi",
  "scope": "video",
  "videoKey": { "bvid": "BV1Y7CPzbECQ", "cid": null },
  "spanFill": true, "spanGap": 120,
  "paddingBefore": 0.3, "paddingAfter": 0.5
}
```

对应广告：`00:14` 开头「如果你想更系统地提升《英雄联盟》实力」→ `01:21` 结尾「想认真把游戏打好，来OPGaming.cn」。
两条命中点被 `spanFill` 合并成 `[13.9, 81.7]` 一整段。旧配置靠 `schema 1 → 2` 迁移自动补上。

## 安装

Chrome 137 之后命令行 `--load-extension` 已失效，两种方式：

1. **手动**：`chrome://extensions` → 打开「开发者模式」→「加载已解压的扩展程序」→ 选本目录。
2. **自动化/调试**：`chrome --enable-unsafe-extension-debugging --remote-debugging-port=9333`，然后 CDP 调
   `Extensions.loadUnpacked {path: "D:\\Downloads\\ABDM\\bili-ad-autoskip"}`。

## 配置

点扩展图标 → 「设置与规则」：

### 识别方式：本地 / 云端

| 方式 | 要不要 Key | 说明 |
| --- | --- | --- |
| **本地识别（默认）** | ❌ 不要 | `transformers.js` + whisper，在 offscreen 文档里 WASM 单线程推理。首次从 HuggingFace 下模型并缓存，之后离线可用 |
| 云端 API | ✅ 要 | 任意 OpenAI 兼容 `/audio/transcriptions`（Groq / OpenAI / 硅基流动 / 本地 faster-whisper） |

本地识别实测转录（`Xenova/whisper-tiny`，120s 音频，含模型下载约 55 秒）：

```
[0.00-1.78] S16最后一个版本就要来了
[11.86-13.12] 咱们直接看改动
[13.12-15.34] 如果你想更系统的提升英雄两名实力
[15.34-18.46] 欢迎来OP Gaming 3 加入我们的4点赢会员
...
```

注意 tiny 模型中文有同音/的-地错误（「英雄两名」=英雄联盟），所以**正则要留容错**：
`(?:OPGaming|更系统.{0,2}提升|想认真把游戏打好)`，别写成 `更系统地提升`。

本地模型可选：`Xenova/whisper-tiny` ≈ 40MB（快）、`Xenova/whisper-base` ≈ 80MB（更准，慢 2~3 倍）。
6 分钟音频 tiny 约 1~3 分钟；`最长处理分钟` 控制截取长度，省钱也省时间。

| 项 | 说明 |
| --- | --- |
| 转录 Base URL | OpenAI 兼容，例：`https://api.groq.com/openai/v1`、`https://api.openai.com/v1`、本地 `http://127.0.0.1:8080/v1` |
| API Key | 只存 `chrome.storage.local`，不上传 |
| 模型 | 默认 `whisper-large-v3-turbo`（Groq）/ `whisper-1`（OpenAI） |
| 最长处理分钟 | 超过就只处理前 N 分钟（成本控制） |

> 想要全本地：把 faster-whisper / whisper.cpp 起的 OpenAI 兼容服务填进 Base URL 即可，音频不出机器。

### LLM 兜底（Ollama）

正则一条都没命中时，可以把时间轴丢给本地模型判断。**注意：Ollama 只能跑 LLM，不能做语音识别**，所以它接在"识别之后"，不接在"识别"上。

| 项 | 说明 |
| --- | --- |
| 接口类型 | `Ollama`（`POST /api/chat`，`format:"json"`）或 `OpenAI 兼容`（`POST /chat/completions`） |
| Base URL | 默认 `http://127.0.0.1:11434` |
| 模型 | `ollama pull qwen2.5:7b` 后填 `qwen2.5:7b` |
| 约定输出 | `{"segments":[{"start":14,"end":81.5,"reason":"口播广告"}]}`，超出总时长/倒序/过短都会被丢弃 |

设置页有「检测 Ollama / 试跑一次」按钮，会打 `/api/tags` 并真的跑一次样例。

## 规则

- **单视频规则**（`scope=video`）永远整块优先于全局规则，即使它 `order=999`、全局是 `order=0`。
- 同 scope 内按 `order` 升序，**首个命中即停**；命中文本但归一化后 0 段（被 `minDuration` 过滤）= 未命中，继续下一条。
- 全部不命中 → 不 seek、不弹窗，只留一条日志。
- **首尾跨度填充 `spanFill`**：用于「开头一句标记 + 结尾一句标记」判定整段广告区。例：14s 命中「更系统地提升」、81s 命中「OPGaming.cn」，`spanGap=120` 时合并成 `[13.9, 81.7]` 一整段。
- 设置页有**规则测试台**：粘贴字幕/转录 JSON 直接看命中顺序与片段。

## 验证记录（本机 Chrome 159.0.8154.58）

测试视频：`BV1Y7CPzbECQ`（广告口播 00:14 ~ 01:21）

| 检查项 | 结果 |
| --- | --- |
| 扩展加载 | ✅ id `ppbfnjpplhlalmegiajaeiipmhhcdgoe`，SW `background/index.js`，默认 4 条规则落地 |
| 小电视空降助手接口 | ✅ `sha256(bvid)` 前 4 位 `5103` 请求成功，返回 4 条记录，**无本视频** → 判定接管 |
| B站字幕接口 | ✅ 页面世界 fetch（Referer=`https://www.bilibili.com/video/BV...`、Origin=`https://www.bilibili.com`），`x/player/wbi/v2`+`x/player/v2` code=0，cid 校验通过；游客 `subtitles: []` → 走转录 |
| 字幕链路（注入轨验证） | ✅ CDP 拦截造出一条 `aisubtitle` 轨，2.7s 内 `source=subtitle / 字幕通路 page`，跳过 `13.91 → 81.75`，**全程没碰音频和转录** |
| 音频下载 | ✅ page-bridge 取到 **7,275,681 字节**，689ms，host `*.bilivideo.com` |
| 转录上传 | ✅ multipart，7,276,285 字节，`model=whisper-large-v3-turbo`、`language=zh`、`response_format=verbose_json`、`Authorization: Bearer` |
| 真实链路耗时 | resolving 1.2s → audio 5.7s → transcribing 6.8s（本地假服务）→ ok |
| 跳过 | ✅ 采样序列 `… 13.57 14.08 **81.77** 82.66 …`，toast「已跳过 68s（单视频-OPGaming口播）」 |
| 默认规则（新装即生效） | ✅ `schema=2` / 5 条规则 / `示例·OPGaming口播` 命中 `[13.9,81.7]`，跳过 `13.67 → 81.75` |
| LLM 兜底（Ollama） | ✅ 只留一条不命中规则 → 走 Ollama `/api/chat`（`model=qwen2.5:7b`、`stream:false`、`format:json`、2 条消息 380 字），返回 `[14,81.5]` → 跳过 `13.76 → 81.55` |
| **本地识别（零 API）** | ✅ `provider=local` / `apiKey` 为空，offscreen 里 whisper-tiny：4.7s 启动 → 55.2s 出结果 → `source=asr` / `示例·OPGaming口播` / `[12.82,83.46]` → 日志「跳过 12.82 → 83.51」，采样 `52.16 → 83.8` |

截图：`shots/03-skipped.png`（广告结尾画面 + 右下角提示条）。

> 转录服务在验证时用的是本地 mock（只校验传输与时间戳对齐，识别文本由服务端给定），
> 换真实 Groq/OpenAI 密钥后行为一致，识别质量取决于服务商。

## 目录

```
manifest.json
background/   index.js(路由) rules.js(引擎) bili.js(字幕/音频) sb.js(空降助手接口) asr.js(转录) store.js(配置缓存)
content/      index.js(执行器/状态机) page-bridge.js(MAIN world 带 Referer 的 fetch) content.css
options/      规则管理 + 测试台
popup/        当前视频状态
```

## 已知限制

- 游客态 B 站不返回字幕轨（`subtitles: []`），所以未登录时几乎都要走转录。
- 超过 24MB 的音频走 `AudioContext` 解码切 WAV 分片，长视频内存占用大，默认只处理前 30 分钟。
- 播放页初始化会整页重载，fetch 会被 abort；已做 `waitStable` + 3 次重试。
- 与空降助手同时命中时会各跳一次（都跳到片段尾），提示条做了 1s 静默避开重复。

## 鸣谢

参考并感谢这三个项目（详见 [CREDITS.md](CREDITS.md)）：

| 项目 | 用途 | 协议 |
|---|---|---|
| [ZeroTang05/VideoAdGuard](https://github.com/ZeroTang05/VideoAdGuard) | 播放页注入 + 按片段跳过的整体形态 | GPL-2.0-or-later |
| [BilibiliSponsorBlock/plugin](https://github.com/BilibiliSponsorBlock/plugin)（小电视空降助手） | SponsorBlock 兼容查询 / 投稿 / 投票接口格式 | GPL-3.0 |
| 任意视频总结与直播实时字幕 · 本地识别 | 验证「无 key 也能取字幕 / 本地 ASR」这条路 | GPL-3.0 |

本项目代码为独立实现，没有复制上述仓库的源码。

## 开源协议

**GPL-3.0**，全文见 [LICENSE](LICENSE)。

选它的原因：参考项目里一个是 `GPL-2.0-or-later`、两个是 `GPL-3.0`；`GPL-2.0-or-later` 允许升级到 GPL-3.0，
所以统一到 GPL-3.0 最省事，也不违背任何一个参考项目的协议。

## 图标

降落伞图标：`icons/icon512.png`（粉色伞盖 + 吊篮），`icons/icon16|32|48|128.png` 为各尺寸。
重新生成：`python tools/make-icon.py`（需要 Pillow）。
