# 04 LanceDB 与 Lance 列式格式初探

> 本章系统介绍 **LanceDB** 及其底层 **Lance 文件与表格式** 的核心设计，重点回答三个问题：① 为什么在已有 Parquet + Iceberg/Delta 的情况下还要设计 Lance 格式？② LanceDB 如何在对象存储和磁盘上实现低延迟向量检索与过滤？③ 它与传统列式 MergeTree（如 ClickHouse）在物理布局和版本管理上有何异同？
>
> 参考依据：Lance / LanceDB 官方架构文档与文件格式规范。
>
> [返回向量模块总览](./README.md) · [上一篇：向量数据库产品架构与选型](./03-向量数据库产品架构与选型.md) · [ClickHouse MergeTree 对比](../04-OLAP现代架构与ClickHouse/ClickHouse深度解析/02-MergeTree存储与表引擎.md)

---

## 1. 核心定位：把向量库做成“面向 AI 与随机读优化的列式湖仓格式”

与 Milvus（常驻多角色微服务集群）和 Qdrant（专用段式内存/mmap 引擎）不同，**LanceDB** 选择从最底层的**开放列式格式（Lance Format，基于 Apache Arrow 内存模型、Rust 实现）**切入：

- **同一份物理存储**同时服务三类负载：① 大规模顺序扫描（PyTorch / Ray 训练数据读取与 OLAP 聚合）；② 高并发随机点查（按行号回读向量对应的原文、图片或视频 Blob）；③ 向量 ANN 检索与全文/标量混合过滤。
- **无需维护“对象存储冷数据 + 专用向量库热副本”两套系统**，通过对象存储（S3/OSS）+ 本地磁盘/内存缓存实现极低持有成本的无服务/嵌入式部署，同时可向上扩展为远程分布式服务（LanceDB Cloud / Enterprise）。

---

## 2. 为什么 Parquet 不适合向量与多模态检索？（Lance 格式的根本突破）

| 维度 | Apache Parquet（+ Iceberg / Delta） | Lance 文件与表格式（LanceDB 底座） |
| --- | --- | --- |
| **物理分组单元** | **Row Group**（通常 128 MB～1 GB）→ Column Chunk → 1 MB 压缩 Data Page | **取消 Row Group**；各列独立按页/结构化编码组织，扫描切分与物理行组解耦 |
| **随机行访问（Take / Point Lookup）** | 读放大严重：取 1 行或稀疏 Top-K 行号时，往往需拉取并解压整块 Data Page 甚至跨多个 Chunk 拼装 | **低放大直接定位**：通过 **Row Address（`fragment_id + row_offset`）** 直接偏移寻址，适合 ANN 筛出 Top-K 后回表取标量/大字段 |
| **大字段与嵌套列** | 复杂嵌套按 Dremel 拆碎，大 Blob/高维向量在 Row Group 内导致极少数行就撑爆行组 | 结构化自适应编码（Protobuf 自描述），天然适配高维 `FixedSizeList<Float32>` 向量与大体积多模态 Blob |
| **版本管理与 Time Travel** | Parquet 本身无表语义，需额外叠加 Iceberg/Delta 元数据树或重放事务日志 | **原生 Manifest 快照**（`_versions/*.manifest`），直接映射全量有效 Fragment，打开任意历史版本为 $O(1)$ |
| **列追加 / Schema 演进** | 新增一列（如新模型 Embedding）通常需要重写整张表的 Parquet 文件 | **零拷贝加列**：同一 Fragment 下新列写成独立 `.lance` 数据文件并在新 Manifest 中对齐行号，无需重写原有图片/文本列 |

---

## 3. 表层存储布局：Fragment、Manifest、Deletion Vector 与 Index

一个 Lance 数据集在磁盘或对象存储上的物理目录高度类似极简版“无后台大集群的 MergeTree / Iceberg”：

```text
dataset.lance/
├── data/               # 不可变列式数据文件 (*.lance)，按 Fragment 逻辑组织
├── _versions/          # 每次提交生成一个不可变 Protobuf Manifest 快照 (*.manifest)
├── _deletions/         # 删除向量文件（Deletion Vectors / Roaring Bitmap 等），逻辑遮蔽已删行
└── _indices/           # 各类独立索引文件（向量 IVF-PQ/RQ/HNSW、标量 BTree/Bitmap、FTS 倒排）
```

