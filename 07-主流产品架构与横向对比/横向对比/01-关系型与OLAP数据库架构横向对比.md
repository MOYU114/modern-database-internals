# 01 关系型与 OLAP 数据库架构横向对比

> 本章从**物理布局、索引体系、写入与更新删除、执行引擎、存算分离与元数据控制面**五个核心维度，横向对比五套主流开源数据库：**MySQL 8.4 LTS**、**PostgreSQL 18**、**ClickHouse 25.8 LTS**、**Apache Doris 3.x** 与 **StarRocks**。
>
> [返回模块总览](../README.md) · [下一篇：主流向量数据库架构横向对比](./02-主流向量数据库架构横向对比.md)

---

## 1. 系统定位与核心存储架构总览

| 维度 | MySQL 8.4（InnoDB） | PostgreSQL 18 | ClickHouse 25.8 | Apache Doris 3.x | StarRocks |
| --- | --- | --- | --- | --- | --- |
| **核心定位** | 高并发 OLTP 事务事实源 | 强语义通用关系库 + 丰富扩展生态 | 极致单表/宽表吞吐的列式 OLAP | 实时数仓、高并发交互分析与湖仓一体 MPP | 高并发低延迟多表 JOIN 与湖仓分析 MPP |
| **物理存储布局** | 行存；16 KB 数据页，**聚簇 B+Tree**（表即主键索引） | 行存；8 KB 堆表（Heap）+ 独立 B+Tree/GIN/GiST 索引 | 列存；**MergeTree 不可变 DataPart**，按排序键分 Granule/Mark | 列存；**Tablet → Rowset → Segment** 不可变文件，支持行存列混用 | 列存；**Tablet → Rowset → Segment**，主键模型配 Delete Vector |
| **主索引形态** | 聚簇主键 B+Tree + 二级索引（叶存主键，需回表） | 非聚簇索引（叶存 Heap CTID 物理地址，支持 HOT） | 稀疏主键索引（`primary.idx` 常驻内存）+ Skip Index（MinMax/Bloom/Set） | 稀疏前缀索引 + ZoneMap + 倒排索引 + Bloom Filter + ANN 索引 | 前缀索引 + ZoneMap + Bitmap/倒排 + 主键索引 + 向量索引 |
| **并发控制与更新** | Undo Log MVCC + 行锁/间隙锁（Next-Key Lock），原地更新页 | 堆内多版本元组（Tuple Visibility）+ VACUUM 回收死元组 | 面向批量追加；更新/删除依赖异步 Mutation、Lightweight Delete 或 `ReplacingMergeTree` 后台合并 | Unique Key 模型支持 **Merge-on-Write（Delete Bitmap）** 与 Merge-on-Read，原生实时 Upsert | Primary Key 表通过内存/持久化主键索引 + **Delete Vector** 实现高效实时更新删除 |
| **查询执行引擎** | 行级火山模型（Volcano Iterator） | 行级火山模型 + 并行查询 + JIT 编译 | 高度工程化的列式向量化执行引擎（Pipeline + SIMD），强于单表扫描与大聚合 | 全链路列式向量化 + **MPP Pipeline 执行引擎**，原生擅长多表 Shuffle/Broadcast JOIN | 全链路 C++ 向量化 + **MPP Pipeline + CBO 优化器**，复杂多表 JOIN 表现突出 |

---

## 2. 现代 OLAP 的核心分水岭：存算分离架构演进

传统 OLAP（Shared-Nothing 架构）把计算和本地盘数据强绑定，导致扩容必须搬迁海量数据、读写流量互相争抢资源。三套主流分析引擎在演进至云原生**存算分离**时，选择了三种极具代表性的控制面与状态管理路径：

| 对比维度 | Apache Doris 3.0（存算分离模式） | StarRocks（Shared-Data 模式） | ClickHouse（SharedMergeTree） |
| --- | --- | --- | --- |
| **控制面与元数据** | **FE**（SQL 解析与权限）+ 独立 **Meta Service（MS）** 管理 Tablet/Rowset 元数据与事务 | **FE** 统一承担元数据管理、集群协调与后台 Compaction 调度 | **ClickHouse Keeper / ZooKeeper** + 集中式 **Shared Catalog** 与内存态 Shared Database Engine |
| **元数据强一致底座** | 独立引入 **FoundationDB（FDB）** 作为分布式事务 KV 事实源 | 沿用 FE 原生 BDB JE 共识日志，**不引入外部 KV 集群依赖** | 依托 ClickHouse Keeper（Raft）维护全局版本化元数据 |
| **计算节点形态** | 无状态 **BE**，按 **Compute Group** 划分隔离读写与多租户算力 | 无状态 **CN（Compute Node）**，秒级弹性扩缩容且无需数据重分布 | 轻量/无状态 ClickHouse Server 节点，动态伸缩 |
| **共享持久化介质** | 对象存储（S3 / OSS / HDFS）作为唯一持久化事实源 | 对象存储（S3 / OSS）或 HDFS | 对象存储（S3 / GCS / Azure / MinIO） |
| **热数据加速机制** | 本地 NVMe/SSD **File Cache** + 新生成 Segment 主动增量预热（Warm-up） | 多级缓存（内存 + 本地磁盘缓存），热数据命中时延迟逼近存算一体 | 引擎原生本地缓存层，按数据块按需拉取缓存 |
| **核心权衡** | 借 FDB 解耦高并发元数据事务，多计算组隔离彻底，但多了一套 FDB 运维面 | 部署架构简洁、零额外外部元数据组件，但单点/FE 元数据吞吐受限于 FE 自身体系 | 与 ClickHouse MergeTree 生态高度一致，适合无主异步合并，但 `SharedMergeTree` 属于其云商业引擎路线 |

