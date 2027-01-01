<div align="center">

<img src="ICON_256.PNG" width="96" alt="ImgMark">

# ImgMark 批量图片水印

**logo 白底 / 黑底自动去底，分组布局，按图片明暗自动换黑白标，一键给整个文件夹加水印；Strava 运动轨迹贴图、输出重命名、选图打分、识图生成平台文案，还能把链接里的视频 / 图文直接下载下来**

[![Release](https://img.shields.io/github/v/release/techysy/imgmark?label=%E7%89%88%E6%9C%AC&color=2563eb)](https://github.com/techysy/imgmark/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/techysy/imgmark/ci.yml?branch=main&label=CI)](https://github.com/techysy/imgmark/actions/workflows/ci.yml)
[![Downloads](https://img.shields.io/github/downloads/techysy/imgmark/total?label=%E4%B8%8B%E8%BD%BD&color=16a34a)](https://github.com/techysy/imgmark/releases)
[![Platform](https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-Windows%20%7C%20macOS%20%7C%20%E9%A3%9E%E7%89%9B%20fnOS-6b7280)](#下载)
[![Node](https://img.shields.io/badge/Node.js-%E2%89%A5%2020.9-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License](https://img.shields.io/github/license/techysy/imgmark?label=%E8%AE%B8%E5%8F%AF&color=f59e0b)](LICENSE)

[下载](#下载) · [功能](#功能) · [快速开始](#快速开始) · [CLI](#cli-用法) · [HTTP API](#http-api) · [更新日志](CHANGELOG.md) · [Agent 手册](AGENTS.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/screenshot-desktop-dark.png">
  <img src="docs/images/screenshot-desktop.png" width="860" alt="ImgMark 桌面版界面">
</picture>

</div>

## 效果示例

同一套配置批量处理：右下角是白底 JPG 自动去底得到的黑白文字 logo，开启「亮度自适应黑白」后**亮图自动用黑标、暗图自动换白标**；左上角的彩色徽标单独一组，保持原色。

<img src="docs/images/demo-before-after.jpg" alt="加水印前后对比：亮图黑标、暗图自动白标">

<details>
<summary><b>使用中的界面</b>（两个分组 + 亮/暗双预览）</summary>

<img src="docs/images/screenshot-in-use.png" alt="使用中的界面：分组配置与亮暗双预览">

</details>

## 下载

从 [**Releases**](https://github.com/techysy/imgmark/releases/latest) 下载对应平台的安装包：

| 平台 | 文件 | 说明 |
| --- | --- | --- |
| Windows | `ImgMark-Setup-<版本>.exe` | 安装版（推荐） |
| Windows | `ImgMark-Portable-<版本>.exe` | 便携版，免安装 |
| macOS（Apple Silicon） | `ImgMark-mac-arm64-<版本>.dmg` | M1 及以后的芯片 |
| macOS（Intel） | `ImgMark-mac-x64-<版本>.dmg` | Intel 芯片 |
| 飞牛 fnOS | `imgmark-<版本>-window.fpk` | **推荐**：桌面窗口入口，全功能 |
| 飞牛 fnOS | `imgmark-<版本>-fullscreen.fpk` | 全屏 / 新标签页入口，全功能 |
| 飞牛 fnOS | `imgmark-<版本>-compat.fpk` | 兼容旧版应用中心，无飞牛授权目录功能 |

> macOS 安装包未做代码签名：首次打开请**右键 → 打开**，或执行 `xattr -cr /Applications/ImgMark.app`。
> 飞牛 fnOS 要求系统 ≥ 1.2.0401、应用中心 ≥ 1.34.0（window / fullscreen 变体），安装时自动安装依赖应用 nodejs_v24。

## 工作流程

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/workflow.svg">
  <img src="docs/workflow-light.svg" width="860" alt="ImgMark 工作流程">
</picture>

</div>

## 功能

**水印源处理**
- **格式**：`.ai`（PDF 兼容模式，可选 Ghostscript 兜底）、`.svg`、`.png`、`.jpg/.jpeg`、`.webp`、`.bmp`、`.gif`、`.tif/.tiff`、`.avif`
- **自动去底**：从边缘识别底色（白 / 黑），只清除与边缘连通的背景，logo 内部的同色内容不受影响；边缘羽化 + 去色染，消除白边 / 黑边；容差可调
- **裁剪**：预览图上拖拽框选保留区域；或按内容包围盒自动裁掉四周空白
- **多 logo**：可多选，每个 logo 独立去底，再自由组合进不同分组

**布局与合成**
- **水印分组**：可建多个分组，每组独立设置九宫格位置、logo 组合、横排 / 竖排、间距、大小、边距、不透明度和逐 logo 比例；改任一参数立即重新预览（亮 / 暗两张示例图）
- **亮度自适应黑白**：纯黑白 logo 所在的分组，按水印落点区域的亮度自动选黑标或白标；彩色 logo 所在分组保持原色
- **相机参数水印**：把拍摄参数写进画面（`FUJIFILM X-E4 · XC15-45mmF3.5-5.6 · 15mm f/6.4 30s ISO800 · 2021-06-17 16:55`），参数从每张照片**自己的 EXIF** 读取，一批里不同相机的照片各写各的；机身名自动归一（`NIKON CORPORATION`+`Z 6_2` → `Nikon Z6 II`），镜头名的候选尾巴（`or Tamron Lens`）自动去掉；可选机身 / 镜头 / 曝光 / 日期时间 / 固件等字段，自由排序拼接、自定义分隔符与前后缀，位置大小独立设置，支持亮度自适应换黑 / 白字。**没有 EXIF 的照片自动跳过这一组**，不会画出空白水印
- **边框 / 条幅**：把参数放进画面外的留白 —— **下方条幅**、**四周白框**、**装裱细线框**三种版式，底色与对齐可选；条幅文字留空会自动用该照片的机型与曝光参数填
- **输出裁剪**：按长宽比智能裁剪（保留细节多的一侧），横图 / 竖图可分开设置；合照等主体分散的画面可切换**居中裁剪**，不偏不倚取正中
- **无水印纯导出**：不叠任何水印也能跑 —— 只做批量裁剪 / 长边缩放 / 格式转换
- **大小基准**：长边（默认，同一相机横 / 竖构图水印实际大小一致）/ 短边 / 图宽
- **其他**：平铺、旋转、EXIF 自动摆正、保留 EXIF / ICC 元数据

**Strava 运动贴图**
- **导入轨迹**：上传 `.fit` / `.gpx` 文件，或连接 Strava Panel 拉取最近活动（活动列表 + 轨迹与传感器流）
- **17 套版式 × 14 套字体风格**：Strava 经典竖卡 / 磨砂玻璃卡 / 杂志大字海报 / 胶囊气泡 / 点阵清单 / 运动小票 / 赛事纪念牌 / 角标印章 / 纯轨迹轮廓 / 左轨右数 / 左侧数据条 / 底部横条 / 双行极简底栏 / Pro 宽幅条幅 / 赛段爬坡剖面 / HUD 仪表叠层 / 极简角标；品牌配色、路线色、明 / 暗 / 玻璃主题、公制 / 英制、速度 / 配速自动切换
- **指标自选**：距离、速度 / 配速、用时、总耗时、爬升、平均功率 / 心率 / 踏频 / 坡度、最高海拔、卡路里、减碳、年度里程与次数、月度里程 —— 轨迹里没有的指标自动隐藏
- **区间裁切**：拖动起止滑块只统计所选区间（配海拔剖面），起终点 / 日期 / CP 点可开关；位置与缩放可微调；支持亮度自适应换黑 / 白
- 轨迹随方案落盘，绑定方案的监听服务重启后自动恢复

**批量与自动化**
- **三种图片来源**：本地文件夹、直接上传、飞牛 fnOS 授权目录
- **批量处理**：递归子目录、并发处理、保持原格式或转 PNG / JPEG / WebP；默认输出到 `<目录>/_watermarked/`，不改动原图（可选覆盖）
- **输出重命名模板**：按每张照片自己的 EXIF 现场渲染文件名 —— `{model}` `{camera}` `{brand}` `{lens}` `{date}` `{time}` `{dt}` `{n}`（`{n:3}` 补零）`{orig}`，如 `eos7_5207_X5_{n:3}` → `eos7_5207_X5_001.jpg`；命中模板不再追加 `_wm` 后缀，全部 token 落空回落原名；批量 / 单张导出 / 监听共用，随方案继承；纯重命名任务原字节复制改名、不重编码
- **文件夹监听**：新图片落盘自动加水印（文件事件 + 周期扫描双保险，防半写、防回环），服务重启自动恢复
- **本地数据库去重**：按「路径 + 修改时间 + 大小」记录已输出的图片，批量与监听都能跳过已处理的文件
- **只处理打星图片**：与选图页联动，批量只处理达到指定星级的图（过滤发生在解码之前）
- **完成后打开文件夹**（桌面版）：任务完成可自动打开输出目录
- **方案保存**：logo 文件 + 全部分组布局 + 全局参数一键保存，下拉选择即可恢复
- **CLI 与 HTTP API**：不开界面也能批量处理，方便脚本和 AI Agent 调用（见 [AGENTS.md](AGENTS.md)）

**发布与文案（识图生成）**
- **发布页签**：上传待发布图片（**组图最多 9 张**，可直接拖入）+ 选平台 + 一句话描述场景，视觉模型识别画面后按平台格式给出**候选标题、正文、话题、@ 建议**，逐块复制到各平台手动发布（不代发）
- **修改意见**：对上一版不满意就写一句意见（带上一次结果作为单次上下文重新生成）；「停止生成」随时打断
- **历史截图参考**：过往发过的内容拖入 / Ctrl+V 粘贴 / 选文件皆可，最多 3 张，模型模仿其语气与话题习惯
- **平台默认规则**：话题语言、标题长度等按平台内置（Instagram 双语话题 / 小红书中文话题等），以实际发布效果为准
- **模型自由**：走 OpenAI 兼容接口（10router 等），模型面板按供应商分组挑选视觉模型；密钥存本机数据目录，**不下发前端、不进任何接口响应**

**选图打分（快速选片）**
- **极速打星**：网格缩略图 + 键盘 1-5 / 0 打星（0 = 取消），点缩略图进全屏逐张过目（← → 翻页、滚轮缩放、拖拽平移看细节），大号星星悬停连续点亮
- **星级写进图片本体**：JPG 无损内嵌 XMP（0 画质损耗、无碎文件），Windows 资源管理器「分级」与 Lightroom 星级原生直读；非 JPG（如 RAW）写同名 `.xmp` sidecar；1 星自动附「淘汰」关键词
- **大相册秒开**：只读文件头部 128KB + 16 路并发扫描，830 张网络盘大图 1 秒内出列表；缩略图磁盘缓存，原图被替换自动失效
- **选图 → 批量闭环**：选目录一键跳选图打分；快捷筛选胶囊（全部 / 未打星 / 已打星 / ★★★+，带实时计数）、卡片状态角标、全屏预览「打星后自动下一张」；关联规则（重命名 / 裁剪 / 尺寸 / 水印方案）原地弹窗设置，摘要栏实时联动，选完直接「前往批量处理」

**下载（视频 / 图文）**
- **链接下载**：粘贴 Instagram / 小红书 / 抖音 / YouTube 等链接（或整段分享文本，自动提取链接）交本机 `yt-dlp` 下载到数据目录 `downloads/`；同时最多 2 个任务，可取消，记录持久化
- **小红书笔记**：解析笔记页数据拿相册图直链 —— 图文笔记直接下全部相册图，视频笔记 = 相册图 + 视频；失效链接给出重新分享的指引
- **图片帖**：yt-dlp 报「没有视频」时自动降级 `gallery-dl` 重试（Instagram 图文帖）；需要登录的平台把浏览器导出的 `cookies.txt` 放到下载目录即自动带上
- **预览与保存**：完成后弹窗预览（图片灯箱 / 视频播放 / 组图翻页），点文件名从该张开始预览，预览里「保存到本机」；桌面版顶栏常驻「打开下载文件夹」
- 依赖：本机需安装 `yt-dlp`（`pip install -U yt-dlp`）；图片帖另需 `gallery-dl`（可选）

## 快速开始

### 桌面版（Windows / macOS）

从 [Releases](https://github.com/techysy/imgmark/releases/latest) 下载安装即可。

- 使用系统原生文件对话框：多选图片直接处理本地路径（不经过上传）、选择文件夹、按扩展名过滤水印源
- 关闭窗口后缩到**系统托盘**常驻，文件夹监听继续运行；托盘菜单可显示主窗口、查看监听数量、退出
- 内嵌服务只监听本机（`127.0.0.1`），默认端口 28110，被占用时自动顺延；已有 ImgMark 实例则直接复用

### 飞牛 fnOS

1. 从 Releases 下载 fpk（推荐 `window` 变体），放到应用中心扫描目录（如 `/vol1/1000/fnOS App/fpk/imgmark/`），在应用中心「手动安装」
2. 打开应用 →「图片来源」→「飞牛授权目录」→「＋ 选择并授权目录」
   - **个人目录**（所有用户可用）：选中即完成授权
   - **共享目录**（仅管理员）：授权给整个应用
3. 浏览并选择图片目录，开始处理；结果写入该目录下的 `_watermarked` 子目录

> 独立浏览器（非 fnOS 桌面）打开时无法发起新授权，但此前授权过的目录可以正常使用。
> 安装报「设置目录权限失败」时改用 `compat` 变体（该变体无飞牛授权目录功能，请用本地路径或上传）。

### 从源码运行（任意系统）

需要 Node.js ≥ 20.9。

```bash
git clone https://github.com/techysy/imgmark.git
cd imgmark/app/server
npm install
npm start          # 打开 http://127.0.0.1:28110
```

非 fnOS 环境下「飞牛授权目录」页签不可用，用「本地路径」或「上传图片」即可。端口可用 `PORT=28120 npm start` 修改。

> ImgMark 尚未发布到 npm 仓库。需要程序化调用时，可在本仓库中 `require('./app/server')`，导出 `prepareWatermark` / `composeWatermark` / `composeGroups` / `buildGroupWatermark` / `mergeWatermarks` / `analyzeInk`。

## CLI 用法

```bash
cd app/server

# 多个 logo 并排合并成一个透明 PNG
node bin/wm.js prepare brand.png partner.ai --merge -o combined.png --gap 10

# 批量加水印（水印源自动先转透明 PNG；-w 可重复 = 多 logo 并排）
node bin/wm.js apply -w brand.png -w partner.png -i /path/to/photos \
  --pos se --size 20 --opacity 80 --margin 3 --recursive \
  --format auto --quality 90 -o /path/to/photos/_watermarked

# 启动 Web 界面
node bin/wm.js serve
```

常用参数：

| 参数 | 说明 |
| --- | --- |
| `--pos nw\|n\|ne\|w\|c\|e\|sw\|s\|se` | 位置（默认 `se` 右下） |
| `--size 20` / `--opacity 80` / `--margin 3` | 大小（占宽 %）/ 不透明度 / 边距（占短边 %） |
| `--tile --tile-gap 10` | 平铺 + 间距 % |
| `--rotate 30` | 水印旋转角度 |
| `--crop "55,55,40,40"` | 裁剪水印源：从 x,y 起取 w×h（百分比）；多 logo 用分号分隔，空段表示不裁 |
| `--trim` | 自动裁掉水印源边缘空白 |
| `--format auto\|png\|jpeg\|webp --quality 90` | 输出格式与质量 |
| `--mozjpeg` | JPEG 体积优先：小约 10–15%，但编码慢约 5 倍 |
| `--overwrite` | 覆盖原图（危险，不可恢复；此时强制保持原格式） |
| `--bg auto\|white\|black --tolerance 40 --force` | 去底参数 |
| `--concurrency 3 --suffix _wm` | 并发数 / 输出文件名后缀 |

CLI 暂不支持分组布局、文件夹监听和数据库去重，这三项请用 Web 界面或 HTTP API。

## HTTP API

> 🤖 给 AI Agent 用的完整操作手册（含可直接复制的 curl 示例）见 [AGENTS.md](AGENTS.md)。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/prepare` | multipart `watermark`（可多个）。**分组模式**（`split=true`）：每个 logo 独立去底，返回 `{id, logos:[…]}` 供 `groups` 引用；**合并模式**（默认）：多 logo 并排合成一个透明 PNG。参数：`bg / tolerance / force / maxSize / trim / crop / gap / equalHeight` |
| POST | `/api/preview` | `{watermarkId, options, groups, orient}` → 内置示例图的合成预览（`orient` 可选 `landscape`/`portrait`，默认横图）；开启亮度自适应时额外返回暗图预览 `previewAuto` |
| POST | `/api/process` | multipart：`payload`（JSON）+ 可选 `files[]`；`mode=local / upload / local-files / fnos` → `{jobId}`；`skipProcessed:true` 跳过已处理文件 |
| GET | `/api/jobs/:id` | 任务进度（逐文件实时更新）与逐文件结果 |
| GET | `/api/jobs/:id/file/:idx` | 上传模式下载单个结果 |
| GET / POST | `/api/watchers` | 文件夹监听列表 / 建立监听 `{inputDir, outputDir?, recursive?, watermarkId, groups, options}` |
| DELETE | `/api/watchers/:id` | 删除监听 |
| POST | `/api/watchers/:id/rescan` | 立即全量扫描 |
| GET | `/api/db/stats` | 本地数据库记录数 |
| GET / POST | `/api/presets` | 方案列表 / 保存方案（multipart：`logos` 原文件 + `payload` JSON `{name, groups, options}`；同名覆盖） |
| GET | `/api/presets/:id/file/:idx` | 下载方案中第 idx 个 logo 原文件 |
| DELETE | `/api/presets/:id` | 删除方案（连同拷贝的 logo 文件） |
| POST | `/api/browse` | 本地目录浏览 |
| GET | `/api/copy/platforms` | 发布页签的平台与默认文案规则 |
| GET | `/api/copy/models` | 视觉模型列表（读模型服务 `/v1/models`，只保留视觉能力） |
| GET / PUT | `/api/copy/config` | 模型服务配置（`baseUrl / model`；密钥只写不回读，`clearKey:true` 清除） |
| GET / POST | `/api/copy/refs` | 历史参考截图列表 / 上传（multipart `file`，存 JPEG 缩略图） |
| GET / DELETE | `/api/copy/refs/:id` | 读取（`/file`）/ 删除参考截图 |
| POST | `/api/copy/generate` | multipart：`image`（可重复，最多 9 张）+ `payload` `{platform, scene, model, refIds, feedback?, previous?}` → `{titles, body, hashtags, mentions}` |
| GET | `/api/cull/list` | 选图打分：列目录图片与星级（`?dir=&recursive=1`，头部 128KB 快扫） |
| GET | `/api/cull/thumb` | 选图缩略图（`?file=&size=big` → 1600px 全屏预览；磁盘缓存） |
| POST | `/api/cull/set` | 手动打星 `{file, rating:0-5, labels?}`：JPG 无损内嵌 XMP，非 JPG 写 sidecar |
| POST | `/api/cull` | 自动预评分任务 `{inputDir, writeXmp?, recursive?}` → `{jobId}`（UI 已移除入口，仅 API / CLI） |
| GET | `/api/strava/meta` | Strava 运动贴图可选清单（版式 / 品牌配色 / 字体 / 路线色 / 指标说明） |
| POST | `/api/strava/parse` | multipart `file`（`.fit` / `.gpx`）→ 轨迹摘要与 `trackId`（供分组 `strava.trackId` 引用） |
| POST | `/api/strava/panel/activities` | 拉取 Strava Panel 最近活动 `{baseUrl, token?, search?, type?, limit?}` |
| POST | `/api/strava/panel/import` | 导入 Strava Panel 活动与传感器流 `{baseUrl, activityId, token?, unit?, speedMode?}` → 轨迹摘要与 `trackId` |
| POST | `/api/strava/stats` | 按区间重算轨迹数据 `{trackId, i0?, i1?, disabledCps?, unit?, speedMode?}` |
| POST | `/api/presets/:id/strava` | 从落盘方案恢复 Strava 轨迹并返回 `{tracks:[{stravaFile, trackId, summary}]}` |
| GET | `/api/download/jobs` | 下载任务列表（含组图 `files` 清单）+ 工具 / cookies 状态 |
| POST | `/api/download/start` | 发起下载 `{url}`（可传整段分享文本，自动提取链接）→ `{job}` |
| POST | `/api/download/:id/cancel` · `/api/download/:id/delete` | 取消进行中的任务 / 删除记录（`{file:true}` 连同已下载文件一起删） |
| GET | `/api/download/:id/file` · `/api/download/:id/file/:name` | 下载单个文件 / 组图目录里的单个文件 |
| GET | `/api/fnos/status` · `/api/fnos/folders` | fnOS 开放 API 可用性 / 已授权目录 |
| POST | `/api/fnos/list` · `/api/fnos/delete-authorization` | 列授权目录内容（先做 ACL 校验）/ 删除授权 |

`options`：`position, sizePct, opacity, marginPct, offsetX, offsetY, rotate, tile, tileGapPct, format(auto|png|jpeg|webp), quality, mozjpeg, autoColor, sizeBase(long|short|width), cropRatio, cropRatioPort, cropAnchor(smart|center), maxLongEdge, rename`（重命名模板，如 `{model}_{date}_{n:3}`）

`groups`：`[{logos:[序号], position, sizePct, marginPct, direction(h|v), gapX, gapY, ratios[], opacity, offsetX, offsetY}]`。每个分组先把组内 logo 按方向、间距和比例拼成组合水印，再按 `sizePct`（占大小基准边 %）缩放、按 `position` 落位；开启 `autoColor` 时，组内 logo 全为纯黑白的分组按落点亮度整组切换黑 / 白标。分组还可以是**相机参数文字组**（`text: {...}`，按每张图的 EXIF 渲染）或 **Strava 运动组**（`strava: {trackId | stravaFile, preset, brandStyle, font, textTheme, metrics[], i0, i1, …}`），两者都不需要 logo 集；`/api/process` 另支持 `minRating`（只处理打星 ≥ N 的图片）。

## 项目结构

```
imgmark/
├── app/
│   ├── server/                    Node 服务（唯一 package.json）
│   │   ├── bin/wm.js              CLI
│   │   └── src/
│   │       ├── server.js          Express 路由、任务与水印状态
│   │       ├── core/
│   │       │   ├── transparency.js  底色识别 / 洪泛去底 / 羽化去色染
│   │       │   ├── watermark.js     水印准备、分组拼合、合成、编码
│   │       │   ├── batch.js         目录扫描、并发池、输出路径与重名处理
│   │       │   ├── watcher.js       文件夹监听
│   │       │   ├── rename.js        输出重命名模板（EXIF token / 序号补零）
│   │       │   ├── strava.js · fit.js · gpx.js · sticker.js  Strava 运动：轨迹解析、区间统计与贴图渲染
│   │       │   ├── downloader.js · xhs.js  链接下载任务管理 / 小红书笔记解析
│   │       │   ├── culling.js       选图打分（XMP 读写）
│   │       │   ├── copywriting.js   发布文案：平台规则 / 参考截图 / 视觉模型调用
│   │       │   └── db.js            本地处理数据库（去重）
│   │       ├── formats/
│   │       │   ├── ai.js            .ai → PNG（pdfjs，Ghostscript 兜底）
│   │       │   └── bmp.js           BMP 编解码
│   │       ├── fnos/                fnOS 开放平台客户端与 /api/fnos/* 路由
│   │       └── public/              单页前端
│   └── ui/                        fnOS 桌面入口配置与图标
├── desktop/                       Electron 桌面壳（托盘、原生对话框）
├── cmd/ · config/ · wizard/       fnOS 生命周期脚本、权限声明、设置向导
├── manifest · VERSION             fpk 清单与版本号
├── scripts/                       冒烟测试、Release 正文生成、fpk 打包、图标生成
└── docs/images/                   README 配图
```

<details>
<summary><b>开发者：桌面版与 fpk 本地打包</b></summary>

**桌面版**

```bash
cd desktop && npm install && npm run dev    # 开发
npm run dist                                # 打包 → dist/
```

前端检测到 `window.imgmarkDesktop` 后自动启用原生对话框：水印文件选择走原生对话框、「上传图片」变为本地文件路径直处理、「本地路径」页签出现「选择文件夹」按钮；纯浏览器环境自动降级。

**fpk**

```bash
./scripts/build-fpk.sh x86     # 需在 Linux 上运行（sharp 等依赖是平台相关二进制）；ARM 用 arm
```

- `manifest` 声明 `install_dep_apps = nodejs_v24`、`micro_app = true`（启用 JS SDK 必需）
- `config/resource` 声明 api-scope：`trim.file.userAccess` / `trim.file.sharedAccess` / `trim.file.userAcl` / `trim.file.path` / `trim.system.getPlatformConfig`
- 服务端口 28110（`TRIM_SERVICE_PORT` 可覆盖），数据目录 `TRIM_PKGVAR`

**fnOS 后端 API 调用约定**（`src/fnos/trimapp.js` 已封装）：`POST /api/v1/trimapp`，经 Unix Socket `/var/run/trim_open_gateway_apiscope.socket`，`Authorization: Bearer ${TRIM_API_TOKEN}`（系统注入，每次现读不落盘），请求体 `{reqId, req, appName, data}` → `{code, msg, data}`。

**发版**

1. 在 [CHANGELOG.md](CHANGELOG.md) 顶部补充新版本小节
2. 更新 `VERSION`、`manifest`（version / changelog）、`app/server/package.json`、`desktop/package.json` 中的版本号
3. 推送 `v*` tag：CI 自动构建 Windows / macOS / fpk 安装包，并从 CHANGELOG 生成 Release 正文（缺少对应小节时构建会失败）

</details>

## 已知限制

- Web 界面无鉴权，属局域网工具，请勿直接暴露到公网（远程访问建议走 FN Connect + fnOS 侧访问控制）
- 「发布」页签需自备 OpenAI 兼容的视觉模型服务（服务地址与密钥在「模型设置」里配置）；平台规则为默认经验值，请以实际发布效果为准
- `.ai` 需以「创建 PDF 兼容文件」方式保存；纯 PostScript 的旧版 AI 需要系统安装 Ghostscript
- BMP 不支持 RLE 压缩格式
- 服务重启后需重新选择 logo 或恢复方案（处理后的水印缓存在临时目录，映射关系在内存中）；文件夹监听会转为暂停，需重新建立
- 「方案」保存在服务端数据目录（`dataDir/presets`，logo 原文件会拷贝一份进去），换浏览器、清缓存、重启后仍可用；恢复方案时会自动重新准备水印
- 飞牛目录授权为单选（平台限制）
- 大小基准按比例计算：混用不同分辨率的图片时，水印像素尺寸会随分辨率缩放

## 测试

```bash
cd app/server && npm install && cd ../..
node scripts/smoke-test.js                  # 39 项：去底 / 合成 / 批量 / CLI / HTTP / 分组 / 监听 / 去重 / BMP 等全链路
node app/server/scripts/routes-smoke.js     # 24 项：路由判定（真实起服务发请求）
node app/server/scripts/copy-smoke.js       # 12 项：发布文案（本地 mock 模型，不打真实 API）
```

## 许可证

[MIT](LICENSE)
