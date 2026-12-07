# 01 Milvus 系统架构与存算分离

> [返回向量专题总览](../README.md) · [下一章：写入链路、WAL与Segment生命周期](./02-写入链路、WAL与Segment生命周期.md)

在现代分布式数据库演进中，**存算分离（Disaggregated Storage and Compute）**与**日志即数据（Log as Data）**已成为云原生 OLAP 与实时分析系统的标准范式。Milvus 2.x 在立项之初便直接沿用这一云原生设计哲学：将无状态计算、元数据协调、流式日志与对象存储彻底解耦，使向量检索系统能够像现代云原生数据仓库一样按读写负载独立弹性扩缩容。

随着版本从 2.0 演进至 2.4、2.5 与 2.6，Milvus 的架构经历了一场从“高度拆分微服务”向“精简控制面 + 对象存储原生流式引擎”的演进。本章系统拆解 Milvus 的四层云原生架构，剖析从多 Coordinator 到 `MixCoord` 的收敛逻辑，深入分析 Milvus 2.6 引入 `StreamingNode` 与 `Woodpecker` 原生 WAL 取代重型外部消息队列（MQ）的工程动机与取舍，并明确 `etcd`、对象存储与本地缓存的职责边界。

---

## 1. 四层云原生架构总览

Milvus 的设计核心是将**数据流（Data Plane）与控制流（Control Plane）分离**，同时在数据流内部将**实时增量写入（Streaming Data）与历史批式查询（Historical Data）分离**。从经典 2.x 架构到 2.6 云原生架构，系统整体始终遵循清晰的四层分层模型：

```mermaid
flowchart TD
    Client["客户端 SDK (PyMilvus / Go / Java / REST)"] --> LB["负载均衡器 (L4/L7)"]

    subgraph L1["1. Access Layer (接入层)"]
        P1["Proxy-1 (无状态入口)"]
        P2["Proxy-2 (无状态入口)"]
    end

    LB --> P1
    LB --> P2

    subgraph L2["2. Coordinator Service (控制面)"]
        MC["MixCoord (融合协调器)\nRootCoord + DataCoord + QueryCoord"]
    end

    subgraph L3["3. Worker Nodes (计算与执行层)"]
        SN["StreamingNode (流式分片节点)\nWAL 读写 + Growing Segment 查询"]
        QN["QueryNode (历史查询节点)\nSealed Segment 加载 + SegCore/Knowhere"]
        DN["DataNode (后台数据节点)\n索引构建 + Compaction + GC"]
    end

    subgraph L4["4. Storage Layer (持久化存储层)"]
        ETCD["etcd (元数据存储)\nSchema / 拓扑 / Segment 状态 / TSO"]
        WAL["Woodpecker WAL (或 Pulsar/Kafka)\n分布式预写日志"]
        OBJ["Object Storage (S3 / MinIO / GCS)\nBinlog / Parquet / 索引文件 / WAL 归档"]
    end

    P1 -.->|"DDL / 路由 / TSO"| MC
    P1 -->|"写入 / Growing 查询"| SN
    P1 -->|"Sealed 检索"| QN
    MC -->|"调度与心跳"| SN
    MC -->|"加载与均衡"| QN
    MC -->|"压缩与建索引"| DN
    MC <-->|"强一致元数据"| ETCD
    SN <-->|"追加与回放"| WAL
    SN -->|"Flush Sealed Segment"| OBJ
    DN <-->|"读写段与索引"| OBJ
    QN -->|"拉取段与索引 + 本地缓存"| OBJ
    WAL -->|"零盘对象化落盘"| OBJ
```

### 1.1 Access Layer（接入层：Proxy）

`Proxy` 是整个集群对外的无状态网关，承担客户端接入与分布式协调的“最后一公里”职责：