1. **Fragment（逻辑水平分片）**：类似 MergeTree 的 DataPart 或 Milvus 的 Segment，是一组按行偏移对齐的不可变列文件。
2. **Manifest（原子版本提交）**：每次追加、删除、建索引或加列都会原子写入一个新版本 Manifest，记录当前 Schema、有效 Fragment 列表、关联的 Deletion 文件和已构建的索引覆盖范围。
3. **写放大与 Compaction**：实时小批写入会产生小 Fragment，删除会累积 `_deletions/`；后台 `compact_files` 合并小 Fragment、物理剔除已删行，并触发增量或全量索引刷新（未建索引的新 Fragment 在查询时走扁平精确扫描，再与已建索引的旧 Fragment 合并 Top-K）。

---

## 4. 向量索引体系与混合过滤执行

LanceDB 将向量索引抽象为**可组合的阶段流水线（Partitioning/Graph Stage + Quantization Stage）**，按官方架构文档支持四类主力组合：

| 索引类型 | 结构组成 | 压缩率 | 核心适用场景与取舍 |
| --- | --- | --- | --- |
| **`IVF_PQ`** | IVF 倒排分区 + Product Quantization（乘积量化） | 约 1/16 ～ 1/64 | 高维大规模数据、内存受限、**高过滤负载首选**；需配合 `refine_factor` 回读原始向量重排挽回召回 |
| **`IVF_RQ`** | IVF 倒排分区 + **RaBitQ**（随机旋转低比特量化） | 1-bit 下约 1/32 | 面向十亿级与极限压缩场景，相比传统 PQ 具备理论误差上界保障 |
| **`IVF_HNSW_SQ`** | IVF 分区 + 分区内 HNSW 图 + 标量量化（SQ） | 略高于 1/4 | **无过滤/弱过滤场景综合召回与延迟最佳**；但官方明确指出强过滤下 HNSW 跨分区图遍历尾延迟抖动更大 |
| **`IVF_HNSW_FLAT`** | IVF 分区 + 分区内无压缩 HNSW | 原始体积 + 图边表 | 内存充裕、追求极致召回的嵌入式场景 |

### 过滤执行路径（Prefilter vs Postfilter）

- **Prefiltering（默认，推荐保准）**：先利用标量索引（BTree/Bitmap）或扫描求出满足 `WHERE` 条件的有效 Row Address 集合，再将其传入向量索引仅在该子集内检索，**保证召回的 Top-K 全部满足过滤条件且不会因过滤导致凑不齐 K 条**。
- **Postfiltering（可选，复杂谓词保低延迟）**：先走 ANN 取候选，再应用 `WHERE` 过滤；在低选择率过滤下极易返回不足 K 条，需拉大 `refine_factor` 或候选倍率缓解。
- **重排机制（`refine_factor`）**：对于 `IVF_PQ` 等量化索引，先用压缩码选出 `limit * refine_factor` 个候选，再利用 Lance 格式的**低放大随机读**直接按 Row Address 取回原始 Float32 向量精确重算距离并重排。

---

## 5. 与 ClickHouse MergeTree 的架构对照

| 对比维度 | LanceDB（Lance Format） | ClickHouse（MergeTree 系列） |
| --- | --- | --- |
| **物理存储单元** | 不可变列式 **Fragment**（无 Row Group，按 Row Address `fragment_id + offset` 低放大随机定位） | 不可变 **DataPart**（按主键排序、按 Granule/Mark 切分压缩块，面向大范围顺序扫描与聚合） |
| **版本与元信息** | 每次提交原子写入 `_versions/*.manifest`，原生支持 $O(1)$ Time Travel 与零拷贝加列 | Part 目录名版本号 + ZooKeeper/Keeper 复制日志（ReplicatedMergeTree），无原生跨列零拷贝增量文件演进 |
| **删除与更新语义** | Fragment 级 `_deletions/` 删除向量 + Manifest 快照；`merge_insert` 支持按匹配键更新/插入 | 异步 Mutation 重写、Lightweight Delete（`_row_exists` 标记列）或 `ReplacingMergeTree` 后台合并去重 |
| **向量与混合检索** | 原生磁盘 `IVF_PQ` / `IVF_RQ` / `IVF_HNSW_SQ` + Prefilter + 低放大随机读 `refine_factor` 重排 | 依赖 Part 级 Skip Index / 向量索引扩展（如 USearch HNSW / QBit 等演进），核心强项仍在高吞吐 OLAP 聚合与过滤 |
| **存算分离与成本** | 直接把对象存储作为一等存储介质，配本地缓存实现低成本多模态湖仓一体 | 传统依赖本地高速盘，云原生版（ClickHouse Cloud）通过 SharedMergeTree 演进至对象存储存算分离 |

> **一句话总结**：如果把 **Milvus** 看作“**云原生分布式向量数据库教科书**”，把 **Qdrant** 看作“**单机 Filtered-HNSW 工程典范**”，那么 **LanceDB / Lance** 就是“**用新一代列式文件格式把 OLAP 湖仓、多模态存储和磁盘向量索引打通的代表**”。
