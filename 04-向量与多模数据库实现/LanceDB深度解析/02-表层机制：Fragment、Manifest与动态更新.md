# 02 表层机制：Fragment、Manifest 与动态更新

> [返回向量专题总览](../README.md) · [上一章：Lance文件格式与无RowGroup物理布局](./01-Lance文件格式与无RowGroup物理布局.md) · [下一章：磁盘向量索引流水线：IVF-PQ、IVF-RQ与HNSW](./03-磁盘向量索引流水线：IVF-PQ、IVF-RQ与HNSW.md)

---

## 1. 从文件格式到湖仓表格式：Lance Table Format 定位

仅有高效的单文件格式（`.lance`）不足以构成数据库。在多模态数据管理与在线向量检索中，数据集需要持续经历**流式追加（Append）、局部更新与 Upsert、行级删除、零拷贝加列、异步构建索引，以及多读写者并发访问**。

在传统数据湖栈中，文件格式（Parquet）与表格式（Apache Iceberg / Delta Lake）是分离的两层；而在 Lance 生态中，**Lance Table Format** 直接构建在 Lance File Format 之上，将**不可变数据分片、ACID 快照版本、删除向量以及一级/二级索引生命周期**统一纳入同一套开放目录与元数据协议中。这种“文件 + 表 + 索引”三位一体的紧凑设计，使 LanceDB 无需依赖独立的元数据库（如 Hive Metastore）即可直接在本地磁盘或 Amazon S3 / GCS / OSS 对象存储上提供完整的 MVCC 事务隔离与 Time Travel 能力。

---

## 2. 数据集物理目录结构

一个标准的 Lance 数据集（对应 LanceDB 中的一张表）在文件系统或对象存储上呈现如下自包含目录布局：

```text
my_dataset.lance/
├── data/
│   ├── 0a3f9c...e1.lance             # 不可变列式数据文件（按 Fragment 与 field_id 组织）
│   └── 7b82d1...94.lance
├── _versions/
│   ├── 18446744073709551614.manifest # V2 命名方案的不可变 Protobuf Manifest（Version 1）
│   └── 18446744073709551613.manifest # Version 2（字典序排在更前，支持 O(1) 定位最新）
├── _deletions/
│   ├── 0-1-928374.arrow              # 稀疏删除场景：Arrow UInt32 数组格式删除向量
│   └── 3-5-110293.bin                # 稠密删除场景：Roaring Bitmap 压缩格式删除向量
├── _indices/
│   └── 550e8400-e29b-41d4.../        # 按索引 UUID 隔离的独立目录
│       ├── index.idx                 # 向量索引（IVF-PQ/RQ/HNSW）、标量 BTree/Bitmap 或 FTS 倒排
│       └── auxiliary.idx             # 量化码本或辅助分区元数据
└── _transactions/
    └── 1-8f2a...txn                  # 事务描述文件（记录操作意图，用于并发冲突检测与重试）
```

四个核心子目录的分工清晰且全部遵循**写时不可变（Immutable Write-Once）**原则：

1. **`data/`（数据层）**：存放真实的 `.lance` 列式数据文件。逻辑上由多个水平切分的 **Fragment** 组成（类似于 ClickHouse MergeTree 的 DataPart 或 Milvus 的 Segment）。同一 Fragment 内部可以包含多个 `.lance` 文件，分别承载不同的 `field_id` 列集合，从而支持零拷贝加列。
2. **`_versions/`（快照元数据层）**：每次事务提交都会原子生成一个全新的、不可变的 Protobuf `.manifest` 文件，完整描述该版本下表的全部逻辑状态。
3. **`_deletions/`（逻辑删除层）**：记录针对特定 Fragment 的软删除位图或行偏移数组，避免单次删除触发整块数据文件重写。
4. **`_indices/`（一等索引层）**：与传统湖仓把索引放在表外不同，Lance 将向量索引、标量索引和全文倒排索引全部版本化地纳入 Manifest 管理，每个索引条目明确声明其覆盖的 `fragment_bitmap`。

