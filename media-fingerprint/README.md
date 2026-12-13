# 本地媒体指纹

CLI **1.0.4**。本地图片和视频共享一个目录库，可直接使用 1.0.3 建好的目录。`apply` 和既有查询继续使用 JSONL **v1**。建库默认回查直接关系，可独立导出重复分组。网络取样支持 HTTP Range、HLS 和 DASH。

[输入和结果 Schema](schemas/v1.schema.json) · [入库 API](API.md) · [回查和本机查询](RELATIONS.md) · [运行环境](RUNTIME.md) · [范围和预算](SCOPE.md) · [上游许可](THIRD_PARTY.md)

## CLI

在模块目录执行。设定 `MFP_PY` 为仓库外隔离 Python 的绝对路径，`MFP_RUN` 为同机仓库外目录，`MFP_MEDIA` 为素材根目录。若需要 Olaf、Panako 或 SSCD，准备 [本机配置](RUNTIME.md)。

```sh
"$MFP_PY" -B -m mfp --version
"$MFP_PY" -B -m mfp --config "$MFP_RUN/local.toml" doctor
"$MFP_PY" -B -m mfp --config "$MFP_RUN/local.toml" --catalog "$MFP_RUN/catalog" \
  apply --root "$MFP_MEDIA" --input "$MFP_RUN/catalog-events.jsonl" --metadata "$MFP_RUN/index.json"
"$MFP_PY" -B -m mfp --config "$MFP_RUN/local.toml" --catalog "$MFP_RUN/catalog" \
  query --root "$MFP_MEDIA" --path examples/clip.mp4 --id query-1
```

`apply` 跟随调用方 ID。另有 `index-dir`、`query-batch`、`query-dir` 与 `repair`。目录导入记录独立分配的随机 ID，发现路径身份变更时用原 ID 显式 `upsert`，之后可继续扫描。除非传 `--prune`，目录扫描只新增或更新。所有命令均可用 `--help` 查看参数。

```sh
"$MFP_PY" -B -m mfp --config "$MFP_RUN/local.toml" --catalog "$MFP_RUN/catalog" \
  relations --out "$MFP_RUN/relations.jsonl"
"$MFP_PY" -B -m mfp --config "$MFP_RUN/local.toml" --catalog "$MFP_RUN/catalog" \
  duplicate-groups --out "$MFP_RUN/duplicate-groups.jsonl"
```

默认目录只持久化指纹和元数据。需要几何复核时，程序读取已校验原件的稀疏帧。同根本机查询用显式 `--root`。多根、短期入库暂存和主动 URL 查询可用顶层 `--sources` 传入当前原件清单。也可按需要分别启用 `retain_thumbnails` 和 `retain_audio_wav`。旧目录可安全打开，推荐在独立新目录重建 1.0.3 的精简索引及完整关系证据。

```sh
"$MFP_PY" -B -m mfp --config "$MFP_RUN/local.toml" --catalog "$MFP_RUN/catalog" \
  query-url --id sample-1 --url "$MEDIA_URL" --max-bytes 12582912 \
  --max-requests 160 --timeout 25 --window-ms 12000
```

网络默认从开头、25%、50%、75% 取窗。长片每窗 10–20 秒，短片缩短到最多约半片时间。把 `--window START_MS:END_MS` 重复传入可复测自定义窗口。Range 通过受计量的可寻址文件读取片头、尾 `moov` 和必要数据。HLS/DASH 先解析清晰 VOD 清单再选择分片。独立音轨支持 `--audio-only`，MP4 装在同一容器的轨道仍须读取与音频交织的字节。跨域分片需要显式的 `--allow-origin`。

## 检查与复跑

需要 BCA 2.6.0、FFmpeg、cjxl 和 djxl。命令从模块目录运行，Python 字节码与测试生成物留在仓库外。

```sh
"$MFP_PY" -B budget.py
"$MFP_PY" -B -m unittest discover -s tests -v
"$MFP_PY" -B tools/check_audio.py --config "$MFP_RUN/local.toml" --output "$MFP_RUN/synthetic-audio"
"$MFP_PY" -B tools/check_ingest.py --config "$MFP_RUN/local.toml" --output "$MFP_RUN/synthetic-ingest"
"$MFP_PY" -B tools/check_network.py --config "$MFP_RUN/local.toml" \
  --fixtures "$MFP_FIXTURES/network" --output "$MFP_RUN/loopback"
"$MFP_PY" -B tools/check_default_windows.py --config "$MFP_RUN/local.toml" --output "$MFP_RUN/default-windows"
"$MFP_PY" -B tools/check_videotoolbox.py --config "$MFP_RUN/local.toml" \
  --fixtures "$MFP_FIXTURES" --output "$MFP_RUN/videotoolbox"
"$MFP_PY" -B tools/evaluate.py calibration --fixtures "$MFP_FIXTURES" \
  --config "$MFP_RUN/local.toml" --output "$MFP_RUN/acceptance" --cold
"$MFP_PY" -B tools/evaluate.py freeze --fixtures "$MFP_FIXTURES" \
  --config "$MFP_RUN/local.toml" --output "$MFP_RUN/acceptance"
"$MFP_PY" -B tools/evaluate.py holdout --fixtures "$MFP_FIXTURES" \
  --config "$MFP_RUN/local.toml" --output "$MFP_RUN/acceptance" --cold
```

验收脚本从指定夹具生成每个 split 的最小清单，匹配进程只接收相对路径和不透明 ID。原评分器只在查完各 split 后执行。冻结内容包括实现、模型、外部程序与解释器版本、参数和并发。冷查询每条开新进程，热查询在一个复用 SQLite、FAISS 和模型的进程内顺序执行，系统页缓存照常运行。

夹具自带 `build_smoke.py` 与 `build_network.py`，可分别把公开合成素材重建到新的仓库外目录。两条命令都接收一个新输出目录作为位置参数。保留原夹具供交叉复核。

在已经评过的夹具上运行上述三步时，三个命令都加 `--regression`，并使用独立输出目录。1.0.1 首次留出结果和 1.0.1、1.0.2 冻结快照可以独立复核。
