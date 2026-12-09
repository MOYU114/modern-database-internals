# 01 OLTP 与 OLAP 架构取舍

数据库系统的很多争论，本质上并不是“某个产品更强”，而是不同系统针对不同主工作负载做了不同取舍。把 MySQL（InnoDB）、Amazon Aurora、RocksDB / LevelDB 和 ClickHouse 放在同一张图里看，会更容易理解这一点：

1. InnoDB 优先优化小事务、低抖动读写和强事务语义。
2. Amazon Aurora 继承关系型联机事务处理 (OLTP) 路径，但把高可用、存储复制和故障切换更强地推到了云端共享存储层。
3. RocksDB / LevelDB 优先优化高写入吞吐、嵌入式集成和可控 KV 路径。
4. ClickHouse 优先优化海量扫描、批量聚合和高压缩率分析查询。

因此，比较它们时不能只问“谁更快”，而要按读、写、存储和执行引擎四个维度拆开看。

## 1.1 系统定位概览

| 系统 | 核心模型 | 主工作负载 | 典型场景 |
| --- | --- | --- | --- |
| MySQL InnoDB | 关系型 + B+Tree + 行存 | OLTP | 订单、交易、账户、后台业务 |
| Amazon Aurora | 云上关系型数据库 + 共享存储 | OLTP | 软件即服务主库 (Software as a Service, SaaS)、互联网业务主库、读副本扩展 |
| RocksDB / LevelDB | 嵌入式 KV + LSM | 写密集 KV / 状态存储 | 存储引擎、流处理状态、缓存落盘 |
| ClickHouse | 列式分析数据库 + MergeTree | OLAP | 报表、日志分析、行为分析、宽表聚合 |

这三类系统最根本的区别不在 SQL 支持多少，而在于它们把主工作负载定义成了什么。

### 1.1.1 Amazon Aurora：云上 OLTP 的一个典型样例

Aurora 适合放在本章里，不是因为它改变了关系型数据库的基本问题，而是因为它展示了另一种 OLTP 工程解法：应用仍然看到 MySQL 或 PostgreSQL 风格的关系型接口、事务语义和索引体系，但数据库实例 (Database Instance) 背后不再把“本地计算 + 本地存储 + 本地副本”紧紧绑在一起，而是把存储做成跨可用区共享的集群卷。

这带来三点值得关注的变化：

1. 计算与存储分离。Aurora 的 DB 实例主要负责 SQL 执行、事务控制、缓存和连接管理，而底层数据放在共享存储层。这样增加只读副本时，不需要像传统复制那样先完整拷贝一份数据文件，再慢慢追平。
2. 高可用更多依赖存储层复制。Aurora 集群卷在三个可用区保存多份数据副本，故障切换时，新实例接入的是同一份共享数据，而不是一套重新复制出来的新磁盘状态。
3. OLTP 路径仍然没变成 OLAP 路径。Aurora 的价值是让关系型主库在云环境下更容易扩展读副本、做故障切换和托管运维，而不是把行存事务数据库变成分析引擎。点查、小事务、二级索引访问仍然是它的主问题域。

因此，Aurora 最适合作为“云上 OLTP 变体”来理解：它不是在推翻 InnoDB / PostgreSQL 这类事务型数据库的基本逻辑，而是在云基础设施条件下，把持久性 (durability)、复制 (replication)、故障切换 (failover) 和存储管理 (storage management) 的一部分重新分配给共享存储层。

## 1.2 从读路径看差异

### 1.2.1 InnoDB：短路径点查与范围查

InnoDB 的主路径建立在聚簇索引和页式 B+ 树 (B+Tree) 之上。对主键点查来说，一次查找通常就是几层页访问；对范围查来说，可以沿叶子页顺序遍历。它真正优化的是“在高并发下稳定拿到少量记录”。

优势：

1. 点查路径稳定。
2. 小范围更新与读取延迟可预测。
3. 二级索引体系成熟。

代价：

1. 大扫描会搬运整行。
2. 聚合计算对中央处理器 (CPU) 和内存带宽不友好。
3. 二级索引回表可能很重。

### 1.2.2 RocksDB / LevelDB：点查可做，但更依赖过滤器与层级控制

RocksDB / LevelDB 也能做很强的点查，但前提是布隆过滤器 (Bloom Filter)、块索引和 compaction 状态维持得好。它们的点查不是像 B+Tree 那样沿一棵稳定树下降，而是先检查内存结构，再在多层 SSTable 中裁剪文件、探测块。

优势：