---

## 3. 写入、合并与查询语义的深层取舍

### 3.1 为什么 OLTP 用“页式原地更新”，而 OLAP 用“不可变段 + 后台 Compaction”？

- **MySQL / PostgreSQL**：面向每秒数万次单行事务修改，必须保证行级锁、唯一约束与立即可见的 ACID 语义，因此以 8 KB～16 KB 定长页为最小 I/O 单位，靠 WAL（Redo Log）保证崩溃恢复。代价是高维大表全扫描时随机 I/O 重、压缩率低。
- **ClickHouse / Doris / StarRocks**：面向十亿级分析扫描，追求极致顺序吞吐与 5x～10x 列式压缩率，因此写入先落不可变文件（DataPart / Rowset Segment），后台异步 Compaction 合并小文件。
  - **ClickHouse** 最偏向极致批写与单表吞吐，严格限制高频单行 UPDATE/DELETE（易产生大量小 Part 与写放大）；
  - **Doris（MoW Unique Key）与 StarRocks（Primary Key）** 通过引入主键索引 + Delete Bitmap / Delete Vector，在列式引擎上补齐了实时 Upsert/Delete 能力，让“写入即去重、查询免合并”成为可能，但为此付出了写入热路径查主键索引与维护位图的额外 CPU/内存开销。

### 3.2 多表 JOIN、物化视图与高并发点查

- **复杂多表 JOIN**：**Doris 与 StarRocks** 作为完整 MPP 引擎，具备成熟的基于代价优化器（CBO）、Runtime Filter 与多阶段 Shuffle，适合星型/雪花模型直接多表关联；**ClickHouse** 传统上更倾向宽表预打平与字典表加速（尽管新版已持续补强并行 Hash Join 与 Analyzer）。
- **高并发低延迟点查**：MySQL / PostgreSQL 仍是毫无疑问的首选；OLAP 中 Doris（行存列混存 + 短路径点查）与 StarRocks（Primary Key 短路）可在分析库内顺带承接中等并发主键点查，避免为了少量点查再引入一套 KV 库。

---

## 4. 工程选型速查矩阵

| 典型业务负载 | 首选引擎 | 核心原因 | 应避免的误用 |
| --- | --- | --- | --- |
| 订单、账务、强一致核心交易 | **MySQL 8.4** 或 **PostgreSQL 18** | 成熟 ACID 事务、行锁、外键/约束与可预期延迟 | 用 OLAP 引擎承接高并发跨行事务 |
| 复杂关系建模 + 地理/JSON/原生 RLS + 中小规模向量 | **PostgreSQL 18**（+ `pgvector`） | 最强标准 SQL 语义、原生 `USING`/`WITH CHECK` RLS 与统一事务边界 | 在单机 PG 上强撑十亿级日志宽表聚合 |
| 海量日志/监控/追踪明细写入与极速单表大聚合 | **ClickHouse** | 极高单机压缩比、稀疏索引与极致向量化扫描吞吐 | 高频单行实时 UPDATE 或几十张大表复杂多表 JOIN |
| 实时数仓、BI 多表交互分析、实时 Upsert + 湖仓联邦 | **Apache Doris 3.x** 或 **StarRocks** | 成熟 MPP + CBO 多表 JOIN、MoW/PK 实时更新与存算分离弹性 | 把 OLAP 当成高 QPS 微秒级在线事务数据库 |

---

## 5. 架构选型决策树

面对真实业务需求时，可沿着**事务一致性 → 写入与更新形态 → 多表关联复杂度 → 存算分离运维偏好**四级判断快速收敛候选引擎：