- **协议与校验**：暴露 gRPC 与 RESTful 接口，执行身份鉴权、Schema 校验、数据类型检查以及请求限流。
- **路由与切分**：维护从控制面同步来的路由元信息缓存。写入时对主键哈希并将数据分发至对应分片（`vChannel`）；查询时将请求扇出（Scatter）到各个分片对应的执行节点。
- **结果归并（Reduce）**：向量查询天然是跨分片的全局 Top-K 问题。Proxy 收集各分片返回的局部 Top-K 候选项（主键与距离分数），执行全局归并排序、去重，并在需要时发起第二阶段按主键回表拉取标量载荷（`output_fields`）。
- **无状态水平扩展**：Proxy 不持有持久化业务数据，前置 Nginx/Envoy 或云负载均衡即可随 QPS 线性扩缩容。

### 1.2 Coordinator Service（控制面）

控制面是集群的“大脑”，负责元数据管理、任务编排、负载均衡与故障转移，不直接承载大规模向量数据的读写流量：

- **RootCoord 职责**：管理 DDL（Database / Collection / Partition / Alias 生命周期）、分配全局唯一 ID（ID Allocator）以及提供全局单调递增时间戳（TSO，Timestamp Oracle）。
- **DataCoord 职责**：管理 Segment 拓扑与生命周期状态机，触发 Flush、Compaction（合并与清理）以及历史段索引构建任务的调度与垃圾回收（GC）。
- **QueryCoord 职责**：管理集群的加载态拓扑，负责 Collection/Partition 的 Load/Release、Segment 在 QueryNode 间的分布与再均衡（Rebalance）、副本（Replica）与资源组（Resource Group）治理。

### 1.3 Worker Nodes（计算与执行层）

Worker 节点均为可水平扩展的“执行引擎”，根据计算形态划分为三类角色：

- **StreamingNode（Milvus 2.6 流式节点）**：接管分片（Shard / vChannel）级别的 WAL 读写、实时增量数据缓冲（Growing Segment）、TimeTick 水位推进以及 Growing 数据的查询委派。
- **QueryNode（历史查询节点）**：封装 C++ 编写的 `SegCore` 与 `Knowhere` 向量计算内核，负责将对象存储上的 Sealed Segment 与向量/标量索引加载到内存或本地 NVMe 磁盘（如 mmap、DiskANN），响应高并发低延迟的 ANN 检索与标量过滤。
- **DataNode（后台计算节点）**：专注于吞吐密集型的离线与近实时后台任务，包括异步向量/标量索引构建、L0/Merge/Clustering Compaction 等重计算作业。在 Milvus 2.6 中，原本独立部署的 `IndexNode` 能力已被合并至 `DataNode` 的任务执行池中，通过统一计算资源池提升利用率。

### 1.4 Storage Layer（持久化存储层）

存储层按数据的访问频率、体量与一致性要求进行“三权分立”：

- **Meta Store（etcd）**：高一致、小体量、低延迟的 KV 元数据中心。
- **WAL / Log Broker（Woodpecker / Pulsar / Kafka）**：有序、持久化的写前日志流，作为写入的单一事实来源（Single Source of Truth）。
- **Object Storage（S3 / MinIO / GCS / OSS）**：低成本、高吞吐、无限容量的冷温数据与索引文件归宿。

---

## 2. 控制面演进：从多 Coordinator 到 MixCoord

早期 Milvus 2.0 借鉴了严格的微服务拆分理念，将控制面拆分为四个独立部署的进程：`RootCoord`、`DataCoord`、`IndexCoord` 与 `QueryCoord`，并通过 gRPC 相互调用、通过 `etcd` 各自持久化状态。在超大规模集群中这种拆分允许按需独立扩容，但在大量中小规模及云原生生产集群中，它逐渐暴露出显著的工程摩擦。

### 2.1 多 Coordinator 拆分带来的系统开销

