# 02 写入链路、WAL 与 Segment 生命周期

> [返回向量专题总览](../README.md) · [上一章：Milvus系统架构与存算分离](./01-Milvus系统架构与存算分离.md) · [下一章：Knowhere引擎、索引构建与过滤检索](./03-Knowhere引擎、索引构建与过滤检索.md)

向量索引（如 HNSW 图或 IVF 倒排表）通常对随机原地修改极不友好：在稠密高维空间中，原地删除一个图节点会破坏近邻连通性，原地更新一条向量则可能引发聚类中心偏移。因此，现代分布式向量数据库普遍借鉴了 LSM-Tree 与云原生 OLAP（如 MergeTree、Apache Iceberg）的工程思想——**将随机写转化为顺序追加（Append-Only），以不可变段（Immutable Segment）作为存储、索引与查询的基本单元，再通过后台 Compaction 异步完成物理合并与空间回收**。

本章完整追踪 Milvus 中 `Insert`、`Upsert` 与 `Delete` 的端到端写路径，深入解析全局时间戳（TSO）与 `TimeTick` 水位机制如何协调分布式多流有序性，拆解 Segment 从内存态 `Growing` 到持久化 `Sealed`（含 `Binlog`、`Deltalog`、`Statslog` 与 `L0 Segment`）的完整生命周期，并剖析三类后台 Compaction 在写放大、空间放大与读性能之间的核心权衡。

---

## 1. 端到端写入路径：Insert、Upsert 与 Delete

在 Milvus 中，一个 Collection 会被逻辑划分为若干个分片（Shard），每个分片对应一条逻辑写入流 **`vChannel`（Virtual Channel）**，多条 `vChannel` 复用映射到底层存储或日志系统的物理流 **`pChannel`（Physical Channel）** 上。所有写请求都必须沿着“Proxy 路由 -> TSO 定序 -> WAL 持久化 -> 内存增量可见 -> 异步落盘”的主干流转。

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Proxy
    participant TSO as MixCoord (TSO)
    participant SN as StreamingNode (Shard Owner)
    participant WAL as Woodpecker WAL (或 MQ)
    participant OBJ as Object Storage (S3/MinIO)

    C->>P: Insert / Upsert / Delete 批量请求
    P->>P: Schema 校验、AutoID 分配、按 PK 哈希分片 (vChannel)
    P->>TSO: 批量申请全局单调递增时间戳 (Hybrid TS)
    TSO-->>P: 返回 Timestamp 区间
    P->>SN: 按 vChannel 并行发送带时间戳的写请求
    SN->>WAL: 顺序追加写前日志 (Append Log Batch)
    WAL-->>SN: 持久化确认 (ACK)
    SN->>SN: 写入内存 Growing Segment / Delete Buffer\n推进本地 TimeTick 水位
    SN-->>P: 返回写入成功
    P-->>C: 返回写入结果 (附带 Mutation Timestamp)
    Note over SN,OBJ: 达到大小或时间阈值时触发 Seal & Flush
    SN->>OBJ: 异步刷盘为不可变 Sealed Segment\n(Binlog/Parquet + Deltalog + Statslog)