1. 对写多读少的 KV 场景很强。
2. 对不存在查询和按键查找较友好。
3. 适合作为更高层系统的底层状态存储。

代价：

1. Level 0 堆积时，读路径波动明显。
2. 范围查和复杂二级索引不如 B+Tree 体系自然。
3. 读性能很依赖后台 compaction 健康度。

### 1.2.3 ClickHouse：扫描读路径极短，单行随机点查不是主目标

ClickHouse 的读路径核心是：按排序键和稀疏主键缩小数据粒度块 (granule) 范围，再只读取相关列，并通过数据跳过、压缩和向量化执行减少无效搬运。它真正优化的是“读很多行时尽量少搬、少解码、少调度”。

优势：

1. 聚合、过滤、大扫描非常强。
2. 列裁剪和压缩效果好。
3. 中央处理器 (CPU) 利用率高，适合批量分析。

代价：

1. 单行随机更新与小事务不是强项。
2. 主路径更依赖排序键设计。
3. 点查能力存在，但不是最优优化方向。

## 1.3 从写路径看差异

### 1.3.1 InnoDB：前台维护长期结构

InnoDB 的写入通常是：

```text
重做日志 (Redo Log)
  -> 修改缓冲页
  -> 维护 B+Tree
  -> 后台刷脏页
```

也就是说，它把相当一部分结构维护放在前台完成。这样做的好处是读路径更稳定，坏处是随机写、页分裂和热页竞争会持续存在。

### 1.3.2 RocksDB / LevelDB：前台短，后台重

RocksDB / LevelDB 的写入路径更像：

```text
预写日志 (WAL)
  -> 内存写缓冲 (MemTable)
  -> 确认返回 (ACK)
  -> 刷盘 (Flush)
  -> 压实归并 (Compaction)
```

它们把大量整理工作推迟到后台，因此前台写入吞吐往往很高。但后台压实归并 (compaction) 会持续消耗中央处理器 (CPU) 与磁盘带宽。

### 1.3.3 ClickHouse：批量写优先，避免细粒度事务更新

ClickHouse 更适合批量插入、批量导入和追加写导向 (append-oriented) 写入。它通常把数据写成新的数据分片 (part)，再通过后台归并维护 (merge) 维持整体组织。它并不追求把大量单行事务更新做成主路径，而是尽量让写入方式与后续分析布局兼容。

## 1.4 从存储布局看差异

| 维度 | InnoDB | RocksDB / LevelDB | ClickHouse |
| --- | --- | --- | --- |
| 主布局 | 行存 + 页 | LSM + SSTable | 列存 + 数据分片/数据粒度块 (part/granule) |
| 主索引 | 聚簇 B+Tree | 有序 key + 文件元数据 | 稀疏主键 |
| 更新方式 | 页内更新 | 追加 + 后台归并 | 批量 part + merge |
| 压缩侧重点 | 页与日志压缩较谨慎 | block/file 压缩 | 列级编码 + codec |

这个差异表直接反映三类系统的主诉求：InnoDB 优先稳定小事务，RocksDB 优先吸收写入，ClickHouse 优先优化扫描与压缩。

## 1.5 从执行引擎看差异

### 1.5.1 InnoDB / MySQL：通用 SQL + 行式执行成本

MySQL 更偏通用关系型执行模型，适合复杂业务查询和事务语义，但纯分析场景下 CPU 效率很难与专用列式分析引擎相比。

### 1.5.2 RocksDB / LevelDB：不是完整分析引擎

RocksDB / LevelDB 更多是底层存储引擎，不以复杂 SQL 执行器为核心价值。因此比较它们时，重点不在优化器和聚合执行，而在按键访问、写入路径和后台整理。

### 1.5.3 ClickHouse：列式读取 + 向量化 + pipeline

ClickHouse 的执行优势和其存储布局强绑定：列裁剪、压缩、批量读取和流水线执行 (pipeline execution) 互相配合，使它在扫描型负载上明显占优。

### 1.5.4 聚合与关联的路径分野：为什么 OLTP 依赖索引，而 OLAP 依赖哈希？

执行引擎的差异在 `GROUP BY` 聚合与多表 `JOIN` 上体现得最彻底：

- **OLTP 的主路径是“靠索引避开大计算”**：高并发在线业务承受不起单条 SQL 占用几百 MB 内存和全表阻塞，因此聚合优先依赖 B+Tree 覆盖索引做小范围扫描 + 极轻的流式排序聚合（或直接在写入事务中维护计数列/汇总表），关联则以索引嵌套循环连接（Index Nested Loop Join）为主。
- **OLAP 的主路径是“靠向量化哈希吞下亿行无序数据”**：分析查询维度随时变化，无法预建全套二级索引，因此必须依赖列裁剪、向量化 **Hash Join** 与 **Hash Aggregation**（配合两阶段预聚合、Two-Level Hash Table 与 Spill-to-Disk），把海量扫描的高降维计算压缩到 CPU 缓存与内存带宽的物理极限。