1. **跨进程 RPC 放大与状态同步复杂度**：一次完整的 Collection 写入并可查的生命周期（建表 -> 分配 Segment -> 封段 -> 建索引 -> 通知查询节点加载新段并卸载旧段），需要在多个独立 Coordinator 之间来回发送 RPC 并反复监听 etcd Watch 事件。网络抖动或单点重启极易引入分布式状态机不一致。
2. **资源碎片与运维成本**：每个 Coordinator 进程在 Kubernetes 中都需要独立的 Pod、主备选举（Active/Standby HA）、监控告警、心跳保活和最低预留内存。实际上，控制面的 CPU 负载通常远低于数据面，拆分四个独立高可用集群（8 个以上 Pod）导致控制面固定开销过高。
3. **版本升级与依赖协调**：`IndexCoord` 与 `DataCoord` 在 Segment 生命周期上高度耦合——一个段在 Flush 后立刻触发建索引，Compaction 生成的新段也需要立刻替换索引并交接给 QueryCoord。

### 2.2 合并路径与 MixCoord 架构

Milvus 采取了渐进式收敛路线：

- **第一阶段（Milvus 2.3/2.4）**：将 `IndexCoord` 并入 `DataCoord`，消除了段生命周期与索引构建状态机之间的跨进程同步边界。
- **第二阶段（Milvus 2.4–2.6）**：引入并默认主推 **`MixCoord`**，将 `RootCoord`、`DataCoord` 与 `QueryCoord` 合并运行于同一个进程地址空间中。

| 维度 | 传统多 Coordinator 模式 | MixCoord 融合模式 |
| --- | --- | --- |
| **进程拓扑** | Root / Data / Query 独立 Pod 与 HA 选举 | 单一进程内运行全部协调模块，统一主备选举 |
| **模块间通信** | 跨网络 gRPC 序列化/反序列化 | 进程内函数调用（In-Process Call），零网络延迟 |
| **状态一致性** | 依赖分散的 etcd Watch 与重试补偿 | 共享元数据缓存视图，状态流转原子性更易保障 |
| **部署与资源占用** | 至少 3 组控制面 Deployment，运维面宽 | 1 组 MixCoord（Active + Standby），显著降低 TCO |
| **逻辑解耦** | 物理进程隔离 | 代码级模块化接口隔离，仍保持清晰子系统边界 |

`MixCoord` 并非将所有代码揉成一团“大泥球”，而是典型的**“逻辑分层、物理合布（Logically Modular, Physically Co-located）”**设计：内部依然保留 Root、Data、Query 三个清晰的接口边界与调度队列，但消除了进程间通信税与多点选主带来的运维复杂度。

---

## 3. Milvus 2.6 流式架构：StreamingNode 与 Woodpecker WAL

在 Milvus 2.0–2.5 的经典设计中，**外部消息队列（Apache Pulsar 或 Apache Kafka）**扮演了整个系统的日志中枢（Log Broker）。这种设计实现了发布/订阅式的读写彻底解耦：Proxy 将写入推入 MQ，DataNode 订阅 MQ 落盘到对象存储，QueryNode 同步订阅同一份 MQ 维护内存中的 Growing Segment。然而，在多年云原生大规模部署实践中，重型外部 MQ 架构的隐性代价日益凸显。

### 3.1 传统外部 MQ 架构的四大痛点

1. **重型运维依赖与硬件成本**：Apache Pulsar 需要同时维护 ZooKeeper + BookKeeper + Broker 三套有状态组件；Kafka 也依赖多副本本地高 IOPS 磁盘与复杂的分区再均衡。对于许多仅需向量检索能力的团队而言，维护 MQ 集群的难度甚至超过了维护数据库本身。
2. **双路消费带来的状态同步难题**：在旧架构中，DataNode 与 QueryNode 独立消费同一条 MQ 流，导致双方维护的 Growing Segment 边界、删除记录（Delete Buffer）和 Checkpoint 难以严格对齐。每当发生 Flush 或 Handoff（将 Growing 切换为 Sealed）时，QueryNode 需要运行极其复杂的 `Delegator` 状态协调逻辑来避免数据重复或漏查。
3. **存储双份放大**：写入数据先要在 BookKeeper/Kafka 本地盘做 3 副本持久化，随后由 DataNode 再次写入对象存储（本身已具备多 AZ 11 个 9 的持久性），造成额外的磁盘与跨可用区网络带宽浪费。
4. **冷启动与故障恢复带宽受限**：当 QueryNode 扩容或宕机重建需要回放历史未 Flush 的 WAL 时，会直接冲击 MQ Broker 磁盘读取带宽，影响在线写入尾延迟。

