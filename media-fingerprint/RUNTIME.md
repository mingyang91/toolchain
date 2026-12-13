# 隔离运行环境

一期实测环境是 Apple Silicon、Python 3.12、FFmpeg/ffprobe 9.1、jpeg-xl 0.13.0、OpenJDK 25 和 BCA 2.6.0。用仓库外目录保存虚拟环境、第三方 CLI、模型、配置和所有输出。Python 固定版本见 [pyproject.toml](pyproject.toml)。

1.0.2 用 PyAV 19.1.0。上游修复了有 libdav1d 时选取 AV1 硬解码器的问题。实测官方 macOS arm64 wheel 的 SHA-256 是 `13cc54108dbbc010a15d94692319dd4184ec21cba46616f0517bf589dbdf8143`。1.0.1 冻结环境仍使用 PyAV 17.1.0。 [PyAV 发布说明和校验](https://github.com/PyAV-Org/PyAV/releases/tag/v19.1.0)

1.0.4 沿用 1.0.3 的依赖及目录格式。Apple Silicon 可选 `device = "mps"`。`query_decoder = "auto"` 会优先用软件解码像素数不超过 1280×896 的 H.264 及不超过 1280×720 的 AV1。H.264 使用帧级线程。其他支持的源可用 VideoToolbox，仅将采样帧转到主内存。`query_decoder = "software"` 固定软件解码。`query_decoder = "videotoolbox"` 优先硬解，设备或解码失败时回退。输出 `stages.decode` 可核对实际选择。

本机查询保持默认原生 PDQ 八方向，计算可与解码重叠。`query_pdq = "legacy"` 仍可复现逐方向 PDQ，原主动 URL 的 PDQ 路径为逐方向。现有 1.0.3 配置可直接继续使用。默认精简目录、原件清单和可选缓存见 [回查和本机查询](RELATIONS.md)。

```sh
uv venv --python python3.12 "$MFP_RUN/venv"
uv pip install --python "$MFP_RUN/venv/bin/python" -r pyproject.toml --extra evaluation
```

macOS 的 OpenCV 轮子与 PyAV 轮子可能各自带有一个 libavdevice。实测环境替换了同版本的本机构建 wheel，OpenCV 只编几何和图像模块，视频解码由 PyAV 完成。无需设置 OpenMP 重复加载开关。Torch 在常驻子进程内使用自身的 OpenMP，FAISS 留在宿主进程。

实测 OpenCV wheel 为 `opencv_python_headless-4.14.0.94-cp312-cp312-macosx_27_0_arm64.whl`，SHA-256 `c7e1f8ffa7c170cbb63c792d17ea1b138d75d44a6166dc2ddd8aaf422eda91b1`。重编译可能因构建环境和时间而产生不同 wheel 校验值。

```sh
uv venv --seed --python python3.12 "$MFP_RUN/cv-build"
"$MFP_RUN/cv-build/bin/python" -m pip install 'scikit-build==0.18.1' 'numpy==2.5.5' setuptools wheel packaging ninja
export CMAKE_BUILD_PARALLEL_LEVEL=4
export CMAKE_ARGS='-DWITH_FFMPEG=OFF -DWITH_AVFOUNDATION=OFF -DWITH_V4L=OFF -DBUILD_LIST=core,imgproc,imgcodecs,features2d,calib3d,python3 -DBUILD_TESTS=OFF -DBUILD_PERF_TESTS=OFF -DBUILD_DOCS=OFF -DWITH_IPP=OFF -DWITH_OPENCL=OFF'
"$MFP_RUN/cv-build/bin/python" -m pip wheel --no-build-isolation --no-binary opencv-python-headless \
  --no-deps --wheel-dir "$MFP_RUN/cv-wheel" opencv-python-headless==4.14.0.94
uv pip install --python "$MFP_RUN/venv/bin/python" --no-index --no-deps --reinstall "$MFP_RUN"/cv-wheel/*.whl
```

构建配置需要在仓库外执行，并将 pip、uv 缓存或临时目录设为仓库外路径。可用 `python -B -c 'import av, cv2; print(cv2.getBuildInformation())'` 核对。

## 后端

- Olaf 使用 [v3.4.0 macOS arm64 上游包](https://github.com/JorenSix/Olaf/releases/tag/v3.4.0)，SHA-256 `5c250a946a5fa8c29f8736d80692622d318c6ef54857a50e4fa584d8006fe8da`。保存和查询都在目录对应的独立 LMDB 内运行。
- Panako 从 [09afa5fab0383c0cbb2c84b84411c37def0a7e58](https://github.com/JorenSix/Panako/tree/09afa5fab0383c0cbb2c84b84411c37def0a7e58) 独立构建。源码归档 SHA-256 `c68bb1baa5524a2481b455d653b8a88d55a2f4c3633854f15ee85449007ae8d5`。在仓库外解包，用 OpenJDK 25 和隔离的 `GRADLE_USER_HOME` 执行 `./gradlew --no-daemon shadowJar`。实测产物 `panako-2.1-all.jar` SHA-256 `6274d3d08fb358256038b7cdc6762ce04ec033fb931cc1595a35632548a1d173`。2022 年发布 jar 的 macOS JNI 为 x86_64，在本机 arm64 上失败。新构建用 JGaborator 0.7，arm64 回退 JNI 已核验。
- SSCD 仅用于批准的本机评测。从 [Meta 的官方 TorchScript artifact](https://dl.fbaipublicfiles.com/sscd-copy-detection/sscd_disc_mixup.torchscript.pt) 获取 `sscd_disc_mixup.torchscript.pt`。SHA-256 `9f26bd4c848cc19b73d2ae92eea6e04886f61a7b764ceb7a13aeee62e6a6db56` 是本机下载值，推理前自动核对。CPU 和 MPS 用同一 512 维模型及 int8 量化。

```toml
device = "mps"
threads = 2
fps = 2
index_decoder = "software"
sscd_weight = "sscd_disc_mixup.torchscript.pt"
olaf = "bin/olaf"
panako_jar = "panako-2.1-all.jar"
java = "java"
```

相对程序和模型路径从 TOML 所在目录解析，`java = "java"` 从 PATH 解析。Mac CPU 可设 `device = "cpu"`。MPS 推理计时做了设备同步。FEVM 的 AMD Radeon 8060S 使用 `device = "rocm"` 和该系统可用的 AMD HIP PyTorch 构建，调用同一权重。已确认现有 Ubuntu Core 26 实例的设备权限不足，FEVM 硬件待测。环境准备好后运行 `doctor`，它会实际嵌入一张合成图并报告 HIP 版本和设备。缺少 HIP、MPS 或音频后端时结果显式降级。

开发和日常运行采用默认沙盒与 CPU 配置。显式 MPS 配置若取不到设备会报告 `mps_unavailable`。正式 MPS 验收与 VideoToolbox 测速按需使用当次沙盒外权限，并以模型的实际设备和入库行的实际解码后端为证。

设 `index_decoder = "videotoolbox_av1"` 可选择本机 AV1 硬解建库。默认 `software`，已有同内容的条目继续复用。硬解入库仅接受 MP4、MOV 或 M4V 的 8/10 位 4:2:0 AV1，最长编码边 4096。首帧的 PTS、显示元数据和抽帧 RGB 会与软件解码对照；硬件状态、缺帧或元数据异常会丢弃该次暂存并重头软件解码。查询和网络解码保持原流程。要对同一素材重新测两种模式，请用两个新目录。

## 当前工程边界

FAISS 使用可持久化的 Flat Hamming 和 int8 标量量化内积检索。查询计算随索引向量数增长。索引逐帧解码，按配置批次提取特征，并在私有临时目录内分批落盘。查询原始采样画面按需从临时文件读取，缓存和模型输入批次均有界。候选时序记录与采样量成比例。索引运行后使用相同的采样配置打开同一目录；需要切换采样频率或尺寸时可在新目录重建。

`max_asset_seconds` 默认为 21,600 秒。已知素材时长超过该值会在入库时返回失败，视频解码也按 PTS 限定。若需要直接索引更长的单个本机资产，可在配置提高 `max_asset_seconds` 并重放原 ID 的 `upsert`。提高时长会增加暂存磁盘、特征数量和处理时间。CLI 目前需要调用方自行处理源片分段和原轴投影。

网络端支持 MP4/MOV Range、静态 HLS TS/fMP4 和静态 DASH fMP4 的 SegmentTemplate/Timeline、SegmentList。直播、加密或 DRM、未选择的音轨、外部引用及无法确认的整片是未覆盖情况。总耗时包括本机融合，网络取样耗时单列。小样本吞吐由夹具测量，全库性能需另行采集。