```

*(注：在 Milvus 2.0–2.5 传统 MQ 架构下，Proxy 直接向 Pulsar/Kafka 写入消息，再由 DataNode 异步消费落盘、QueryNode 异步消费构建内存 Growing Segment；在 Milvus 2.6 流式架构下，上述分片写入、WAL 追加与内存 Growing 维护统一收归 `StreamingNode`，大幅缩短了端到端同步链路。)*

### 1.1 Insert（追加写入）

1. **校验与主键生成**：Proxy 校验字段维度、数据类型及动态字段（Dynamic Field）格式；若启用 `auto_id=True`，Proxy 从本地预分配的 ID 池（向 RootCoord/MixCoord 批量申领的全局唯一 64 位整数段）为每条记录赋予主键。
2. **哈希路由**：对每条记录的主键执行一致性哈希（若启用了 Partition Key，则同时计算目标 Partition 路由），将批量数据拆分为对应各个 `vChannel` 的子批次。
3. **日志持久化（WAL）**：写入消息携带唯一时间戳追加至 WAL。一旦 WAL 返回确认，数据即具备持久性（Durability），即便计算节点随后宕机，也可从 WAL Checkpoint 精确回放恢复。
4. **内存增量立即可见**：写入同步进入对应分片的内存 `Growing Segment`，在 `TimeTick` 推进后即可被符合一致性条件的读请求检索到。

### 1.2 Delete（逻辑软删除与 L0 Segment）

为了避免同步修改海量不可变历史段及其向量索引，Milvus 采用**逻辑删除（Logical Delete / Tombstone）**策略：

- **表达式删除转主键删除**：若用户传入 `delete(expr="age < 18")`，Proxy 会先执行一次轻量级内部查询获取匹配的主键列表（PKs），再将主键删除指令路由至对应的 `vChannel`。
- **L0 Segment（Level-Zero Delete-Only Segment）机制**：在早期架构中，DataNode 收到删除消息后必须立刻用布隆过滤器比对当前所有已封存段，将删除日志精准路由并追加到对应段的 `Deltalog` 中。这种设计使流式写路径与后台 Compaction 高度耦合。自 Milvus 2.4 起，系统引入了 **L0 Segment**——一种仅存储删除记录（PK + Delete Timestamp）的专用缓冲段。流式删除直接追加并刷盘为 L0 Segment，查询执行时将 L0 删除集动态叠加为内存 Bitset 掩码过滤历史段，而将“把 L0 删除精确下推到各 L1 历史段”的重计算推迟到后台 **L0 Compaction** 异步完成。

### 1.3 Upsert（删除 + 插入的组合语义）

Milvus 中的 `Upsert` 并非原地覆写（In-place Update），而是底层组合为**“先逻辑 Delete 旧主键，再 Insert 新记录”**的两步原语：

- Proxy 在同一批次中为该主键生成先行的 Delete 消息（时间戳 $ts_d$）与紧随的 Insert 消息（时间戳 $ts_i$，满足 $ts_d < ts_i$ 或在同批次定序中删除先于插入生效）。
- 查询阶段通过 MVCC 时间戳规则过滤：凡是历史段中存在相同主键且写入时间 $\le ts_d$ 的旧版本均被 Tombstone 屏蔽，仅保留最新插入的版本。
- **工程注意**：因为 `Upsert` 本质产生“1 条 Tombstone + 1 条新行”，高频 `Upsert` 会带来两倍于纯 `Insert` 的日志写入与更快的 Deltalog 膨胀，需要依赖后台 Compaction 及时物理清理旧版本。

---

## 2. TSO 与 TimeTick：分布式多流的时间水位机制

在分布式存算分离数据库中，不同 Proxy 并发向多个分片写入，网络传输存在天然乱序。如果没有统一的全局时钟与进度水位，查询节点将无法回答一个最根本的问题：**“截至时间点 $T$，这个分片上是否还有在途（In-flight）的写入尚未到达？”**

Milvus 参考 TiDB/Percolator 与流计算 Watermark 思想，构建了 **TSO + TimeTick** 双重机制。

### 2.1 TSO（Timestamp Oracle）混合时间戳结构

`MixCoord`（原 `RootCoord`）内置全局单调递增的 TSO 服务，生成 64 位无符号整数时间戳，采用**物理时钟 + 逻辑计数器**的混合编码：

```text
+--------------------------------------------------+----------------------+
|        Physical Timestamp (46 bits, ms)          | Logical Counter (18) |
+--------------------------------------------------+----------------------+
  高位 46 bit：毫秒级物理时间（可覆盖约 2200 年）        低位 18 bit：单毫秒内最多 262,144 个逻辑序
