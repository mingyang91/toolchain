# 建库回查和本机查询

1.0.4 可在已建 1.0.3 目录上直接查询。使用无缩略图目录时，同一次本机查询复用已验证的参考文件句柄，按关键帧合并读取。请求跨多个关键帧组时最多用两个经同一文件身份检查的读取句柄并行验证。进程内最多保留 256 张、总计 24 MiB 的短期验证图，复用前仍检查目录版本、物化状态和文件身份。原件清单更新时清理该缓存。查询退出时关闭参考文件句柄。

## 建库与顺序

新库的 `apply` 和 `index-dir` 默认运行建库回查。配置 `build_relations = false` 可暂停计算，入库仍原子登记待回查修订。再用默认开启的配置运行 `repair` 可补齐。普通 v1 事件以调用时路径对应的当前字节为准。调用方可重放同内容，并按原 ID 改名。v1 事件没有上游顺序标识。跨版本乱序请使用 `apply-revisions`。

`apply-revisions` 接收 [v2 事件](schemas/catalog-events.v2.schema.json)，依旧输出 [v1 回执](schemas/v1.schema.json)。`revision` 是每个 ID 独立递增的正整数，删除也占一个版本。`sha256` 为完整源文件校验。已接受事件的同版本重放直接返回 `unchanged`。旧版本返回 `unchanged` 和 `stale_source_revision`。同版本但不同操作、路径或摘要返回 `failed` 和 `source_revision_conflict`。失败的当前版本可按同一事件重试。已交由有序入口管理的 ID 接受有序事件。外部生产者可并发写各自的事件清单，目录的写锁串行提交。

```jsonl
{"schema_version":2,"op":"upsert","media_id":"clip-42","revision":7,"path":"clip.mp4","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}
{"schema_version":2,"op":"delete","media_id":"clip-42","revision":8}
```

写入前读取大小和开头至多 262144 字节的 SHA-256。入库沿用这批开头字节，继续遍历剩余字节一次，同时计算并保存完整 SHA-256、MD5 和 SHA-1。完整 SHA-256 相等且已有当前可复用特征时，新 ID 直接复用视觉特征及音频记录，各自持有独立目录修订。查询在解码前进行大小和前缀找候选，并通过完整 SHA-256 核验精确命中。小文件前缀覆盖全件，仍执行完整摘要比较。回查遍历同 SHA 的所有当前 ID。普通 v1 查询继续最多返回五项。

## 关系和分组 JSONL

```sh
"$MFP_PY" -B -m mfp --config "$MFP_CONFIG" --catalog "$MFP_CATALOG" relations --out "$MFP_RUN/relations.jsonl"
"$MFP_PY" -B -m mfp --config "$MFP_CONFIG" --catalog "$MFP_CATALOG" duplicate-groups --out "$MFP_RUN/groups.jsonl"
"$MFP_PY" -B -m mfp --config "$MFP_CONFIG" --catalog "$MFP_CATALOG" --sources "$MFP_SOURCES" repair
```

两份导出使用同一份 [关系 Schema](schemas/relations.v1.schema.json)，首行为 `status`。`ready` 表示当前目录在所列能力下已完成。`incomplete` 及 `unfinished_assets` 报告未完成、失败、旧特征、音频或索引缺口。`disabled` 表示配置暂停计算。`relation_count` 为当前修订的直连边总数。缺口状态仍可导出有效的已记录直连边。请连同首行传递报告。零条边可对应空库、完成后无匹配，或计算尚未完成。

每条 `relation` 按不透明 ID 的字典顺序给出 `a`、`b` 和各自当前目录修订。方向 `a_in_b` 和 `b_in_a` 表示谁是片段或截图，`symmetric` 表示对称。`mappings` 使用双方相对于本文件起点的毫秒半开区间。截图一侧为 `null`。多段拼接逐段给出。`evidence_query_side` 指明详细证据里的 `query` 对应 `a` 或 `b`。

| `relation` | 直接依据 |
| --- | --- |
| `byte_identical` | 完整文件 SHA-256 一致 |
| `jpeg_equivalent` | 可逆 JXL 重建出的 JPEG 与对方 JPEG 字节一致，或两份 JXL 重建出同一 JPEG |
| `content_equivalent` | 几何、时间和指纹支持同一内容，包括变换后的副本 |
| `contains`、`overlap` | 一方包含另一方，或在已验证片段上相交 |
| `screenshot` | 独立图片经几何核验与视频帧相符 |
| `same_audio_different_visual` | 音频证据强，已比较的对齐画面冲突 |
| `same_audio_visual_unverified` | 音频证据强，画面仍不足以建立视觉关系 |

