# 入库与查询接口 v1

## 批量入库

```jsonl
{"schema_version":1,"op":"upsert","media_id":"asset-opaque-a","path":"examples/clip.mp4"}
{"schema_version":1,"op":"delete","media_id":"asset-opaque-b"}
```

调用方为生产资产分配并持久化不透明 `media_id`。同 ID 同内容重复导入可以重放。改名后用同 ID 和新路径 `upsert`，同路径内容更新也用原 ID。内容 SHA-256 单独用于确认字节和跳过重复计算，同内容的两个 ID 可以同时存在。删除按 ID 操作，重复删除返回 `unchanged`。图片时长为零。索引失败行附原因并继续处理批次。已确认写入新版本失败时，该 ID 的旧结果从有效目录移除，重跑成功后可再次检索。

每行输入输出见 [v1 Schema](schemas/v1.schema.json)。`index-dir` 为每个 collection 的新条目分配随机 ID 并附带路径。使用显式 ID 更新目录条目的路径会同时更新扫描映射。若由文件系统扫描独自观察到一个新位置，身份需要调用方给出原 ID。

1.0.3 的 `apply` stdout 仍逐行返回 v1 回执。新建库默认在提交后回查当前资产关系。可独立执行 `relations`、`duplicate-groups` 和 `repair`。需要抵御跨版本乱序的调用方使用 `apply-revisions`，为同一 ID 的新增、改名、内容替换及删除依次分配单调递增的版本。详细协议见 [回查和本机查询](RELATIONS.md)。

可逆 JPEG XL 和原 JPEG 的字节同源证据可双向检索。入库时对 JXL 用 `djxl --reconstruct_jpeg` 严格重建，复核受限目录内的源字节版本并把 JPEG 校验与该媒体的源版本一起缓存。查询时只有双方 JPEG 字节 SHA-256 一致才产生 `evidence.jpeg_reconstruction`。旧目录库可只对原 JXL 条目重放同 ID 的 `upsert` 补录证明，已有视觉向量不重算。普通 JXL、重建失败或版本不符走常规视觉判定。重建使用私有临时目录，输入、输出、像素、CPU、墙钟时间和进程 RSS 均有约束。

Python 调用时从模块目录运行解释器，或把模块目录放入 `PYTHONPATH`。申请者提供的根、配置和目录都是本地路径。

```python
from mfp.catalog import Catalog
from mfp.common import Settings
from mfp.matcher import Matcher

settings = Settings.load(config_toml)
with Catalog(catalog_directory, settings) as catalog:
    rows, index_metadata = catalog.apply(media_root, events)
    result = Matcher(catalog).query(query_root, "query-1", "examples/clip.mp4")
```

视频按解码后的显示 PTS 以 1 或 2 FPS 采样。连续相同的画面保留有效区间。应用以 SQLite 的提交和 generation 为准。视频及图像特征可从 SQLite 恢复，FAISS 用 generation 排队增删并在批次末落盘。进程锁串行化读取与更新。几何核验可以读取当前索引版本的缓存图或稀疏原件帧。附属音频库会重试持久化的待处理任务，过期音频 revision 即使还在外部库也从候选中过滤。可用 `repair` 重放持久化任务和修复 FAISS 检查点。

入库行的 `decoder` 报告请求选项、实际使用方式和回退原因。正常默认软件解码。显式启用 VideoToolbox 时，仅本机受支持的 AV1 容器可进入硬件路径。硬件阶段出错会清掉其待入库特征，再从头软件解码。内容未变的既有条目继续复用它的已提交特征。

## 结果

查询清单每行包含 `schema_version`、`query_id` 与 `path`。所有媒体路径是相应根目录下的相对路径。每个事件输出一个结果，最多五个有序候选；只有 `accepted_media_ids` 中的 ID 表示接受。检索得分只是排序分。

| relation | direction 示例 | 含义 |
| --- | --- | --- |
| `same_asset` | `full_asset_in_catalog`、`same_image`、`image_crop_overlap` | 整片有充分画面覆盖，或同一图像的原样、变体、裁剪 |
| `partial` | `query_is_catalog_excerpt` | 查询是库中某个视频的剪辑 |
| `partial` | `query_contains_catalog_excerpt` | 库里有查询的一段 |
| `partial` | `overlapping_segments`、`sampled_overlap` | 已定位交集，可能有多段，或仅获得网络样本 |
| `frame_of` | `query_is_catalog_frame`、`query_contains_catalog_image` | 截图或已收录图片与某视频帧相符 |
| `none` | 空 | 候选被拒绝或证据不足 |

`full_asset_in_catalog` 可供消费端归为整片已收录。`query_contains_catalog_excerpt` 与 `query_is_catalog_excerpt` 只能按各自方向处理片段，不能代替整片已收录。音频相同但 `audio_same_visual_conflict` 或 `audio_same_visual_unverified` 的候选保持拒绝；消费端可以展示音频证据，仍应以 `accepted_media_ids` 判定重复。

`mappings` 使用各自媒体原时间轴中的整数毫秒半开区间。每段可带源时间与查询时间的速率比，拼接使用各段的真实查询位置。图片对图像没有时间映射，截图查询的视频源段附 `query_ms: null`。`quality_comparison: null` 是二期的保留字段。

先取 Olaf 音频证据，再查八方向 PDQ。Olaf 覆盖不足时可调用 Panako。重模型跳过时，结果列出原因；高置信音频还须有强 PDQ 时序和画面核验。SSCD 用 int8 描述向量，图片裁剪与近重复会经 SIFT + RANSAC 及对齐残差复验。音频与画面不符、画面未验证分别给出拒判状态。证据和耗时分阶段记录，依赖不可用会留下具体状态。

网络输出给出请求与实读响应体字节、选窗、实际帧或音频覆盖、媒体全程覆盖、HTTP 状态和停止原因。`server_written_body_bytes` 由有测量能力的服务端补填，通用客户端为 null。本地回环验收以服务端逐次 socket send 的返回值单独计数。重试和预读分别计入。应用层字节上限、请求数和取样时限同时执行。拒绝 Range 的服务器可能在客户端关闭前向 TCP 缓冲区写出字节。部分样本不足时无命中为 `uncertain`，采样命中仍是 `partial`。
