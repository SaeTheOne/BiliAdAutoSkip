# 鸣谢 / Credits

这个插件是独立实现的，但在思路、接口格式上参考了下面三个项目，特别感谢：

## 1. VideoAdGuard（视频广告守卫）

- 作者：ZeroTang05
- 仓库：https://github.com/ZeroTang05/VideoAdGuard
- 协议：GPL-2.0-or-later
- 借鉴点：在播放页注入脚本、按时间片段自动跳过的整体形态；"多规则 + 首命中即停"的产品思路。

## 2. 小电视空降助手（BilibiliSponsorBlock）

- 项目：https://github.com/BilibiliSponsorBlock/plugin
- 协议：GPL-3.0
- 借鉴点：SponsorBlock 兼容接口的用法（`GET /api/skipSegments/<sha256(videoID) 前4位>` 的查询方式、
  `POST /api/skipSegments` 投稿字段 `{videoID, cid, userID, segments, videoDuration, userAgent}`、
  `POST /api/voteOnSponsorTime?UUID=&userID=&type=-1` 的投票纠正方式）。
  本项目对上述接口只是按同样的格式调用，没有复制其源码。

## 3. 任意视频总结与直播实时字幕 · 本地识别

- 渠道：Chrome 应用商店扩展（id `dcjhbacpogmjdclmmnhebjjkknknblmm`）
- 协议：基于 SponsorBlock 的 GPL-3.0 代码
- 借鉴点：**没有 API key 也能识别字幕**这件事的验证路径 ——
  页面同源 iframe + `x/player/wbi/v2` 取字幕轨、无字幕时改用浏览器内 ONNX 本地识别（transformers.js）。

## 另外依赖的开源组件

- [transformers.js](https://github.com/huggingface/transformers.js)（Apache-2.0）—— 打包在 `vendor/transformers.min.js`
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime)（MIT）—— 由 transformers.js 一并打包
- [Xenova/whisper-tiny](https://huggingface.co/Xenova/whisper-tiny)（MIT）—— 本地识别默认模型，首次使用时从 HuggingFace 下载

如果你认为哪里的署名或协议标注不合适，请开 issue，我会立刻修正。