```

- **批量预分配与高性能**：TSO 通过租约在 `etcd` 持久化一个安全推进窗口（如提前 3 秒持久化最大物理时间上限），窗口内的分配完全在内存中通过原子递增完成，无需每次写请求都访问 `etcd`。
- **单调递增与宕机安全**：即便 `MixCoord` 发生主备切换，新主节点读取 `etcd` 中保存的时间窗口上限并向前跳跃，确保任何新生成的 Timestamp 严格大于宕机前已分配的所有值，杜绝时钟回拨。

### 2.2 TimeTick 全局水位线

仅仅给每条数据打上 Timestamp 还不够，因为 Proxy-A 拿到 $ts=100$ 的包可能因网络拥塞晚于 Proxy-B 拿到 $ts=105$ 的包到达分片。如果查询节点看到 $ts=105$ 就以为 105 之前的数据都齐了，就会漏掉仍在途的 $ts=100$。

为此，Milvus 引入了 **TimeTick（时间滴答）**机制：

1. **周期性水位广播**：系统以固定周期（默认约 200ms）向每个 `pChannel` / `vChannel` 注入一条特殊的 `TimeTickMsg`，其携带的时间戳记为 $T_{\text{tick}}$。
2. **水位承诺语义**：当分片流中出现一条时间戳为 $T_{\text{tick}}$ 的 `TimeTickMsg` 时，它向所有下游消费者做出严格保证——**所有时间戳 $< T_{\text{tick}}$ 的写请求均已经完整写入该日志流，后续绝不会再出现早于 $T_{\text{tick}}$ 的消息**。
3. **聚合与推进（`ServiceTime`）**：每个 Proxy 周期性向聚合器汇报自己当前已发完的最大时间戳，系统取所有活跃写入方的最小值作为安全水位插入流中（在 2.6 `StreamingNode` 架构中，由分片 Owner 统一分配与定序，水位推进路径更短、延迟更稳定）。查询节点消费到该 `TimeTickMsg` 后，将本地该分片的 **`ServiceTime`** 更新为 $T_{\text{tick}}$。

这一机制直接奠定了 Milvus **MVCC 快照读**与**四级可调一致性（`GuaranteeTs`）**的理论基础（详见第四章）。

---

## 3. Segment 生命周期：从内存增量到不可变对象

**Segment（段）**是 Milvus 中数据组织、持久化、索引构建、负载均衡与查询执行的最小自包含物理单元。一个典型的 Segment 默认目标容量约为 512MB 至 1024MB（可按业务与索引类型配置）。

```mermaid
flowchart LR
    G["Growing Segment\n(内存中可变增量段)\n暴力扫描或临时增量索引"] -->|"达到大小/行数阈值\n或 Flush / 超时封段"| F["Flushing\n(刷盘中不可写)"]
    F -->|"写入对象存储成功\n更新 etcd 元数据"| S["Sealed / Flushed Segment\n(不可变历史段)\nBinlog/Parquet + Statslog"]
    S -->|"DataNode 异步建索引"| I["Indexed Sealed Segment\n(带向量与标量索引)\nQueryNode 加载并服务"]
    I -->|"触发 Merge / Mix /\nClustering Compaction"| C["Compacted New Segment\n(合并小段、物理清理 Tombstone)"]
    I -.->|"旧段标记 Dropped\n等待 GC 回收对象"| GC["Garbage Collection\n(异步删除过期对象文件)"]