---

## 3. Protobuf Manifest 与对象存储上的 $O(1)$ Time Travel

### 3.1 Manifest 内部结构

每一个 `.manifest` 文件都是一个二进制 Protobuf 消息（外加尾部魔数与长度校验），核心字段涵盖以下五类元数据：

- **`version`（`uint64`）**：全局严格单调递增的版本号，代表一次 ACID 提交。
- **`schema`（`repeated Field`）**：当前版本的完整 Arrow Schema 定义，每个字段携带不可变 `id`（`field_id`）、逻辑类型与编码元数据（如 `lance-encoding:blob`）。
- **`fragments`（`repeated DataFragment`）**：当前版本所有有效 Fragment 的完整清单。每个 `DataFragment` 包含：
  - `id`（`uint64`）：Fragment 唯一标识，对应 `row_address` 高 32 位；
  - `files`（`repeated DataFile`）：该 Fragment 关联的一个或多个 `.lance` 物理文件路径及其涵盖的 `field_id` 集合；
  - `physical_rows`：物理总行数；
  - `deletion_file`（可选 `DeletionFile`）：指向 `_deletions/` 下当前生效的删除向量文件及已删行数统计。
- **`index_section`（`IndexMetadata` 列表偏移）**：记录所有已提交的索引（UUID、索引列 `fields`、索引覆盖的 `fragment_bitmap`、构建时的 `dataset_version`）。
- **`next_row_id` 与版本特征标记**：支持 Stable Row ID 分配与格式读写特性协商（`reader_feature_flags` / `writer_feature_flags`）。

以下精简 Protobuf 契约直观展示了 Manifest 如何用一层扁平元数据串联表结构、物理文件、删除向量与二级索引：

```protobuf
message Manifest {
  repeated Field fields = 1;                  // 带不可变 field_id 的 Schema
  repeated DataFragment fragments = 2;        // 当前版本全部有效 Fragment
  uint64 version = 3;                         // 单调递增版本号
  uint64 index_section = 4;                   // 指向文件内 IndexMetadata 区偏移
  uint64 next_row_id = 12;                    // Stable Row ID 分配水位
  string transaction_file = 13;               // 本次提交对应的 _transactions/*.txn
}

message DataFragment {
  uint64 id = 1;                              // 对应 row_address 高 32 位
  repeated DataFile files = 2;                // 同 Fragment 下按列切分的多个 .lance 文件
  DeletionFile deletion_file = 3;             // 可选：指向 _deletions/ 下的删除向量
  uint64 physical_rows = 4;                   // 物理行数（含已软删行）
}

message DataFile {
  string path = 1;                            // data/*.lance 相对路径
  repeated int32 fields = 2;                  // 该文件涵盖的 field_id 集合
  uint32 file_major_version = 4;              // 文件格式主版本（如 v2）
  uint32 file_minor_version = 5;              // 文件格式次版本（如 v2.1）
}
```

### 3.2 为什么能实现 $O(1)$ 最新版本发现与 Time Travel？

对比常见湖仓表格式的版本打开开销：
- **Delta Lake**：通过逐条重放 `_delta_log/00000...json` 事务日志来拼装当前状态，虽然有定期 Parquet Checkpoint 截断重放长度，但仍需合并 Checkpoint 之后的增量 JSON 日志。
- **Apache Iceberg**：需沿 `metadata.json -> Manifest List -> 多个 Manifest File` 三层元数据树逐层下钻汇总文件列表。

Lance 的每个 `.manifest` 本身即是一份**自包含的全量快照指针表**。打开任意指定历史版本 `V`（Time Travel，例如用于模型训练实验复现或审计回滚）时，客户端无需回溯或重放历史日志，只需直接拼出目标路径发起 **1 次 GET 请求（$O(1)$）**即可拿到完整的 Schema、Fragment 与索引视图。