前三类可形成重复组。成员有各自修订，`direct_edge_ids` 枚举实际连边。A–B 和 B–C 即使在同组，也需要独立证据才能出现 A–C。片段、截图和音频关系只出现在关系导出。导出从目录的当前事务视图读取。成员删除或替换时，旧修订的边随目录事务失效。组 ID 随成员集合稳定，边 ID 随端点修订变化。报告不含媒体路径、摘要原值、特征向量、像素或 WAV。传入像绝对路径的 ID 会以稳定脱敏值导出。

关系任务在 SQLite 内和资产提交，批末从更新后的 FAISS 和 SQLite 回查。同批特征无需等下次重开。计算使用已提取的八方向 PDQ、原 SSCD 向量、PTS、已生成的几何输入及持久化音频证据。索引按批落盘。跨批需要像素时按下节查原件的指定帧。修复时无须重新提取整条查询的视觉和音频特征。视觉回查的定位受采样间距、画面变化、可用片段与轨道质量影响。静态背景的几何一致需要额外时间锚定才能形成整片重复组。

回查的双照片候选有 PDQ 依据或至少 0.90 的 SSCD 余弦相似度，两路均走几何复核。这个门槛压缩视觉特征高度相关的图片集的工作量。大裁剪可能只有 v1 查询能召回。视频和跨类型搜索仍使用原 SSCD 门槛。同一候选视频内保留不同时间的位置、PDQ 和音频锚点，颜色一致性用于筛查由同一图案或固定背景引出的误配。

## 精简索引和原件清单

`retain_thumbnails = false` 与 `retain_audio_wav = false` 是独立默认值。建库批内可暂存已生成的几何帧，退出时清理，下一次打开目录也会清理中断留下的批内暂存。正常提交后的默认 SQLite 只保存特征、时钟和引用。配置为 `true` 时分别保留缩略图和 WAV。配置已经落到既有资产的缓存按原资产保留，新建目录可统一使用新策略。