```

### 3.1 Growing Segment（内存增量段）

新写入的记录首先落入对应分片的 `Growing Segment` 中：

- **列式分块内存布局（Chunked Columnar）**：为避免动态数组扩容引发的大块内存拷贝与抖动，Growing Segment 按固定行数（Chunk）切分，每个字段独立以连续列块追加存储。
- **增量检索策略**：由于数据仍在持续追加，无法实时维护昂贵的 HNSW 或 DiskANN 完整图索引。Milvus 对 Growing Segment 默认采取两种策略：
  - 数据量较小时直接执行 **SIMD 加速的精确暴力扫描（Brute-Force）**；
  - 当 Growing 数据累积超过一定阈值时，可自动启用轻量级的**临时增量索引（Interim Growing Index，如基于小型 IVF 的内存结构）**，避免高吞吐写入期间尚未 Flush 的热数据拖垮查询 P99 延迟。

### 3.2 Seal 与 Flush：转化为 Sealed Segment

当满足以下任一条件时，Growing Segment 会被封存（Seal），停止接收新写入，并异步刷盘（Flush）至对象存储成为只读不可变的 **Sealed Segment**：

1. **容量/行数阈值**：段内存大小达到 `segment.maxSize`（默认通常为 512MB 或 1024MB，DiskANN 场景可调大至 1GB–2GB）或封段比例阈值（`sealProportion`）。
2. **时间与空闲超时**：某个分片长时间无新写入但内存仍滞留未刷盘数据时，达到最大空闲时长（`maxIdleTime`）或最大生命周期（`maxLife`）后自动封段，防止 WAL 无限拉长导致故障恢复耗时过久。
3. **显式触发或内存水位压力**：用户手动调用 `flush()`（生产环境通常不建议高频手动调用，以免制造大量碎片小段），或节点内存触及高水位保护线时强制触发落盘。

### 3.3 持久化存储文件结构：Binlog、Deltalog 与 Statslog

一个 Sealed Segment 持久化到对象存储（S3/MinIO）后，逻辑上由三类核心文件组成：

| 文件类型 | 存储内容 | 核心作用 | Storage V1 vs Storage V2 演进 |
| --- | --- | --- | --- |
| **Binlog（插入数据日志）** | 原始行数据：主键（RowID / PK）、系统时间戳（Timestamp）、各标量列与向量列 | 段数据的完整持久化真相源；用于建索引、Compaction 重写与回表取数 | V1 为按字段拆分的自定义列式小文件；V2 整合为标准 **Apache Parquet** 文件组，大幅削减对象数量并支持列裁剪 |
| **Deltalog（删除日志）** | 被逻辑删除记录的主键（PK）与删除时间戳（Delete Timestamp） | 记录针对该不可变段的软删除 Tombstone；查询加载时转换为内存 Bitset 掩码屏蔽已删行 | 配合 L0 Segment 机制，避免流式写路径高频产生海量极小 Deltalog |
| **Statslog（统计与过滤元数据）** | 主键 **Bloom Filter（布隆过滤器）**、标量列的 Min/Max 统计信息、BM25 词频统计等 | **高效裁剪**：删除与点查先过 Bloom Filter 跳过不含目标 PK 的段；范围过滤先查 Min/Max 跳过不重叠段 | 随 Segment 一起持久化并被 QueryNode/DataNode 轻量加载，极大降低无效 IO |

在对象存储（S3 / MinIO）中，一个已封存 Segment 的文件目录与 `etcd` 中的元数据指针清晰分离。对象存储侧按集合、分区与段 ID 层次化组织：

```text
s3://milvus-bucket/files/
├── insert_log/{collection_id}/{partition_id}/{segment_id}/
│   ├── {field_group_or_field_id}/{log_id}   # Storage V1 按列 Binlog / V2 合并 Parquet 文件组
├── delta_log/{collection_id}/{partition_id}/{segment_id}/
│   └── {log_id}                             # 逻辑删除 Tombstone (PK + DeleteTs)
├── stats_log/{collection_id}/{partition_id}/{segment_id}/
│   └── {field_id}/{log_id}                  # PK Bloom Filter、标量 Min/Max、BM25 统计
└── index_files/{build_id}/{index_version}/{partition_id}/{segment_id}/
    └── {index_slice_file}                   # Knowhere 序列化后的 HNSW / IVF / DiskANN 索引切片