### 3.2 StreamingNode：分片级流式“微型大脑”

为了从根本上解决上述问题，Milvus 2.6 引入了 **Streaming Architecture（流式架构）**，核心计算组件即为 **`StreamingNode`**：

```mermaid
flowchart LR
    subgraph Old["传统 MQ 架构 (2.0 - 2.5)"]
        direction TB
        OP["Proxy"] -->|"Produce"| MQ["Pulsar / Kafka\n(外部有状态集群)"]
        MQ -->|"Consume 1"| ODN["DataNode\n(写 Binlog 到 S3)"]
        MQ -->|"Consume 2"| OQN["QueryNode\n(维护 Growing + Sealed)"]
    end

    subgraph New["Milvus 2.6 流式架构"]
        direction TB
        NP["Proxy"] -->|"gRPC Append / Search"| NSN["StreamingNode\n(分片 Owner: WAL + Growing)"]
        NSN <-->|"零盘 WAL 落盘"| WP["Woodpecker WAL\n(对象存储原生)"]
        NSN -->|"Flush Sealed Segment"| NS3["Object Storage\n(S3 / MinIO)"]
        NS3 -->|"Load Sealed"| NQN["QueryNode\n(专注历史 Sealed 检索)"]
        NS3 <-->|"Index / Compaction"| NDN["DataNode\n(后台批处理)"]
    end
```

`StreamingNode` 在新架构中承担每个分片（`vChannel` / `pChannel`）的**单一权威所有者（Single Owner）**角色：

- **统一接管写路径与定序**：Proxy 不再直接连接外部 MQ，而是通过 gRPC 将 Insert/Delete/Upsert 请求路由至负责该分片的 `StreamingNode`。`StreamingNode` 负责向 TSO 获取或校准时间戳、对分片内写入严格定序，并写入底层 WAL。
- **本地即刻构建 Growing Segment 并承接增量查询**：写入一旦通过 WAL 持久化，`StreamingNode` 直接在本地内存更新 Growing Segment。原本沉重且易错的“QueryNode 消费 MQ 追平流数据”流程被彻底消除；查询请求在 Proxy 扇出后，热数据（Growing）由 `StreamingNode` 委派检索，冷温历史数据（Sealed）由 `QueryNode` 专注检索。
- **原子化的 Seal 与 Flush 交接**：由于 `StreamingNode` 同时掌握 WAL 写入位点与内存 Growing Segment，何时封段（Seal）、何时将内存数据刷写为对象存储上的 Sealed Segment，以及何时通知 `MixCoord` 与 `QueryNode` 完成段切换，均可在单一所有权下精准闭环，大幅简化了并发控制。

### 3.3 Woodpecker WAL：面向对象存储的零盘预写日志

与 `StreamingNode` 配套推出的是 Milvus 原生云架构 WAL 引擎——**Woodpecker**。它的设计理念与现代云原生系统（如 WarpStream、S3 Express 驱动的零盘日志系统）一脉相承：**将对象存储本身作为高持久、免运维的日志存储后端**。

Woodpecker 的核心机制与工程权衡如下：

