# 05. NoSQL 与缓存型数据服务

> [返回全链路概览](../00-全链路概览.md) · [上一篇：SQL 与事务事实源](./04-SQL与事务事实源.md)

NoSQL 是一组为特定访问模型优化的数据存储系统，而不是“不要 SQL”或“没有事务”的笼统标签。是否采用 NoSQL，应由**访问路径、数据形态、水平扩展吞吐与一致性边界**决定，绝不是先选产品再强行适配查询。

## 5.1 四类主流 NoSQL 模型与底层存储引擎对照

不同 NoSQL 产品的性能边界，本质上源于其底层数据结构与存储引擎差异（B+Tree 与 LSM-Tree 原理详见 [存储引擎内核](../../01-存储内核与物理布局/02-存储引擎内核（行存列存、B+Tree与LSM-Tree）.md)）：

| 数据模型 | 代表开源产品 | 底层存储引擎与物理布局 | 擅长场景 | 主要代价与限制 |
| --- | --- | --- | --- | --- |
| **KV / 内存型** | **Redis** | 纯内存数据结构（SDS、Hash、SkipList、Listpack）+ RDB/AOF 持久化 | 热点缓存、会话、限流计数、排行榜、轻量分布式锁 | 内存单价高、受 `maxmemory` 淘汰约束、非强一致事务事实源 |
| **文档型** | **MongoDB** | **WiredTiger B-Tree**（默认）+ WAL Journal + 文档级压缩 | 层次化嵌套对象、Schema 灵活演进的目录/内容/订单快照 | 跨文档 Join 与分布式多文档事务成本高，大文档频繁更新易写放大 |
| **宽列型** | **Apache Cassandra / HBase** | **LSM-Tree**（MemTable + CommitLog + 不可变 SSTable + Compaction） | 海量时序/物联网明细写入、按分区键与聚类键线性水平扩展 | 查询必须严格匹配分区键，跨分区扫描与二级索引代价高昂 |
| **图数据库** | **Apache HugeGraph / Neo4j** | 原生无索引邻接存储（Neo4j）或基于 RocksDB/HBase/Cassandra 的点边编码（HugeGraph） | 3～6 跳深度关系遍历、反欺诈团伙挖掘、知识图谱、风控路径 | 不适合大批量表扫聚合与常规宽表 OLAP 分析 |

## 5.2 Redis 的持久化边界、副本与内存治理

Redis 的主从异步复制能够扩展读能力与提升高可用，但也带来清晰的工程边界：

- **持久化的丢数窗口**：RDB 通过 `fork` 周期性生成全量快照，崩溃可能丢失最近数分钟写入；AOF 默认 `appendfsync everysec` 将每秒刷盘折中在性能与安全之间，极端断电仍可能丢失最多 1 秒数据。
- **异步复制与旧读**：主节点写完即返回客户端，从节点异步追赶；网络分区时若哨兵发生主从切换，原主未同步的写入会丢失。
- **职责隔离**：淘汰策略（如 `allkeys-lru` / `allkeys-lfu`）会在内存达上限时驱逐 Key，因此**纯缓存实例**与**轻状态实例（如限流计数、分布式锁）**应物理分集群部署；核心业务事实源仍需落在 SQL 数据库或强一致存储中。

| 部署形态 | 扩展机制 | 适用规模与工程限制 |
| --- | --- | --- |
| **主从 + Sentinel（哨兵）** | 单主写 + 多从读，哨兵负责故障自动选主 | 内存容量在 16～32 GB 以内、强依赖多 Key 事务与 Lua 跨 Key 操作的业务 |
| **Redis Cluster（分片集群）** | 按 `CRC16(key) mod 16384` 将数据分散至 16384 个 Hash Slot | 需要横向扩展内存与写吞吐；跨 Slot 的 `MGET`/Lua 需显式使用 Hash Tag（如 `{order:1001}:items`）强制路由至同分片 |

## 5.3 文档建模实战：嵌套（Embedding）vs 引用（Referencing）

使用 MongoDB 等文档数据库时，最核心的设计决策是“把关联数据直接**嵌套**在同一文档内，还是拆分为独立集合并通过 ID **引用**”。以电商系统的“订单-订单项”与“商品-用户评论”为例：

