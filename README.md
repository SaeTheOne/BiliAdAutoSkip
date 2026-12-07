# BiliAdAutoSkip

B 站广告自动跳过（Manifest V3）。当**小电视空降助手（BilibiliSponsorBlock）**没有这条视频的众包片段时，本插件接管：

```
① 小电视空降助手（众包片段，秒回）
      ↓ 没有数据 / 数据不可信（片段总时长 < 8s）
② 纯音频定位模型（本地 5 类，不依赖文字）
      ↓ 没命中
③ B 站字幕 → 音频转录（本地 whisper / 云端 API）→ 多级正则 → 可选 LLM 兜底
      ↓ 命中
自动 seek 跳过，并把结果投稿回空降助手（可关）
```

---

## 目录

- [功能](#功能)
- [安装](#安装)
- [三层识别链路](#三层识别链路)
- [规则系统](#规则系统)
- [数据与隐私](#数据与隐私)
- [第三方代码与许可（重要）](#第三方代码与许可重要)
- [已知限制](#已知限制)
- [实测记录](#实测记录)
- [开发](#开发)
- [更新日志](#更新日志)

---

## 功能

### 跳过

- 命中片段后 `video.currentTime` 直接跳到片段末尾，暂停状态下同样生效
- 跳完 5 秒内右下角出现「撤销」，点了回到原位置，并让这段**之后不再自动跳**
- seek 未生效时会在 popup 里显示诊断（B 站播放器偶尔忽略 seek）

### 每条规则独立动作

| 动作 | 行为 |
|---|---|
| 自动跳过 | 进入片段立即跳到结尾（默认） |
| 先问一句 | 弹提示等你点「跳过」，8 秒不点视为不跳 |
| 只标记 | 只在进度条画标记，不改播放 |
| 静音 | 静音但不跳 |

**全片护栏**：片段占全片 ≥75% 时（整条都是广告 / 纯测评），`自动跳过` 自动降级为 `先问一句`，避免一路跳到片尾。

**进度条标记**：播放器底部画一条自绘彩色条（粉=自动跳过、黄=先问一句、蓝=只标记、紫=静音），不修改 B 站自己的 DOM。

### 规则

- 多条正则规则，支持全局 / 单视频 / 单UP 三种作用域（**由填写内容自动判定**，不需要手选）
- 优先级：单视频 > 单UP > 全局；同作用域按 `order` 排序，首个命中即停
- 每条规则可设：排除视频、排除UP主、padding、合并间隔、时长上下限、spanFill
- UP 空间页一键新建单UP规则（`space.bilibili.com/<mid>` 右下角按钮）

### 投稿与纠正

- 跳过后可一键把片段投到空降助手服务端（`POST /api/skipSegments`）
- 片段不对时用「纠正」：先给旧片段投反对票（`POST /api/voteOnSponsorTime?type=-1`），再上传新区间
- 同一视频同一切片只上传一次（本地去重 + 7 天内不再追问）

### 站点策略

页面可以声明不希望被接管：

```js
window.__BILI_AD_AUTOSKIP_POLICY__ = 'disable';           // 完全停用
window.__BILI_AD_AUTOSKIP_POLICY__ = 'warn';              // 只提示
window.__BILI_AD_AUTOSKIP_POLICY__ = { mode: 'warn', reason: '自定义说明' };
```

---

## 安装

### 从 Release 装

1. 下载 `BiliAdAutoSkip-vX.Y.Z.zip` 并解压
2. 打开 `chrome://extensions`，右上角开启「开发者模式」
3. 点「加载已解压的扩展程序」，选择解压出来的目录

### 从源码装

直接对仓库根目录点「加载已解压的扩展程序」即可（仓库就是 unpacked 扩展的结构，无需构建）。

> Chrome 137 之后 `--load-extension` 命令行开关失效，自动化测试请用
> `--enable-unsafe-extension-debugging` + CDP `Extensions.loadUnpacked`。

---

## 三层识别链路

### ① 小电视空降助手

```
GET {server}/api/skipSegments/{sha256(bvid).slice(0,4)}?categories=[...]&actionTypes=["skip","mute","poi"]
```

- 多服务器轮询（`sbServers`，默认 `bsb.prts.cc`、`bsb.mugendaimewtype.com`）
- 命中但**片段总时长 < `sbMinTrustedSec`（默认 8 秒）**视为坏数据，继续往下走
- 命中较长片段时直接生效，不跑 ASR

### ② 纯音频定位模型

移植自 [SponsorSkipperNet](https://github.com/std-microblock/SponsorSkipperNet)（MIT，见[许可](#第三方代码与许可重要)）：

```
16kHz 单声道 → Kaldi 80-Mel Fbank(25ms/10ms) → LFR(7,6) → CMVN(560d)
→ SenseVoice Encoder ONNX(30.2MB) → 512d → 30s 分块 / 2s 重叠
→ 4Hz 栅格 → 定位头 ONNX(5.9MB) → frame/boundary/offset → 解码
```

- 输出 5 类：`sponsor / selfpromo / interaction / intro / outro`（**不含文字**，纯时空定位）
- 推理跑在 offscreen 文档，onnxruntime-web（wasm 单线程）单独 vendor 在 `vendor/ort/`
- 阈值：`sponsorThreshold 0.85`、`otherThreshold 0.65`（对方 `DEFAULT_SETTINGS` 默认值）
- 开关：设置页「纯音频模型」，默认开启；不命中会自动落回 ③

### ③ 字幕 / 转录 + 正则

1. 取 B 站字幕（页面同源 `x/player/wbi/v2`，需要登录；游客通常为空）
2. 无字幕则取 DASH 音频 → 本地 whisper-tiny 或云端 API 转录
3. 文本先归一化（去空白、全角转半角、常用繁转简）再跑正则，避免 whisper 的「來OP gaming」这类差异
4. 命中即跳，**不再继续转录剩余音频**（`confident` 需满足命中 ≥2 处或跨度 ≥20s）
5. 全都不命中 → 可选 LLM 兜底（Ollama / OpenAI 兼容）

---

## 规则系统

### 作用域由内容自动判定

```js
有 bvid  → 单视频规则
有 mid   → 单UP规则
都为空   → 全局规则
```

设置页不提供作用域下拉，只显示实时推导出的标签；保存时会把这值写进 `scope` 字段（供展示与排序）。

### 规则字段

```json
{
  "id": "g_opgaming",
  "name": "OPGaming口播（全局）",
  "enabled": true,
  "order": 15,
  "pattern": "(?:OPGaming|更系统.{0,3}提升|想认真.{0,3}打好)",
  "flags": "gi",
  "videoKey": { "bvid": null, "cid": null },
  "upKey": { "mid": null },
  "exclude": { "bvids": [], "mids": [] },
  "action": "skip",
  "spanFill": true,
  "spanGap": 120,
  "paddingBefore": 0.3,
  "paddingAfter": 0.5,
  "mergeGap": 2,
  "minDuration": 1,
  "maxDuration": 120
}
```

默认自带 5 条规则，其中 OPGaming 一条是可跑通的示例。

---

## 数据与隐私

- 所有配置、缓存、识别结果都在 `chrome.storage.local` / `session`，不上传任何服务器
- 只有两种情况会发网络请求：查/投稿空降助手片段、调用你自己配置的 ASR/LLM 接口
- 音频转录默认在本地（whisper-tiny，首次从 HuggingFace 下载约 40MB，之后离线可用）
- 投稿会带上一个随机生成的 `userID`（本地 UUID），不含任何账号信息

---

## 第三方代码与许可（重要）

**本项目整体以 [GPL-3.0](LICENSE) 发布。**

### 包含/派生的第三方代码

| 来源 | 许可 | 用在哪 | 性质 |
|---|---|---|---|
| [std-microblock/SponsorSkipperNet](https://github.com/std-microblock/SponsorSkipperNet) | **MIT** | `models/sponsorskipper/core.js` | **派生**：`fbank.ts`、`sponsor-decoder.ts`、`categories.ts` 仅做 TypeScript 类型擦除后合并，算法逐行未改 |
| 同上 | MIT | `offscreen/segmodel-doc.js`、`offscreen/segmodel-worker.js` | **派生**：对应其 `offscreen/index.ts` 的 `handleEncodeAudioBatch` / `runSingleWindowPass` / `runSlidingWindowHead`，按行改写，只替换了「音频来源」与「模型路径」 |
| 同上 | MIT | `models/sponsorskipper/sensevoice_encoder.onnx`、`sponsor_head.onnx`、`sensevoice_cmvn.json`、`sponsor_head_meta.json` | **原样分发**：其训练权重与元数据 |
| 同上 | MIT | `models/sponsorskipper/LICENSE.sponsorskipper` | 许可原文 |
| [onnxruntime-web](https://github.com/microsoft/onnxruntime) 1.31.1 | **MIT** | `vendor/ort/ort.wasm.min.mjs`、`ort-wasm-simd-threaded.{mjs,wasm}` | 原样分发 |
| [@xenova/transformers](https://github.com/xenova/transformers.js) 2.17.2 | **Apache-2.0** | `vendor/transformers.min.js` | 原样分发（已裁剪 sourceMappingURL） |
| [Xenova/whisper-tiny](https://huggingface.co/Xenova/whisper-tiny) | **MIT** | 首次运行时下载，不打包 | 运行时下载 |

派生文件的文件头都保留了：

```js
// Copyright (c) std-microblock and SponsorSkipperNet contributors — MIT License
// 完整许可文本见 models/sponsorskipper/LICENSE.sponsorskipper
```

### 只参考思路、未使用其代码

| 项目 | 许可 | 参考了什么 |
|---|---|---|
| [ZeroTang05/VideoAdGuard](https://github.com/ZeroTang05/VideoAdGuard) | GPL-2.0-or-later | 播放页注入 + 按片段跳过的产品形态、多规则首命中即停 |
| [BilibiliSponsorBlock/plugin](https://github.com/BilibiliSponsorBlock/plugin) | GPL-3.0 | SponsorBlock 兼容接口的调用格式（查询/投稿/投票字段） |
| 任意视频总结与直播实时字幕 · 本地识别 | GPL-3.0 | 「无 API Key 也能取字幕 / 本地识别」这条路径的可行性验证 |

### 为什么是 GPL-3.0

参考项目里一个是 `GPL-2.0-or-later`、两个是 `GPL-3.0`；`GPL-2.0-or-later` 允许升级到 GPL-3.0，
MIT 与 Apache-2.0 均可与 GPL-3.0 兼容，因此整体统一到 GPL-3.0。

> 注意：`models/sponsorskipper/core.js` 等派生文件同时受 MIT 与原项目 GPL-3.0 约束，
> 再分发时请保留 MIT 版权声明与 `LICENSE.sponsorskipper`。

### 其他

`LICENSE` 的 GPL-3.0 正文取自 GNU 官方文本。

---

## 已知限制

- 游客态 B 站不返回字幕轨（`subtitles: []`），未登录时基本都会走转录
- 纯音频模型在这类内容上分数偏低：实测 `BV1Y7CPzbECQ` 的 `sponsor` 峰值 **0.766**（t=75s）、
  `video_probs[sponsor]=0.93`，均低于默认阈值 0.85，因此该视频模型层判定为空、由 ASR 兜底
- 长视频内存占用大（默认只处理前 10 分钟，可调）
- 与空降助手同时命中时各跳一次（都跳到片段尾），提示条做了 1s 静默去重
- 进度条标记是自绘浮层，播放器进入全屏/画中画时跟随 `<video>` 矩形，极端布局下可能偏移

---

## 实测记录

| 项目 | 结果 |
|---|---|
| SponsorBlock 查询 | ✅ `sha256(bvid)` 前 4 位请求成功，短片段（<8s）被正确忽略 |
| 字幕 → 正则 | ✅ 命中并跳过 |
| 本地 whisper 转录 | ✅ whisper-tiny，30s 切片 3 worker 并行，RTF ≈ 0.5 |
| 增量识别（边播边转） | ✅ 覆盖到 30s 即命中 `[12.82,82.68]`，后续音频不再转录 |
| ASR + 正则跳转 | ✅ 采样 `… 13.57 14.08 **81.77** 82.66 …` |
| 投稿 | ✅ POST 字段 `{videoID, cid, userID, segments, videoDuration, userAgent}` 完整 |
| 纠正 | ✅ 先 2 次 `voteOnSponsorTime?type=-1`，再 1 次提交 |
| 四种动作 | ✅ 自动跳过（跳后 6.58s→撤销回 4.46s）、先问一句、只标记（3 段标记）、静音 |
| 全片护栏 / 进度条标记 | ✅ 同上测试覆盖 |
| 纯音频模型特征 parity | ✅ 对官方 fixture：frontend `11×560`，最大误差 **1.096e-5** |
| 纯音频模型推理 | ✅ encoder `[1,500,560]→[1,500,512]`；head → `frame_probs[1,120,5]` 等 |
| 纯音频模型端到端 | ⚠️ 跑通但该视频解出 0 段（分数低于阈值，见上） |

---

## 开发

```text
manifest.json
background/   index.js(消息路由) rules.js(规则引擎) sb.js(空降助手) bili.js(字幕/音频)
              asr.js(云端转录) store.js(配置迁移/缓存) contrib.js(投稿/纠正) llm.js
content/      index.js(执行器/状态机) page-bridge.js(MAIN world fetch) space.js(UP页按钮) content.css
offscreen/    local-asr.js(音频解码/切片调度) asr-worker.js(whisper) segmodel-doc.js(音频模型)
models/       sponsorskipper/ core.js(特征+解码) *.onnx(权重) LICENSE.sponsorskipper
vendor/       transformers.min.js  ort/(onnxruntime-web)
options/      规则编辑器 + 设置
popup/        当前视频状态
tools/        make-icon.py(降落伞图标)
```

### 重新生成图标

```bash
python tools/make-icon.py     # 需要 Pillow
```

### 关于 `models/sponsorskipper/core.js`

它由对方三个 TypeScript 文件类型擦除合并而来：

```js
import { stripTypeScriptTypes } from 'node:module';
stripTypeScriptTypes(src, { mode: 'transform' });
```

升级到新版模型时，按同样方式从上游重新生成，并保留文件头署名。

---

## 更新日志

### 0.2.0

- 新增：每类片段四种动作（跳过 / 先问一句 / 只标记 / 静音）
- 新增：跳过后的「撤销」，撤销后该段不再自动跳
- 新增：全片护栏（≥75% 降级为手动确认）
- 新增：进度条片段标记（自绘浮层）
- 新增：站点策略钩子 `__BILI_AD_AUTOSKIP_POLICY__`
- 新增：纯音频定位模型（移植 SponsorSkipperNet）+ `vendor/ort`
- 新增：规则作用域由 bvid/mid 自动派生，单UP规则支持（含 UP 空间页一键新建）
- 修复：撤销后误报「seek 未生效」
- 修复：重复投稿不再重复发请求

### 0.1.0

- SponsorBlock → 字幕 → 转录 → 正则 → LLM 五级兜底
- 规则管理（全局/单视频）、排除列表、投稿与纠正
- 本地 whisper 识别（3 worker 分片并行）

---

## 免责声明

本项目仅用于个人学习与自动化播放辅助。投稿到空降助手是由你主动发起的社区行为，
片段数据会公开；请仅在你确认是广告的内容上投稿。使用本插件造成的任何后果由使用者自行承担。