而在对象存储（如 S3/GCS/OSS）上发现“最新版本”曾面临一个经典难题：对象存储的 `ListObjectsV2` 严格按 Key 字典序升序返回结果。如果文件名采用递增编号 `1.manifest`、`2.manifest`……，当历史版本累积到数万个时，查找最大版本号必须翻页遍历整个 `_versions/` 前缀（$O(N)$）。

为此，Lance 引入了 **Manifest Naming Scheme v2（逆序字典序命名方案）**：

$$\text{manifest\_filename}(v) = \text{format}(\text{"\{:020\}.manifest"},\ \text{u64::MAX} - v)$$

由于 `u64::MAX - v` 随着版本号 $v$ 的增大而**严格递减**，且固定补零至 20 位十进制数，在对象存储的字典序排列中，**最新版本永远稳居 `_versions/` 目录的第一条记录**。客户端只需发起一次 `ListObjectsV2(prefix="_versions/", max_keys=1)`，即可在 **$O(1)$** 时间内精准定位最新版本，彻底消除了历史版本积累对表打开延迟的影响。

---

## 4. 对象存储上的 OCC 乐观并发控制与 S3 提交协议

在无中心常驻协调节点的架构下，多个并发写入端（例如分布式 Ray 任务、多个微服务实例）可能同时向同一张 Lance 表追加数据、执行删除或后台压缩。Lance 采用基于 **MVCC + 乐观并发控制（OCC, Optimistic Concurrency Control）** 的提交协议来保证 ACID 原子性与快照隔离。

### 4.1 两阶段提交流程

1. **准备与写入数据（无锁并发）**：写入者读取当前最新快照 $V_{\text{base}}$，在本地或计算节点生成不可变的新 `.lance` 文件、删除向量文件或索引文件，直接上传至对象存储的唯一 UUID 路径，同时写入一份描述本次变更意图的事务文件（`_transactions/{V_base}-{uuid}.txn`）。此阶段完全不修改任何已有文件，对其他读写者不可见。
2. **原子线性化提交（Commit Handler）**：写入者尝试将新版本 Manifest 原子发布为 $V_{\text{target}} = V_{\text{base}} + 1$。

由于不同存储介质提供的原子原语不同，Lance 将提交动作抽象为可插拔的 **`CommitHandler`**：

| 存储环境 | 线性化原子机制 | 适用特征 |
| --- | --- | --- |
| **本地文件系统 / HDFS / GCS / Azure** | 原生原子 `rename_if_not_exists` 或条件创建原语 | 无需外部协调组件，单次存储调用保证互斥 |
| **Amazon S3（现代条件写）** | S3 原生条件上传 **`PutObject` + `If-None-Match: *`** | 零外部依赖，直接以对象存储强一致条件写拒绝同名覆写 |
| **Amazon S3 + 外部 Commit Store（`s3+ddb://`）** | 借助 **DynamoDB** 维护表当前版本指针，执行 `ConditionalPut`（断言当前版本仍等于 $V_{\text{base}}$） | 兼容不支持条件写的 S3 兼容存储，并在高频多写场景下提供低延迟强一致原子裁决与事务防覆盖保护 |

### 4.2 冲突检测矩阵与自动重试（Rebase）

当两个并发事务同时基于 $V_{\text{base}}$ 尝试提交 $V_{\text{base}} + 1$ 时，只有一个会通过原子条件写胜出；失败方捕获冲突异常后，读取已胜出的最新事务记录（`_transactions/`），依据**操作兼容性矩阵**决定是自动 Rebase 重试还是中止报错：

