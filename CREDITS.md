# 鸣谢 / Credits

这个插件的业务逻辑（规则引擎、字幕/转录链路、UI、投稿与纠正、撤销与标记）是自己写的；
但**纯音频定位模型这一层是直接移植/分发的第三方代码**，下面写清楚谁是谁的。

## 派生/分发代码（必须保留署名）

### SponsorSkipperNet

- 仓库：https://github.com/std-microblock/SponsorSkipperNet
- 作者：std-microblock
- 协议：**MIT**（全文见 `models/sponsorskipper/LICENSE.sponsorskipper`）

| 我们的文件 | 来源 | 性质 |
|---|---|---|
| `models/sponsorskipper/core.js` | `extension/src/core/fbank.ts`、`extension/src/core/sponsor-decoder.ts`、`extension/src/shared/categories.ts` | **派生**：仅做 TypeScript 类型擦除后合并，算法逐行未改 |
| `offscreen/segmodel-doc.js` | `extension/src/offscreen/index.ts`（`handleEncodeAudioBatch` / `runSingleWindowPass` / `runSlidingWindowHead`） | **派生**：按行改写，只替换音频来源与模型路径 |
| `offscreen/segmodel-worker.js` | 同上（worker 版） | 同上 |
| `models/sponsorskipper/sensevoice_encoder.onnx` | `weights/sensevoice_encoder.onnx` | 原样分发 |
| `models/sponsorskipper/sponsor_head.onnx` | `weights/sponsor_head.onnx` | 原样分发 |
| `models/sponsorskipper/sensevoice_cmvn.json` | `weights/sensevoice_cmvn.json` | 原样分发 |
| `models/sponsorskipper/sponsor_head_meta.json` | `weights/sponsor_head_meta.json` | 原样分发 |

派生文件头保留：

```js
// Copyright (c) std-microblock and SponsorSkipperNet contributors — MIT License
// 完整许可文本见 models/sponsorskipper/LICENSE.sponsorskipper
```

MIT 只要求保留版权声明与许可文本，我们的分发满足这两点；MIT 也与本项目的 GPL-3.0 兼容。

## 只参考思路、未使用其代码

### 1. VideoAdGuard（视频广告守卫）

- 作者：ZeroTang05
- 仓库：https://github.com/ZeroTang05/VideoAdGuard
- 协议：GPL-2.0-or-later
- 参考：播放页注入 + 按时间片段跳过的整体形态；多规则、首个命中即停的产品思路

### 2. 小电视空降助手（BilibiliSponsorBlock）

- 项目：https://github.com/BilibiliSponsorBlock/plugin
- 协议：GPL-3.0
- 参考：SponsorBlock 兼容接口的调用格式
  （`GET /api/skipSegments/<sha256(videoID) 前4位>`、`POST /api/skipSegments` 的
  `{videoID, cid, userID, segments, videoDuration, userAgent}`、
  `POST /api/voteOnSponsorTime?UUID=&userID=&type=-1`）
- 本项目只按同样格式调用接口，**没有复制其源码**

### 3. 任意视频总结与直播实时字幕 · 本地识别

- 渠道：Chrome 应用商店扩展
- 协议：基于 SponsorBlock 的 GPL-3.0 代码
- 参考：验证「没有 API Key 也能取字幕 / 本地识别」这条路
  （页面同源 `x/player/wbi/v2` 取字幕轨、无字幕时改用浏览器内 ONNX 识别）

## 其他依赖

| 组件 | 协议 | 位置 |
|---|---|---|
| [onnxruntime-web](https://github.com/microsoft/onnxruntime) 1.31.1 | MIT | `vendor/ort/` |
| [transformers.js](https://github.com/xenova/transformers.js) 2.17.2 | Apache-2.0 | `vendor/transformers.min.js` |
| [Xenova/whisper-tiny](https://huggingface.co/Xenova/whisper-tiny) | MIT | 首次运行时下载 |

如果你认为哪里的署名或协议标注不合适，请开 issue，我会立刻修正。