```mermaid
flowchart TD
    Start["业务数据负载入口"] --> Q1{"是否以高并发单行或跨行 ACID 事务为主？"}
    Q1 -->|"是 (OLTP 事实源)"| Q2{"是否强依赖复杂 SQL 语义、地理/JSON、原生 RLS 或同库向量？"}
    Q2 -->|"是"| PG["PostgreSQL 18"]
    Q2 -->|"否 (成熟高并发简单交易生态)"| MySQL["MySQL 8.4 (InnoDB)"]

    Q1 -->|"否 (OLAP 分析与查询)"| Q3{"是否以超大单表/宽表日志与指标吞吐为主，且极少单行实时更新？"}
    Q3 -->|"是"| CH["ClickHouse 25.8"]
    Q3 -->|"否 (需实时 Upsert、多表 JOIN 或湖仓直查)"| Q4{"更看重多计算组物理隔离，还是极简无外部 KV 运维？"}
    Q4 -->|"多计算组隔离 + 全文检索/综合实时数仓"| Doris["Apache Doris 3.x"]
    Q4 -->|"极致复杂多表 JOIN 延迟 + 极简存算分离部署"| SR["StarRocks"]
```

---

## 6. 典型业务场景端到端选型走查

单纯看参数对比表容易陷入“纸面对比”，下面以三个典型生产场景走查端到端架构落地、排除项依据及混合衔接方式。

### 场景一：高并发电商与金融核心交易库（订单、账务、库存）

- **业务画像**：峰值数万 TPS 订单创建与余额扣减，要求严格行级锁、唯一约束防重、崩溃零丢数以及稳定个位数毫秒 P99 延迟。
- **推荐方案**：**MySQL 8.4（InnoDB）** 作为高并发核心交易事实源；若业务同时需要复杂约束检查、地理空间计算、原生行级权限（RLS）或中小规模向量同库事务，则优先 **PostgreSQL 18**（深入内核分别参见 [MySQL 架构解析](../产品架构/MySQL/架构解析.md) 与 [PostgreSQL 架构解析](../产品架构/PostgreSQL/架构解析.md)）。
- **为什么不选其他选项**：ClickHouse、Doris 与 StarRocks 底层均为不可变列式段文件与后台 Compaction，不支持高并发跨行事务锁与外键约束；强行承接高频单行扣减会导致严重写放大、版本膨胀与延迟毛刺。
- **混合架构衔接点**：交易库只专注强一致写与核心主键点查；前端挂载 Redis 旁路缓存分担高频热点读；后端通过 Binlog / WAL CDC（Debezium / Flink CDC）将变更流准实时投递至 Kafka 与下游 OLAP，实现事务与分析彻底物理隔离。

### 场景二：企业级实时 BI 看板与多表关联分析（实时数仓 + 湖仓直查）

- **业务画像**：日增数亿条订单、营销与用户行为流，业务方既要求秒级看到实时成交看板（订单状态频繁从待支付更新为已退款），又要对 5～8 张星型/雪花模型表执行 Ad-hoc 多表 JOIN，并关联对象存储上的 Iceberg / Paimon 历史冷表。
- **推荐方案**：**Apache Doris 3.x（存算分离模式）** 或 **StarRocks（Shared-Data 模式）**（详参见 [Apache Doris 架构解析](../产品架构/Apache-Doris/架构解析.md) 与 [StarRocks 架构解析](../产品架构/StarRocks/架构解析.md)）。
  - 两者均通过 MoW Unique Key / Primary Key（Delete Bitmap / Delete Vector）优雅解决实时 Upsert 难题，并凭借成熟 CBO 优化器与 MPP Pipeline 胜任多表关联与湖仓联邦查询；
  - 若企业多部门并发报表与离线 ETL 混跑、强需求通过独立 Compute Group 彻底隔离算力且可接受维护 FoundationDB，选 **Doris 3.x**；若追求极简部署拓扑（零额外元数据 KV 组件）且复杂多表星型 JOIN 占比极高，选 **StarRocks**。
- **为什么不选其他选项**：MySQL/PostgreSQL 行存扫描在十亿级多表聚合下 I/O 与单机 CPU 很快见顶；ClickHouse 虽单表扫描极快，但面对频繁状态更新的明细表及多张大表动态 JOIN，需投入大量开发精力做宽表预打平与去重改造。
- **混合架构衔接点**：实时流经 Kafka Routine Load 或 Flink 直接写入主键模型表，高频看板由异步物化视图（Async Materialized View）透明加速，超过 90 天的历史明细下沉对象存储湖表通过统一 Catalog 直查。

### 场景三：百 TB 级监控日志、链路追踪与指标分析平台