有音频的资产会保留完整 PCM 的校验信息，并在配置了 Panako 时保留非可还原的指纹缓存。两种后端都完成后，默认删除目录自有的暂存 WAV。失败的外部索引任务可能仍保留待处理 WAV，`repair` 可重试。Panako 可凭缓存指纹和数字文件名物理删除记录。当前 Olaf CLI 删除仍依赖原 PCM。精简库把此类记录通过修订表即时退役，扩展后端返回额度以保留当前记录的候选空间，并在导出标记 `olaf_retired_filtered`。此计数也描述还占用 Olaf 文件空间的退役量。用当前资产清单重建一个新目录可回收空间，`retain_audio_wav = true` 可供后续更新执行 Olaf 的物理删除。 [Olaf 删除接口](https://github.com/JorenSix/Olaf#delete-fingerprints)

顶层 `--sources FILE` 使用 [原件清单 v1](schemas/sources.v1.schema.json)，每个 `media_id` 一行。`root` 是这次授权读取的本机绝对根目录，`path` 是根内相对路径。`size_bytes` 和 `sha256` 必须匹配目录及实际文件。v1 资产的 `revision` 用完整 SHA-256，有序资产用最新上游事件 revision。`state` 可为 `materialized`、`placeholder` 或 `unavailable`。程序只读取已物化文件，会核对打开的文件版本和完整校验。明确指定清单后，缺条目、缺文件、占位、权限不足或版本不符会使需用画面核验的候选保留并标记证据不足。库内暂存相对路径不会作为替代来源。

同根日常用法可在没有清单时提供 `query --root`、`apply --root` 或 `repair --root`。程序只尝试该次明确给出的根及目录中的相对路径，并校验版本。来自其他根的引用，以及精简库的 `query-url` 和片段深查，应提供原件清单。对较长 GOP 的目标帧使用有界预卷，超过限制时报告画面不可用。已有缓存的旧目录可打开和查询。旧目录尚无齐全新特征时，报告明确显示 `legacy_features_unverified`。

保留旧库并建立精简库的示例。多根可分批，使用同一新目录和当前原件清单。

```sh
"$MFP_PY" -B -m mfp --config "$MFP_CONFIG" --catalog "$MFP_RUN/new-catalog" \
  --sources "$MFP_SOURCES" apply --root "$MFP_MEDIA" --input "$MFP_EVENTS" \
  --metadata "$MFP_RUN/new-index.json"
"$MFP_PY" -B -m mfp --config "$MFP_CONFIG" --catalog "$MFP_RUN/new-catalog" \
  duplicate-groups --out "$MFP_RUN/new-groups.jsonl"
```

## 独立浅查、深查和常驻

`shallow --input -` 独立按大小、前缀 SHA-256 或完整摘要查目录。`size_bytes` 可与任意一种摘要联合。前缀命中只描述摘要值和可选大小一致。`deep --root FRAGMENTS --input -` 独立核验调用方已物化的有完整可解码容器的本地片段。支持一至四个片段，合计最多 12 MiB，每片最多 120 秒。`original_start_ms` 将检查结果平移到原文件时钟，`byte_span` 保留半开字节位置。仅提供字节位置时，结果明确使用 `fragment_ms`。缺少容器信息或位置的请求会失败。即使传入的片段自身可完整解码，结果仍只支持片段覆盖内的证据。

```jsonl
{"schema_version":1,"request_id":"shallow-1","op":"shallow","size_bytes":5112,"prefix_sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}
{"schema_version":1,"request_id":"deep-1","op":"deep","fragments":[{"path":"slice.mp4","original_start_ms":12000}]}
```

`query-stdio --root FRAGMENTS` 接收同样的 JSONL，每条处理完立即 flush 一行，通过 EOF 关闭，不监听端口。它在同一进程复用模型和 FAISS。等输入期间锁已释放，下一次查询可读到其他 CLI 已提交的新 generation，原件清单文件改变时重新验证。输出包括 `request_id`、`op`、`status` 及候选或片段结果。各输入输出见 [本机查询 Schema](schemas/probes.v1.schema.json)。Python 可调用 `mfp.probes.execute(Matcher(catalog), fragment_root, request)`。

## 成品与来源别名

可在有序 `upsert` 顶层增加 `source_aliases`。通过 `apply-revisions` 使用 `schema_version: 2`。需要同一个 `apply` 命令时用 `schema_version: 1`，并在该行给出成品自己的 `revision` 和完整 `sha256`。普通 v1 事件仍遵循原 Schema。更新时提交持久保存的全部当前别名，空数组或省略代表该修订没有别名。相同修订及相同别名集合可重放，集合内顺序和映射顺序不影响幂等。删除及替换事务会移除旧修订的别名。

```json
{
  "size_bytes": 987654,
  "prefix_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "coverage": "partial",
  "mappings": [{"source_ms": [500, 4500], "archive_ms": [0, 4000]}],
  "source_keys": [{"provider": "telegram", "namespace": "file_unique_id", "scope": "global", "id_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}]
}
```

这个例子是一项别名。别名需要调用方已知的整件 `sha256`、`sha1`、`md5` 或至少一个 `source_keys`。可省略未知的大小和摘要。末端时间为半开区间，`partial` 需有明确映射，可记录多段。只有来源关联时可用 `coverage: "unknown"`。键的 provider、namespace、scope 区分大小写，各为 1–64 个 ASCII 字母、数字、下划线、点或连字符。`scope` 使用 `global` 或调用方分配的非敏感域码。媒体侧先对规范标识 UTF-8 计算 `id_sha256`。原始 URL、帐号、凭据和原始 ID 留在调用方。服务器侧证据可用如 `server_etag_multipart` 的 namespace 单独登记来源键。别名顶层整件摘要字段供媒体侧实际计算的值使用。

```jsonl
{"schema_version":1,"request_id":"source-1","op":"shallow","source_key":{"provider":"telegram","namespace":"file_unique_id","scope":"global","id_sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}}
```

来源键独立按四字段全等查找。响应不回显摘要或键内容。普通大小及摘要检索也可返回两种 `match_role`。`archive_object` 来自成品直接索引，`source_alias` 来自来源，附 `alias_ref`、覆盖和映射。`revision` 是目录内容修订，`source_revision` 是有序事件号。若两路都命中，同一 ID 会各有一行。`total_candidates` 统计角色行，以 `offset` 和 `limit` 分页，存在后续结果时 `truncated` 为真。分页期间目录有更新时重新从首批获取。来源命中只描述来源与当期成品之间登记的覆盖关系，即使原件整摘要一致，也只表示该来源见过。它独立于片段深查、编目重复关系和成品字节快捷命中。