- **可自动兼容并 Rebase 重试的组合**：
  - `Append` vs `Append`：两者生成了互不重叠的新 Fragment，失败方重新分配不冲突的 `fragment_id` 并基于 $V_{\text{base}} + 1$ 重新生成 Manifest 提交；
  - `Append` vs `CreateIndex` / `Compact`：索引构建或旧 Fragment 压缩不影响新追加的 Fragment，合并元数据后即可安全提交；
  - `Delete / Update`（操作 Fragment A）vs `Delete / Update`（操作 Fragment B）：作用在互不相交的 Fragment 集合上，无行级写写冲突。
- **不可兼容（必须冲突中止或上层重算）的组合**：
  - 两个事务同时对**同一个 Fragment** 执行了重叠的 `Delete`、`Update` 或 `Overwrite`；
  - 正在 `Compact` 或 `Rewrite` 的目标 Fragment 被另一并发事务修改或删除。

下表汇总了 Lance OCC 引擎中典型并发操作的冲突判定矩阵（行代表先胜出的已提交事务，列代表后尝试提交的当前事务）：

| 已提交事务 \ 待提交事务 | `Append` | `Delete` / `Update` | `CreateIndex` | `Compact` | `Overwrite` |
| --- | --- | --- | --- | --- | --- |
| **`Append`** | 可兼容（Rebase） | 可兼容（作用于旧 Fragment） | 可兼容（新 Fragment 留待增量扫描） | 可兼容（仅压缩旧 Fragment） | 冲突 / 覆盖语义决定 |
| **`Delete` / `Update`** | 可兼容（Rebase） | 同 Fragment 冲突；异 Fragment 兼容 | 若删改了目标 Fragment 需校验兼容 | 目标 Fragment 重叠则冲突 | 冲突 |
| **`CreateIndex`** | 可兼容（Rebase） | 可兼容（查询时剔除 Deletion） | 异索引名兼容；同索引名覆写 | 需校验索引覆盖 Fragment 是否被重写 | 冲突 |
| **`Compact`** | 可兼容（Rebase） | 目标 Fragment 已被重写则冲突 | 索引目标 Fragment 已被重写则冲突 | 目标 Fragment 重叠则冲突 | 冲突 |

正是因为每个事务在提交前都会把精简的“操作意图（Operation Enum + 涉及的 Fragment ID 列表）”写入 `_transactions/*.txn`，冲突重试方只需读取极小的 `.txn` 意图文件即可完成上述矩阵判定，无需对两个完整的大 Manifest 做全量 Diff。

> **工程实践要点**：尽管 OCC 支持并发写入，但若上层应用以极高频率执行单行写入（每条记录触发一次 Manifest 提交与条件写），会导致严重的 OCC 冲突重试与小 Fragment 碎片化。工程上应始终通过客户端微批缓冲（Micro-Batching）将小写入聚合后再提交。

---

## 5. Deletion Vector、Upsert（`merge_insert`）与后台维护

### 5.1 自适应 Deletion Vector：Arrow 数组与 Roaring Bitmap

执行 `DELETE FROM table WHERE ...` 时，Lance 绝不直接重写庞大的不可变 `.lance` 文件，而是为每个受影响的 Fragment 在 `_deletions/` 下生成一个轻量的**删除向量文件（Deletion Vector）**，并在新 Manifest 中更新该 Fragment 的 `deletion_file` 引用。

根据该 Fragment 内被删除行的稀疏程度，Lance 自动选择两种物理编码之一：

1. **稀疏删除（`DeletionFileType::ArrowArray`，`.arrow`）**：当被删行占比极低时，直接将已删除的 `row_offset`（`UInt32`）存为紧凑的 Apache Arrow IPC 文件，占用空间与被删行数成正比，解码零开销。
2. **稠密删除（`DeletionFileType::Bitmap`，`.bin`）**：当大批量行被删除时，自动切换为高度压缩的 **Roaring Bitmap**（64-bit / 32-bit 混合压缩位图），兼顾极低存储占用与微秒级位运算成员测试。

读取数据时，Scanner 将各 Fragment 的 Deletion Vector 加载为内存位掩码，在向量索引检索、标量过滤与列扫描的早期阶段直接屏蔽已删行；如果某个 Fragment 的所有行均被标记删除，该 Fragment 会直接从新 Manifest 中摘除。