关于 Hash Join、哈希聚合的底层状态机、OLTP 与 OLAP 聚合的逐项对比及生产选型指南，可结合 [第 3 部分第 5 章：核心物理算子与通信](../03-查询引擎与查询优化/05-核心物理算子与通信：Hash-Join、聚合与Shuffle.md) 深入对照。

## 1.6 四个维度的总表

| 维度 | MySQL（InnoDB） | RocksDB / LevelDB | ClickHouse |
| --- | --- | --- | --- |
| 读 | 点查、范围查强，回表是关键代价 | 点查依赖 Bloom Filter 和层级健康度 | 扫描、聚合强，点查不是主目标 |
| 写 | 前台维护 B+Tree，随机写代价高 | 前台短，后台 compaction 重 | 批量写强，单行事务更新弱 |
| 存储 | 行存、聚簇索引、页式组织 | LSM、SSTable、后台归并 | 列存、part、granule、稀疏主键 |
| 执行引擎 | 通用关系型 | 通常由上层系统决定 | 面向分析的批处理和 pipeline |

## 1.7 如何根据业务选择

### 1.7.1 优先用 InnoDB 的场景

1. 事务语义强。
2. 小查询、小更新很多。
3. 索引丰富且关系型约束重要。

### 1.7.2 优先用 RocksDB / LevelDB 的场景

1. 需要嵌入式 KV 存储。
2. 写入量大。
3. 上层系统自己定义数据模型与查询语义。

### 1.7.3 优先用 ClickHouse 的场景

1. 主要是聚合、报表和宽表分析。
2. 数据可批量导入。
3. 接受围绕排序键和列式模型做模式设计 (schema)。

## 1.8 常见误区

1. “ClickHouse 比 MySQL 快，所以可以替代一切数据库。”  
   错。它只是对分析型路径优化得更激进。
2. “RocksDB 写快，所以业务数据库都该用 LSM。”  
   错。若业务核心是复杂事务和低抖动二级索引读，B+Tree 往往更合适。
3. “InnoDB 是老路子，所以分析一定不行。”  
   错。它能做分析，只是不会像列存系统那样高效。

## 本章关键 takeaway

1. InnoDB、RocksDB / LevelDB 和 ClickHouse 分别代表事务型页式、写优化 KV、分析型列式三种典型路线。
2. 不同系统的读写差异，根源在于数据布局、索引粒度和后台维护策略不同。
3. 系统对比最有效的方法不是看功能清单，而是按读、写、存储、执行引擎四个维度拆开分析。
4. 所有“谁更快”的问题，本质上都要还原到具体工作负载和路径成本。
5. 数据库选型不是选择最强产品，而是选择最匹配主路径的设计。

## 参考资料

1. DDIA, *第 1 章：数据系统架构中的权衡*  
   https://ddia.vonng.com/ch1/
2. MySQL 8.4 Reference Manual, *The InnoDB Storage Engine*  
   https://dev.mysql.com/doc/refman/8.4/en/innodb-storage-engine.html
3. Amazon Aurora User Guide, *What is Amazon Aurora?*  
   https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/CHAP_AuroraOverview.html
4. Amazon Aurora User Guide, *Amazon Aurora storage*  
   https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.Overview.StorageReliability.html
5. AWS Database Blog, *Introducing the Aurora Storage Engine*  
   https://aws.amazon.com/blogs/database/introducing-the-aurora-storage-engine/
6. RocksDB Wiki, *RocksDB Overview*  
   https://github.com/facebook/rocksdb/wiki/RocksDB-Overview
7. LevelDB, *Implementation Notes*  
   https://github.com/google/leveldb/blob/main/doc/impl.md
8. ClickHouse Resource Hub, *The definitive guide to ClickHouse query optimization*  
   https://clickhouse.com/engineering-resources/clickhouse-query-optimisation-definitive-guide
9. ClickHouse Docs, *Choosing a Primary Key*  
   https://clickhouse.com/docs/best-practices/choosing-a-primary-key
10. Michael Stonebraker et al., *One Size Fits All? Part 2: Benchmarking Results*  
   https://cs.brown.edu/courses/cs227/archives/2012/papers/didb/oltp-v-olap.pdf