```

而在 `etcd` 中，每个 Segment 仅保存一条轻量级 Protobuf 元数据记录（`SegmentInfo`），核心包含：`ID`、`CollectionID`、`PartitionID`、`InsertChannel`（所属 `vChannel`）、`NumOfRows`、`State`（Growing / Flushing / Flushed / Dropped）、`Level`（L0 / L1 / L2）、`StartPosition` / `DmlPosition`（WAL 偏移位点）以及上述三类日志文件的路径索引。

### 3.4 Channel Checkpoint 推进与故障恢复

对象存储只保存已经 Flush 的 Sealed Segment，尚未 Flush 的热数据仍驻留在内存 Growing Segment 与 WAL 中。为了防止 WAL 无限增长并保证宕机恢复时间有界，系统为每条 `vChannel` 持续维护一条关键水位指针——**`Channel Checkpoint`**：

- **计算公式**：一条 `vChannel` 当前的 `Checkpoint` 等于该通道下**所有尚未 Flush 完成的活跃 Growing Segment 的最小 `StartPosition`**（若无活跃 Growing Segment，则直接推进至最新已处理位点）。
- **WAL 截断与垃圾回收**：凡是早于 `Checkpoint` 的 WAL 日志条目，其对应数据均已安全持久化为对象存储中的 Sealed Segment，因此 Woodpecker WAL 或外部 MQ 可以安全回收该位点之前的历史日志段。
- **宕机回放边界**：当 `StreamingNode`（或传统架构下的 `DataNode`/`QueryNode`）异常重启并重新接管某 `vChannel` 时，只需从 `etcd` 读取该通道最新的 `Checkpoint`，从该位点开始顺序回放未 Flush 的 WAL 增量日志即可无损重建内存 Growing Segment，无需扫描整条历史日志流。

### 3.5 流式写入 vs. BulkInsert 离线批量导入

针对亿级以上存量数据的初始化灌库或离线定期全量回灌，如果全部经由 Proxy 拆包、逐批写入 WAL 再落盘，极易把 WAL 带宽与 `StreamingNode` 内存打满，并引发剧烈的 Flush 与小段 Compaction 风暴。

为此，Milvus 提供了绕过流式 WAL 链路的 **`BulkInsert`（批量导入）**通道：

| 对比维度 | 流式 `Insert` / `Upsert` | 离线 `BulkInsert` |
| --- | --- | --- |
| **数据入口** | 客户端 gRPC 实时发送小批次数据 | 客户端先将大批量数据写为 Parquet / JSON / NumPy 文件上传至对象存储，再提交导入任务 |
| **是否经过 WAL** | 是，严格经由 TSO + WAL + Growing Segment | **否，完全绕过 WAL 与流式内存缓冲** |
| **执行主体** | `Proxy` + `StreamingNode` | `DataNode` 后台并行读取对象存储源文件，直接切分并生成标准 Sealed Segment 与 Statslog |
| **立即可见性** | 毫秒至秒级可见 | 整个导入批次构建完成并由 `QueryNode` 加载后原子可见 |
| **典型场景** | 在线实时写入、RAG 增量文档更新 | 亿级存量数据冷启动灌库、离线 Embedding 流水线批处理 |

---

## 4. 后台 Compaction：物理清理与数据布局优化

随着持续写入、自动超时刷盘和频繁 `Delete`/`Upsert`，系统不可避免地出现三类退化现象：
1. **小段碎片化**：大量几 MB 到几十 MB 的小 Sealed Segment 并存，导致每个查询需同时调度数十上百个小段，且过小的段往往不满足建索引最小行数阈值（如 `minSegmentSizeToEnableIndex`），被迫退化为全量暴力扫描。
2. **墓碑膨胀（Tombstone Bloat）**：已删除数据依然占据对象存储与 QueryNode 内存，甚至残留于 HNSW 图中成为“死节点”，拉低图遍历效率与召回率。
3. **标量分布散乱**：同一租户或同一时间范围的数据分散在所有段中，带过滤条件的检索无法做段级跳过（Segment Pruning）。

Milvus 由 `MixCoord`（原 `DataCoord`）定期扫描段元数据并生成压缩计划，交由 `DataNode` 异步执行三类核心 Compaction：

### 4.1 L0 Compaction（删除下推压缩）

- **触发时机**：当分片下累积的 L0 Delete-Only Segment 数量或体积达到阈值时触发。
- **执行过程**：`DataNode` 读取 L0 Segment 中的删除记录，利用各目标 L1 Sealed Segment 的 **PK Bloom Filter（Statslog）** 快速过滤出可能包含该主键的目标段，并将命中的删除记录批量归档写入对应目标段的 `Deltalog` 中，完成后回收旧的 L0 Segment。
- **核心价值**：控制查询节点需要实时叠加的 L0 删除集规模，防止删除缓冲区无限增长。

### 4.2 Merge / Mix Compaction（单段清理与多段合并）

在 Milvus 中，**Mix Compaction** 统一承担了传统的单段清理（Purge Delete）与多小段合并（Merge Small Segments）两项职责：

- **输入**：若干体积偏小的 Sealed Segment，或者删除比例超过阈值（例如删除行数占比 $> 20\%$）的膨胀段。
- **执行过程**：
  1. `DataNode` 从对象存储拉取待合并段的 Binlog/Parquet 与全部对应的 Deltalog；
  2. 在流式归并过程中，依据时间戳比对剔除所有已标记删除的行（实现**真正的物理删除与空间回收**）；
  3. 重新写出一个或少数几个接近目标理想大小（如 512MB/1024MB）的紧凑新段，并重新生成精确的 `Statslog`（新的 Bloom Filter 与 Min/Max 统计）；
  4. 为新段异步构建向量与标量索引；
  5. 新段索引就绪后，`MixCoord` 通知 `QueryNode` 执行原子加载切换（加载新段、卸载旧段），旧段进入 GC 延迟回收队列。

### 4.3 Clustering Compaction（聚簇重排压缩）

当业务为 Collection 指定了 **Clustering Key**（例如多租户场景的 `tenant_id`、日志检索的 `timestamp` 或电商类目 `category_id`）时，Milvus 会后台周期性调度 **Clustering Compaction**：

- **执行过程**：跨多个已封存段读取数据，按 Clustering Key 的值域或分布进行全局采样、区间划分与重排，将相同或相近 Clustering Key 的记录物理聚集到相同的目标 Segment 中，并记录每个段的键值分布区间。
- **查询收益**：类似于 ClickHouse 的 `ORDER BY` 主键排序与 Iceberg/Delta Lake 的 Z-Order/Clustering。当带有针对 Clustering Key 的等值或范围过滤查询到来时，查询引擎直接依据段级统计信息跳过 90% 以上的无关 Segment，大幅削减计算与内存带宽开销。

---

## 5. 写放大、空间放大与读性能的三角权衡

与所有基于追加写与后台合并的存储引擎（如 RocksDB、MergeTree）一样，Milvus 的 Segment 与 Compaction 参数本质上是在 **RUM 猜想**（Read Overhead、Update/Write Overhead、Memory/Space Overhead）之间寻找动态平衡点：

| 放大维度 | 产生根源 | 工程表现与风险 | 调优与治理杠杆 |
| --- | --- | --- | --- |
| **写放大（Write Amplification）** | 同一条数据经历：WAL 写入 -> Flush 写小段 -> Mix Compaction 合并重写 -> Clustering Compaction 重排 -> 重建向量索引 | `DataNode` CPU（尤其 HNSW/DiskANN 重建索引）与对象存储读写带宽飙升，可能挤占在线集群资源 | 1. 避免频繁手动 `flush()`，让 Growing Segment 尽量攒满自然封段；\n2. 合理设置 `maxSegmentSize` 与 Compaction 触发阈值；\n3. 将 `DataNode` 与 `QueryNode` 物理隔离部署 |
| **空间放大（Space Amplification）** | 逻辑删除未及时物理回收（Tombstone 滞留）；Compaction 切换窗口内新旧两代段并存；WAL 保留窗口与 GC 延迟清理周期 | 对象存储账单膨胀；更严重的是 `QueryNode` 内存被大量“死向量”占用，引发 OOM 风险 | 1. 针对高频 Delete/Upsert 业务调低删除比例触发阈值（如 `deleteRatioThreshold`）；\n2. 缩短旧段 GC 宽限期（需兼顾长查询与快照备份需求） |
| **读放大（Read Amplification）** | 大量未合并小段导致单次搜索扇出段数过多；未建索引小段退化为暴力扫描；过多 L0 删除集需要实时 Bitset 合并 | 查询 P99 延迟抖动，CPU 消耗随碎片段数线性增长 | 1. 保持自动 Compaction 开启；\n2. 对有明显热点过滤字段的大表启用 Partition Key 或 Clustering Compaction，用可控的后台写放大换取数量级的读裁剪收益 |

---

## 6. 小结

Milvus 的写入与存储引擎将分布式日志、逻辑版本与不可变列式段有机结合：
- **TSO 与 TimeTick** 解决了分布式多路并发写入的全局定序与进度可见性问题；
- **Growing -> Sealed -> Indexed** 的状态机把高吞吐追加写与耗时的向量索引构建彻底解耦；
- **L0 Segment + Mix Compaction + Clustering Compaction** 形成了从“快速记账式删除”到“物理回收与聚簇加速”的完整闭环。

当数据安全沉淀为对象存储中的 Sealed Segment 后，真正决定向量数据库核心竞争力的便是**单段内的索引构建效率与检索执行性能**。下一章将深入 Milvus 的 C++ 内核——`SegCore` 与 `Knowhere`，剖析 SIMD 硬件加速、主流 ANN 索引家族与量化算法，以及 Bitset 预过滤、Iterative Filtering 与多路混合检索的底层实现。

---

## 参考资料

1. Jianguo Wang et al., *"Milvus: A Purpose-Built Vector Data Management System"*, ACM SIGMOD 2021. https://dl.acm.org/doi/10.1145/3448016.3457550
2. Milvus Official Documentation — *Data Processing & Segment Lifecycle*. https://milvus.io/docs/data_processing.md
3. Milvus Official Documentation — *Clustering Compaction*. https://milvus.io/docs/clustering_compaction.md
4. Milvus GitHub Issue #27349 — *Feature: LevelZero Segment*. https://github.com/milvus-io/milvus/issues/27349
5. Milvus GitHub Issue #27606 — *L0 Compaction Implementation*. https://github.com/milvus-io/milvus/issues/27606