- **零盘化与对象存储直写（Zero-Disk Architecture）**：在默认的对象存储模式下，Woodpecker 不再要求节点挂载昂贵的本地高可用块存储或部署独立的 BookKeeper 集群，而是将聚合后的日志批次（Log Batch）直接作为不可变对象写入 S3 / MinIO / GCS，并借助 `etcd` 或轻量元数据服务记录段清单与偏移量索引。同时它也兼容本地文件系统模式（适合单机或超低延迟本地 NVMe 场景）。
- **两类缓冲策略的延迟与吞吐权衡**：
  - **`MemoryBuffer` 模式**：`StreamingNode` 在内存中按时间窗口（数毫秒至数十毫秒）或大小阈值聚合多条写入消息，批量执行一次对象存储 `PUT`。这种批量攒批（Group Commit）方式有效摊薄了对象存储单次 `PUT` 请求的 API 费用与 20–50ms 网络延迟，使写入吞吐能够逼近对象存储带宽上限。
  - **`QuorumBuffer` 模式**：在追求极低单次提交延迟且不愿等待对象存储刷盘的场景下，支持通过多副本内存/轻量法定人数确认降低 P99 写延迟，再异步刷入对象存储。
- **架构取舍分析**：用 Woodpecker 取代 Pulsar/Kafka 并非没有代价。对象存储单次写入延迟天然高于本地 NVMe + Kafka，因此在极低并发、单条同步写入且强要求毫秒级 ACK 的场景下，攒批等待会带来一定的基础写延迟（通常数十毫秒级）。但对于向量数据库最典型的高吞吐批量导入（Embedding Pipeline）、RAG 文档入库与云原生多租户场景，Woodpecker 换来了**部署组件大幅精简、跨 AZ 流量成本骤降、无限水平扩展与近乎零运维负担**的决定性收益。

---

## 4. 存储层分工：etcd、对象存储与本地缓存

在存算分离架构下，Milvus 将不同冷热程度与访问模式的数据严格隔离在三类存储介质中，避免单一组件成为系统瓶颈。

| 存储层级 | 代表组件 | 承载数据内容 | 访问特征 | 容错与扩展策略 |
| --- | --- | --- | --- | --- |
| **元数据层** | `etcd` | Collection/Partition Schema、Segment 元数据与状态机、Channel Checkpoint、Index 元信息、Resource Group 拓扑、选主租约 | 极小体量（MB~数 GB）、高频小事务、强一致（Raft）、低延迟 | 3 或 5 节点 Raft 集群；严格控制键数量与单 Value 体积，避免大对象写入 etcd |
| **持久化数据层** | S3 / MinIO / GCS | 原始数据 Binlog / Storage V2 Parquet 文件、删除日志 Deltalog、统计与布隆过滤 Statslog、构建完成的向量/标量索引文件、Woodpecker WAL 对象 | 大体量（TB~PB）、高吞吐顺序读写、最终或强读写一致（现代 S3 已提供强写后读一致） | 依赖对象存储底层纠删码与多 AZ 冗余；通过 Storage V2 合并小文件减少 `LIST`/`GET` API 开销 |
| **节点本地缓存层** | RAM + 本地 NVMe SSD（`mmap` / DiskANN Cache） | 热 Sealed Segment 的向量与标量数据、HNSW/IVF 图与倒排索引、DiskANN Vamana 图与 PQ 压缩码本 | 极低延迟（纳秒~亚毫秒级）、高并发随机读 | 无持久化承诺，属于可随时丢弃重建的易失性缓存；节点重启后按需从对象存储懒加载或预热 |

### 4.1 为什么元数据严禁膨胀进 etcd