```json
// 1. 嵌套（Embedding）：订单与明细项 —— 有界一对少、需随订单保留历史价格快照
{
  "_id": "ord_20260501_9001",
  "user_id": "u_10086",
  "status": "PAID",
  "total_cents": 25800,
  "items": [
    { "sku_id": "sku_101", "title": "机械键盘", "unit_price_cents": 19900, "qty": 1 },
    { "sku_id": "sku_205", "title": "手托",     "unit_price_cents": 5900,  "qty": 1 }
  ]
}
```

```json
// 2. 引用（Referencing）：商品与评论 —— 无界一对多、高频独立追加与分页查询
// products 集合
{ "_id": "prod_8801", "name": "降噪耳机", "review_count": 18420, "avg_rating": 4.8 }

// reviews 集合（按 product_id + created_at 建复合索引）
{
  "_id": "rev_99102",
  "product_id": "prod_8801",
  "user_id": "u_3321",
  "rating": 5,
  "content": "续航稳定，佩戴舒适",
  "created_at": "2026-05-01T09:30:00Z"
}
```

| 决策维度 | 优先选择嵌套（Embedding） | 优先选择引用（Referencing） |
| --- | --- | --- |
| **子集基数** | 严格有界且数量少（如单个订单几十件商品、用户收货地址） | 无界增长（如爆款商品数万条评论、大 V 百万粉丝动态） |
| **读取与更新模式** | 总是随父文档整体读取，更新频率低，避免单文档超 **16 MB** 限制 | 子对象需独立分页、筛选或高频追加（避免 WiredTiger 频繁整文档重写） |
| **一致性与快照语义** | 需单文档原子修改，或天然需要保留历史快照（下单时商品单价） | 多处共享同一实体，源实体修改后希望所有引用处实时可见最新值 |

### MongoDB 复合索引 ESR 原则与内存预算

文档型数据库的索引效率直接决定查询延迟。构建复合索引时应遵循 **ESR 顺序（Equality → Sort → Range）**：

1. **Equality（等值匹配字段置前）**：快速收窄索引扫描范围，例如 `{ tenant_id: 1, status: 1 }`；
2. **Sort（排序字段居中）**：利用 B-Tree 有序性直接避免内存排序（`SORT` 阶段超 32 MB 会报错或溢写磁盘）；
3. **Range（范围过滤字段置后）**：如 `created_at >= ...` 放在最后，避免打断前导字段的排序有序性。

在资源配置上，WiredTiger 内部缓存默认占用物理内存的 `max(256 MB, (RAM - 1 GB) * 50%)`，其余内存必须留给操作系统文件系统页缓存（用于压缩数据块预读）以及聚合管道排序工作内存，避免盲目调大缓存引发 OOM。

## 5.4 宽列存储建模：分区键设计与加盐防热点

Cassandra / HBase 基于 LSM-Tree 提供极高追加写吞吐，但遵循**查询驱动建模（Query-First Design）**：必须先列出全部查询语句，再反推每张表的分区键（Partition Key）与聚类键（Clustering Key）。

在多副本一致性上，Cassandra 允许按单次请求调节一致性级别，满足 Quorum 条件 $W + R > N$（例如 3 副本下读写均用 `LOCAL_QUORUM`，即 $2 + 2 > 3$）即可在副本间获得强一致读视图，同时容忍单个副本宕机。

### 热点分区故障与加盐键（Salted Partition Key）实例

假设某物联网平台将设备上报事件存入 Cassandra，初始表结构以 `(tenant_id, event_day)` 为分区键：

```sql
-- 反模式：头部大租户单日数据全部涌入同一分区，导致单个节点 CPU/磁盘打满（Hot Partition）
CREATE TABLE device_events_bad (
    tenant_id text,
    event_day date,
    event_ts  timestamp,
    device_id text,
    payload   text,
    PRIMARY KEY ((tenant_id, event_day), event_ts, device_id)
);

-- 优化模式：在复合分区键中引入加盐桶 salt_bucket（取值 0..15，例如 hash(device_id) % 16）
CREATE TABLE device_events_salted (
    tenant_id   text,
    event_day   date,
    salt_bucket int,
    event_ts    timestamp,
    device_id   text,
    payload     text,
    PRIMARY KEY ((tenant_id, event_day, salt_bucket), event_ts, device_id)
) WITH CLUSTERING ORDER BY (event_ts DESC);
```