- **业务画像**：每秒写入数百万条微服务日志、OpenTelemetry Span 与容器指标，数据总量达数百 TB；典型特征是“一次追加写入、几乎永不修改、强按时间窗口与服务名筛选聚合”，且对存储压缩比和单机硬件成本高度敏感。
- **推荐方案**：**ClickHouse 25.8**（MergeTree 引擎族 + 复合排序键 + ZSTD/LZ4 列式压缩 + 稀疏主键与跳数索引，详参见 [ClickHouse 架构解析](../产品架构/ClickHouse/架构解析.md)）。
- **为什么不选其他选项**：日志与 Trace 是标准的单表超大宽表追加扫描模型，不需要复杂多表事务 JOIN 与实时行级更新；若放入关系库存储体积会膨胀 5x～10x；相比偏重 MPP 多表协同与实时主键索引维护的通用实时数仓，ClickHouse 在极致单表压缩率、单核 SIMD 扫描吞吐与日志/Trace 专用编码（如 `LowCardinality`、Delta/DoubleDelta 编解码）上具备更优的单位硬件性价比。
- **混合架构衔接点**：采集端由 OpenTelemetry Collector 或 Kafka 消费组按批聚合（单批数万行，严防高频小批写引发 `Too many parts`），冷热数据通过表级 TTL 自动分层归档至 S3/OSS 对象存储，核心告警指标借由增量物化视图在写入时预聚合至独立聚合表实现毫秒级响应。

---

## 7. 混合架构演进闭环与选型避坑清单

在现代中大型数据平台中，很少存在“一套引擎包打天下”的银弹，最稳健的范式是**交易事实源（OLTP）+ 变更流管道（CDC / Kafka）+ 分析与湖仓引擎（OLAP）**的分层协同：

```mermaid
flowchart LR
    App["在线业务服务"] --> OLTP["MySQL / PostgreSQL (事务事实源)"]
    OLTP -->|"Binlog / WAL CDC"| MQ["Kafka / Flink 实时管道"]
    MQ -->|"实时主键 Upsert"| MPP["Doris / StarRocks (BI 与多表分析)"]
    MQ -->|"批量微批追加"| CH["ClickHouse (日志与指标宽表)"]
    MQ -->|"归档入湖"| Lake["对象存储 S3 / Iceberg / Paimon"]
    MPP -.->|"联邦 Catalog 直查"| Lake
```

落地选型与日常运维中，以下五类高频反模式最易引发线上事故，应作为架构评审的必查项：

| 常见反模式 | 典型恶果 | 正确工程替代方案 |
| --- | --- | --- |
| **用 OLAP 承接高并发在线写事务** | 无行锁与跨行 ACID，高频单行更新造成版本积压与 Compaction 打满磁盘 I/O | 交易事实稳守 MySQL/PostgreSQL，通过 CDC 异步同步至分析层 |
| **高频单行直写 ClickHouse** | 每秒产生数百个微型 DataPart，迅速触发 `Too many parts` 拒绝写入 | 上游经 Kafka/代理攒批写入（单批数万行，或启用 `async_insert` 缓冲） |
| **忽略存算分离本地缓存命中率** | 热查询频繁穿透到本地盘之外回拉对象存储，P99 延迟从百毫秒劣化至十秒级 | 合理规划 NVMe File Cache 容量、开启新段预热，并隔离离线大扫与在线看板的计算组 |
| **在单机行存库上强跑十亿级大聚合** | 挤占 Buffer Pool 污染在线交易热页，拖慢核心下单与支付响应 | 复杂分析与大报表一律切离主库，路由至独立 OLAP 集群或只读湖仓引擎 |
| **盲目把所有历史明细无限堆在热盘** | SSD 存储成本失控且后台合并开销持续膨胀 | 结合业务查询冷热分布配置分区 TTL，将冷历史数据自动归档至对象存储或湖表 |

### 架构评审上线前核对清单

在最终拍板集群拓扑前，建议逐条核对以下五项工程边界：

1. **写入粒度契约**：确认单行事务写留在 OLTP，OLAP 写入全部走微批缓冲或流式批量接口（ClickHouse 建议单批 ≥ 1 万行，Doris/StarRocks 合理控制 Stream Load / Routine Load 频率防止 Tablet 版本数超限）。
2. **更新删除比例评估**：若表内日均更新删除比例超过 5%，优先选用 Doris MoW Unique Key 或 StarRocks Primary Key，而非强行依赖 ClickHouse 异步 Mutation。
3. **查询并发与隔离级别**：面向外部客户的高并发看板（> 200 QPS）需配置独立只读计算组（Compute Group / Warehouse），并与夜间大宽表 ETL 任务物理隔离。
4. **冷热缓存容量预算**：存算分离部署时，确保本地 NVMe File Cache 至少能装下最近 7～14 天的热查询活跃工作集，避免高频查询退化为直读对象存储。
5. **端到端对账与重放机制**：确认 OLTP → CDC → OLAP 链路具备延迟监控（Lag 告警）与按时间分区重跑修复能力，保障派生分析视图与事实源最终一致。