在分布式数据库中，`etcd` 的默认存储配额通常在 2GB–8GB 之间，底层使用 BoltDB 并受限于 Raft 日志复制延迟。Milvus 严格遵守“**etcd 只存指针与状态，绝不存原始向量数据**”的铁律：
- 每个 Segment 在 `etcd` 中仅记录 SegmentID、所属 Collection/Partition/vChannel、行数、状态（Growing / Flushed / Dropped）以及对象存储中 Binlog/Index 文件的路径引用。
- 当集群存在数万张表或海量小段时，如果频繁产生未合并的小 Segment，依然会放大 `etcd` 的元数据压力与 Watch 流量。这也是后台 Compaction（合并小段）与 Storage V2（合并零散 Binlog 为 Parquet 文件组）对控制面稳定性至关重要的原因。

### 4.2 Storage V2 与本地缓存分层（RAM + mmap + NVMe）

在经典 Storage V1 布局中，Milvus 为每个字段的每一次刷盘生成独立的 Binlog 文件，当表包含几十个标量/向量字段且高频刷盘时，对象存储中会滋生海量小文件，拖慢 `QueryNode` 加载速度并推高对象存储请求费用。Milvus 2.5/2.6 逐步推进的 **Storage V2** 将同一 Segment 的多列数据整合为标准的 **Apache Parquet** 列式文件组，不仅大幅降低文件数量，还使列裁剪（Column Pruning）与零拷贝读取更加高效。

在计算节点侧，`QueryNode` 通过多级存储分层平衡“检索延迟”与“内存成本”：
1. **全内存模式（In-Memory）**：将 HNSW / IVF 索引与高频访问的标量字段常驻内存，提供最低延迟（个位数毫秒），适合高 QPS 核心在线业务。
2. **内存映射模式（`mmap`）**：将冷温 Segment 的原始向量与索引文件从对象存储拉取到本地 NVMe SSD 后，通过操作系统 `mmap` 映射进进程虚拟地址空间，利用 Linux Page Cache 自动管理冷热页替换。这使单机能够承载远超物理 RAM 容量的数据集，显著降低内存成本。
3. **磁盘原生索引模式（DiskANN）**：针对十亿级超大规模向量，将 Vamana 稀疏图与原始向量存放在本地 NVMe SSD，仅在内存中常驻极小的 PQ 压缩向量用于图导航，通过异步 AIO 批量读取 SSD 邻居块，实现内存占用下降 5–10 倍的同时维持高召回与低延迟。

---

## 5. 部署形态与云原生 OLAP 架构横向对照

### 5.1 三种典型部署形态的同源架构

尽管底层采用高度模块化的分布式设计，Milvus 依然通过同一套代码基（Single Binary / Modular Composition）支持从嵌入式开发到超大规模集群的三种演进形态：

| 部署形态 | 适用数据规模 | 组件拓扑与依赖 | 典型运行配置特征 |
| --- | --- | --- | --- |
| **Milvus Lite** | 百万级以下向量 | 嵌入式 Python 库，本地文件存储，无外部进程 | 适合原型验证、边缘端与单元测试 |
| **Milvus Standalone** | 数百万至数千万级向量 | 单进程整合 Proxy + MixCoord + Worker，依赖本地磁盘/嵌入式 WAL（RocksMQ / Woodpecker Local）+ MinIO + etcd | 单机部署零运维负担，完整保留 Segment 与 Knowhere 内核特性 |
| **Milvus Distributed (2.6 Streaming)** | 数千万至百亿级向量 | 无状态 Proxy + Active/Standby MixCoord + 弹性 StreamingNode / QueryNode / DataNode + Woodpecker (S3/MinIO) + etcd | 彻底移除外部 Pulsar/Kafka 依赖，全组件支持 Kubernetes 独立 HPA 弹性扩缩容 |

在 Kubernetes 上启用 Milvus 2.6 流式架构与 Woodpecker 原生 WAL 时，典型 Helm 参数组合直观体现了外部 MQ 依赖的移除与 `IndexNode` 的合并：

```bash
helm install milvus-cluster milvus/milvus \
  --set cluster.enabled=true \
  --set pulsarv3.enabled=false \
  --set woodpecker.enabled=true \
  --set streaming.enabled=true \
  --set indexNode.enabled=false
```