- **写路径收益**：头部大租户原本集中落到 1 个分片的写入流量，被均匀分散到 16 个分区副本上，彻底消除单节点热点与超大分区导致的 Compaction 抖动。
- **读路径权衡**：按某租户查询当天最新事件时，应用层需并行向 `salt_bucket IN (0..15)` 发起 16 路并发查询（Scatter-Gather），在客户端按 `event_ts DESC` 做多路归并（K-Way Merge）。因此加盐桶数绝非越大越好，需在**写打散均匀度**与**读扇出放大（Read Fan-out）**之间取平衡。

### 宽列存储线上三大高频避坑

- **严防 Tombstone（墓碑）堆积**：LSM-Tree 的 `DELETE` 或短 TTL 过期并不会立即删除磁盘上的旧记录，而是追加一条墓碑标记等待 Compaction 清理。若把宽列库当消息队列频繁写入并按行删除，读路径扫描数万条墓碑会直接触发 `TombstoneOverwhelmingException` 与严重的 GC 停顿；时序淘汰应优先按天/周拆表或结合 TWCS（TimeWindowCompactionStrategy）整文件过期清理。
- **控制单分区体积上限**：单分区超过 **100 MB** 会显著拉长 Compaction 与节点修复（Repair）时间，并引发堆内存抖动；建模时务必把时间桶（如按天/按月）或加盐桶放入分区键以界定分区生命周期。
- **线上禁用 `ALLOW FILTERING`**：该语法会触发跨集群全节点全表扫描，只适合极小测试集，生产查询必须严格命中分区键。

## 5.5 图数据库边界与 NoSQL 选型速览

当业务需要执行 3 跳以上的多度关联遍历（如金融反欺诈资金环路检测、实时风控设备共享团伙挖掘、企业股权穿透）时，关系数据库需要连续执行多次大表 Self-JOIN，中间结果集随跳数呈指数级膨胀；而图数据库通过原生邻接指针或专用出边/入边前缀索引，将每跳遍历复杂度收敛至当前顶点的局部度数，延迟远比关系表稳定。具体存储编码与分布式图引擎剖析详见 [Apache HugeGraph 架构解析](../../07-主流产品架构与横向对比/产品架构/Apache-HugeGraph/架构解析.md)。

在把数据引入 NoSQL 之前，可按访问模型快速校验归属：

```mermaid
flowchart TD
    Start["业务数据访问特征"] --> Q1{"是否追求亚毫秒热点访问且数据可重建？"}
    Q1 -->|"是"| Redis["Redis (内存 KV / 缓存)"]
    Q1 -->|"否"| Q2{"核心查询是否为 3 跳以上实体关系遍历？"}
    Q2 -->|"是"| Graph["Apache HugeGraph / Neo4j"]
    Q2 -->|"否"| Q3{"是否以海量按时间或分区键顺序追加写为主？"}
    Q3 -->|"是"| Wide["Cassandra / HBase (宽列 LSM)"]
    Q3 -->|"否 (层次嵌套对象与灵活 Schema)"| Doc["MongoDB (文档型)"]
```

## 5.6 本章关键 takeaway

1. NoSQL 的本质是收窄通用查询与事务模型，以换取特定访问路径下的极致延迟或线性水平扩展。
2. 文档建模需严格区分有界快照（嵌套）与无界高频子集（引用），防范大文档写放大。
3. 宽列存储必须坚持“先定查询与分区键，再建表”；面对头部租户倾斜，可通过适度加盐键在写打散与读扇出间取得平衡。
4. 缓存型 Redis 与事务事实源职责截然不同，即使开启持久化也应明确其丢数与复制边界。

## 参考资料

- [MongoDB Documentation: Data Modeling Concepts](https://www.mongodb.com/docs/manual/data-modeling/)
- [Apache Cassandra Documentation: Data Modeling](https://cassandra.apache.org/doc/latest/cassandra/developing/data-modeling/index.html)
- [Redis Persistence Explained](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)
