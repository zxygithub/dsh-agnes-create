# 界面截图（市场详情页用）

市场（awesome-dsh-plugin → 各 storefront 的插件详情页）会从本仓库**根目录的
`screenshots.json`** 读取 1–8 张截图，像 App Store 一样展示。路径相对该文件。

## 放什么

把截好的图放到本目录，文件名按下表（顺序即展示顺序，第一张是首图）：

| 文件名 | 拍什么 |
| --- | --- |
| `01-panel.webp` | 主面板（图片模式），有生成结果、参考图区有图，带一点窗口边缘 |
| `02-img2img.webp` | 图生图 / 多图合成：2–3 张参考图 + 提示词 + 结果 |
| `03-video.webp` | 视频模式（关键帧最好），能看到任务状态 / 进度 |
| `04-batch.webp` | 批量 4 张的结果网格，或停靠到右侧栏的紧凑版式 |

## 拍照要求

- macOS：`⌘⇧4` 区域截图；把面板连同一点窗口背景框进去，别只截面板本体。
- 单张 ≤ 4 MB，宽度 1600 px 左右（市场会走 images.weserv.nl 缩放，太大没意义）。
仓库里只存压好的 `.webp`，原图放在 `_originals/`（已在 `.gitignore` 里，不进仓库）。
- **不要出现 API Key 路径 / 文件内容**：设置卡片展开时留意。
- 中英文界面各拍一张也可以（多语言是卖点）。

## 生成 screenshots.json

```bash
node scripts/screenshots.mjs           # 只检查当前目录里有什么
node scripts/screenshots.mjs --write   # 按文件名顺序生成 ../screenshots.json
```

市场只认 **GitHub 托管**的图片（本目录的相对路径会解析成
`raw.githubusercontent.com/...`），第三方图床会被拒。改图后直接覆盖同名文件即可，
市场会给 URL 自动加 `?v=<etag>` 做缓存击穿。