### 5.2 与现代存算分离 OLAP 的横向架构对照

将 Milvus 与现代存算分离 OLAP 数据库（如 ClickHouse SharedMergeTree、Apache Doris 3.0 存算分离架构、Snowflake）并置观察，可以清晰识别两者的共性与本质分化：

| 架构维度 | 现代存算分离 OLAP（如 Doris 3.0 / ClickHouse Cloud） | 云原生向量数据库（Milvus 2.6） | 差异根源 |
| --- | --- | --- | --- |
| **元数据与控制面** | FE / Keeper（Raft 强一致） | `MixCoord` + `etcd`（Raft 强一致） | 共性：小体量强一致元数据与大体积对象数据严格分离 |
| **不可变数据单元** | Rowset / Data Part（列式文件落盘 S3） | Sealed Segment（Storage V2 Parquet + Index 文件落盘 S3） | 共性：均采用 Append-Only + 后台 Compaction 规避随机原地写 |
| **计算节点内存形态** | 面向扫描聚合的短期计算内存 + 本地 SSD 文件缓存（按需冷加载即可） | **强依赖常驻内存或高速 NVMe 索引**（HNSW 图 / IVF 倒排 / DiskANN Vamana 图） | 高维 ANN 搜索属于极高随机访存密度的在线点查，无法承受每次请求从对象存储现拉数据 |
| **实时增量链路** | 批量微批导入（Stream Load / Routine Load），通常容忍秒级至分钟级可见 | `StreamingNode` + `Woodpecker WAL` 维护内存 Growing Segment + `TimeTick` 毫秒级水位推进 | 在线 RAG、风控与推荐需要“写入即检索”的低延迟增量视图 |
| **后台计算重负载** | 排序合并（Merge Compaction）与列式编码压缩 | 除段合并与清理外，还包含极度消耗 CPU/GPU 的**高维图索引构建与量化训练** | 向量建索引计算量远高于标量排序，因此必须将 `DataNode` 与在线 `QueryNode` 物理隔离 |

---

## 6. 小结：云原生架构的设计主线

回顾 Milvus 从 2.0 到 2.6 的架构演进，可以看到一条清晰的工程收敛主线：**在坚持“存算分离、状态外置”核心原则不变的前提下，持续削减中间层组件数量与跨进程状态同步复杂度**。

- 通过 **`MixCoord`**，控制面从多进程分布式协调收敛为单进程模块化编排；
- 通过 **`StreamingNode` + `Woodpecker WAL`**，流式链路摆脱了对重型外部 MQ 的强绑定，实现对象存储原生的零盘日志与分片单一所有权；
- 通过 **Storage V2（Parquet）+ 本地 NVMe 分层缓存**，数据面在对象存储的低成本高可靠与在线检索的微秒级内存访问之间取得了务实平衡。

理解了整体拓扑与各组件分工之后，下一章将沿着数据的真实流动方向，深入剖析一条记录从客户端发出 Insert/Upsert/Delete 请求，经过 TSO 定序、WAL 落盘、Growing Segment 演化为 Sealed Segment，直至后台 Compaction 完成物理清理的完整生命周期。

---

## 参考资料

1. Jianguo Wang et al., *"Milvus: A Purpose-Built Vector Data Management System"*, ACM SIGMOD 2021. https://dl.acm.org/doi/10.1145/3448016.3457550
2. Milvus Official Documentation — *Milvus Architecture Overview*. https://milvus.io/docs/architecture_overview.md
3. Milvus Official Documentation — *Woodpecker & Milvus 2.6 Streaming Architecture*. https://milvus.io/docs
4. Milvus GitHub Repository (`milvus-io/milvus`). https://github.com/milvus-io/milvus
5. Milvus Enhancement Proposals & Design Documents (`milvus-io/milvus-design-docs`). https://github.com/milvus-io/milvus-design-docs