### 5.2 `merge_insert` 的原子 Upsert 语义

向量知识库与特征平台经常需要根据业务主键（如 `doc_id`）执行增量同步：存在则更新内容与向量，不存在则插入新记录，甚至删除源端已下线的记录。Lance 提供了原子级的 **`merge_insert`** 算子，支持声明式组合三条语义分支：

- `when_matched_update_all()`：按匹配键关联，对已存在行执行更新；
- `when_not_matched_insert_all()`：对源数据中新增的键执行插入；
- `when_not_matched_by_source_delete()`：可选清理目标表中不再存在于源数据集的陈旧行。

在底层物理实现上，`merge_insert` 本质上是一次**原子复合事务（Copy-on-Write Deletion + Append）**：引擎先利用主键标量索引（若有 BTree 索引可避免全表扫描）定位所有命中匹配键的旧行 `row_address`，为对应旧 Fragment 写入/合并新的 Deletion Vector，同时将所有更新后的新行与新增行打包写入全新的 Fragment，最终在**单个 Manifest 版本**中原子生效。并发读者要么看到更新前的完整旧快照，要么看到更新后的完整新快照，绝不会出现“旧行已删但新行未见”的中间状态。

从读写放大权衡来看，这种“逻辑删除旧行 + 顺序追加新行”的设计特别适合对象存储：
- **避免原地修改**：对象存储不支持字节级原地更新，逻辑删除仅追加几 KB 的 `.arrow` 或 `.bin` 删除向量；
- **可延迟合并**：同一 Fragment 的多次小规模删除只会在 `_deletions/` 中生成新的累积删除向量（覆盖旧引用），真正昂贵的列文件重写被延后至低峰期的后台 `compact_files` 统一执行。

### 5.3 后台维护：`compact_files` 与 `cleanup_old_versions`

随着持续增量写入与软删除，数据集会逐渐积累两类性能退化隐患：① 大量小 Fragment 导致查询扇出增大，且新写入尚未建索引的 Fragment 只能走扁平暴力扫描（Flat Scan）；② 逻辑删除比例升高造成空间放大与扫描跳过开销。Lance 提供两个解耦的后台维护原语：

1. **`compact_files`（文件压缩合并）**：
   - 将多个小 Fragment 以及删除比例超过阈值（`materialize_deletions_threshold`）的 Fragment 合并重写为目标行数（默认如 100 万行级）的规整大 Fragment；
   - **物理回收死行（Materialize Deletions）**：重写时彻底丢弃被 Deletion Vector 标记的行；
   - **索引联动与低影响提交**：压缩完成后通过 OCC 原子提交新 Manifest（如开启 Stable Row ID 则同步更新行号映射，否则需配合增量/全量索引优化 `optimize_indices` 将新数据合入向量索引）。
2. **`cleanup_old_versions`（旧版本垃圾回收 / Vacuum）**：
   - 在保留指定时间窗口（如 `older_than = 7 days`）内的历史快照以支持 Time Travel 与正在运行的慢查询后，扫描已过期的旧 Manifest；
   - 通过引用计数比对仍被保留版本引用的活跃文件集合，安全地物理删除彻底孤立的 `.lance` 数据文件、过期 `_deletions/` 文件、废弃 `_indices/` 目录以及旧 `.manifest` 文件，真正释放对象存储容量。

```mermaid
flowchart TD
    Write["批量写入 / merge_insert / delete"] --> Stage["并发写不可变对象\n(data/*.lance + _deletions/ + _transactions/)"]
    Stage --> Commit{"CommitHandler 原子提交\n(S3 If-None-Match 或 DynamoDB ConditionalPut)"}
    Commit -->|"成功"| NewM["发布新 Manifest\n(_versions/u64::MAX - v.manifest)"]
    Commit -->|"OCC 冲突"| Check{"检查冲突矩阵\n(是否同 Fragment 重叠修改)"}
    Check -->|"可兼容 (如并发 Append)"| Rebase["基于最新版本 Rebase 重试"]
    Rebase --> Commit
    Check -->|"不可兼容"| Abort["中止事务并返回冲突错误"]

    NewM --> Compaction["后台 compact_files\n(合并小 Fragment + 物理剔除已删行)"]
    Compaction --> Commit
    NewM --> GC["定期 cleanup_old_versions\n(清理过期 Manifest 与孤立数据/删除/索引文件)"]
```

### 5.4 动态更新、压缩与版本回溯的操作范式

在 LanceDB / Lance Python SDK 中，上述表层事务、维护与 Time Travel 原语以简洁的声明式接口暴露给调用方：

```python
from datetime import timedelta
import lancedb

db = lancedb.connect("s3+ddb://my-bucket/rag_db?ddbTableName=lance_commits")
table = db.open_table("documents")

# 1. 原子 Upsert：按 doc_id 匹配更新已有记录，插入新记录，清理源端已删除记录
(
    table.merge_insert("doc_id")
    .when_matched_update_all()
    .when_not_matched_insert_all()
    .when_not_matched_by_source_delete()
    .execute(new_batch_arrow)
)

# 2. 后台维护：合并小 Fragment、物理回收删除向量并清理 7 天前的历史快照
table.optimize(cleanup_older_than=timedelta(days=7))

# 3. O(1) Time Travel：按版本号或标签切换到历史快照复现实验
table.checkout(version=12)
```

---

## 6. 与主流数据湖表格式的架构对比

| 对比维度 | Lance Table Format | Apache Iceberg | Delta Lake |
| --- | --- | --- | --- |
| **最新版本发现复杂度** | **$O(1)$**（逆序命名 `u64::MAX - v` + 1 次单条列表或指针读） | $O(1)$ 查 Catalog 指针 + 3 层元数据树下钻 | $O(k)$ Checkpoint + 重放增量 JSON 日志 |
| **随机行寻址机制** | 原生 64-bit `row_address` 与可选 Stable `_rowid` | 无原生行级物理偏移索引（面向文件/行组剪枝） | 无原生行级物理偏移索引 |
| **逻辑删除机制** | Fragment 级自适应 Deletion Vector（Arrow / Roaring Bitmap） | Position Delete / Equality Delete 文件或 Deletion Vectors（v3） | Deletion Vectors（Roaring Bitmap） |
| **二级索引治理** | **一等公民**：向量/标量/全文索引版本化纳入 Manifest | 仅文件级 Min/Max 与 Bloom 统计，无内置向量/全文索引 | Data Skipping / Z-Order / Liquid Clustering，无内置向量索引 |
| **新增衍生列（如 Embedding）** | **零拷贝**：同 Fragment 独立新 `.lance` 文件对齐 `row_offset` | 需重写 Parquet 数据文件（除非仅加默认值空列） | 需重写 Parquet 数据文件（除非仅加默认值空列） |

---

## 7. 参考资料

1. [Lance Table Format Specification](https://lance.org/format/table/) — Fragment、Manifest Protobuf 结构、Deletion Vector 与版本命名规范。
2. [Lance Concurrency & Transaction Model](https://lance.org/format/table/transaction/) — OCC 乐观并发控制、事务冲突矩阵与 `CommitHandler` 协议。
3. [LanceDB Storage & Consistency on Object Stores (`s3+ddb`)](https://lancedb.github.io/lancedb/guides/storage/) — S3 条件写、DynamoDB Commit Store 与对象存储一致性配置。
4. [LanceDB Data Management: Merge Insert, Compaction & Versioning](https://lancedb.github.io/lancedb/guides/tables/) — `merge_insert`、Time Travel、`compact_files` 与 `cleanup_old_versions` 官方指南。
