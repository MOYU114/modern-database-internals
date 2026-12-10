# 01 OLTP 与 OLAP 架构取舍

在数据库工程里，有一个非常常见却极具误导性的问题：“ClickHouse 跑汇总比 MySQL 快几十倍，是不是说明列式数据库比关系型数据库更先进？”

换一个具体现场，答案就会立刻反转：同一张 **1 亿行、50 列**的电商订单表，在 **MySQL（InnoDB）** 或 **PostgreSQL** 里按 `order_id` 查一笔订单、扣一次库存只需 **1 毫秒**，而且能同时扛住上万并发；可一旦有分析师在主库上跑一条“按城市统计近半年订单总额”，主库 CPU 和磁盘 I/O 立刻飙红，甚至把线上交易一起拖垮。反过来，把这张表放到 **ClickHouse / Apache Doris / StarRocks** 里，扫 1 亿行做 `GROUP BY` 只要 **不到 1 秒**，但如果你每秒发几千条单行 `UPDATE order_status = 'PAID' WHERE order_id = ?`，整个集群很快就会被重写和合并压力压垮。

**原因从来不是“谁更强”，而是 OLTP（联机事务处理）与 OLAP（联机分析处理）从存储第一天起，就为两条截然相反的物理路径做了极端取舍。** 这一章我们以最经典的事务型数据库（**MySQL InnoDB、PostgreSQL**）与现代列式分析引擎（**ClickHouse、Apache Doris、StarRocks**）为对照，沿着**存储布局、读路径、写路径、执行引擎**四个维度，把两套架构的底层账本彻底算清。

---

## 1.1 两类系统的核心命题：把“谁”优化到极致？

判断任何数据库设计的合理性，第一步不是背功能列表，而是先看它把**主工作负载**定义成了什么：

| 对比维度 | 经典 OLTP（MySQL InnoDB / PostgreSQL） | 现代 OLAP（ClickHouse / Doris / StarRocks） |
| --- | --- | --- |
| **核心业务场景** | 下单、支付、账户扣款、权限变更、在线业务主库 | 经营报表、多维下钻、漏斗留存、日志与指标监控 |
| **单次查询触碰行数** | 极少（1 行到数千行，高选择率点查 / 窄范围查） | 极大（百万行到千亿行，宽范围扫描与分组汇总） |
| **读写形态** | 高频随机单行读 + 高频细粒度 `INSERT / UPDATE / DELETE` | 批量顺序导入（Append-Only）+ 大吞吐只读分析 |
| **并发度与延迟目标** | **万级并发**，死守 **毫秒级 P99 尾延迟** 与隔离性 | **几十～数百并发**，追求 **亚秒～秒级大扫描吞吐** |
| **事务一致性诉求** | 强 ACID、行级锁 / MVCC 细粒度并发控制 | 批次级原子可见（快照隔离），通常不做跨行高并发事务更新 |

把这两条路线放进同一张四维对照图里，它们在每一层的“刻意为之”就一目了然：

![OLTP 与 OLAP 四维架构分野全景：MySQL / PostgreSQL vs ClickHouse / Doris](../assets/diagrams/oltp-vs-olap-architecture-tradeoff.svg)

---

## 1.2 从存储布局与读路径算一笔硬账：为什么查 2 列差出 30 倍 I/O？

为了不空谈“行存 vs 列存”，我们直接拿一张真实体量的电商订单宽表算笔硬账：**1 亿行、50 列、平均每行 500 字节（原始总容量 50 GB）**。

### 1.2.1 场景 A：按主键查一笔订单（`SELECT * FROM orders WHERE order_id = 88421`）

- **MySQL InnoDB / PostgreSQL（行存页 + 稠密 B+Tree）**：
  - 同一笔订单的 50 个字段在物理页（InnoDB 16 KB / PG 8 KB）里紧挨着存放在一起。
  - 查 `order_id = 88421` 时，引擎沿一棵仅 **3～4 层高**的 B+Tree 下降（上层非叶子节点常驻内存 Buffer Pool），最多只需 **1 次磁盘随机读（16 KB）**，就能把这笔订单的全部 50 列整行端回来，耗时通常不到 **1 毫秒**。
  - 其中 MySQL InnoDB 采用**聚簇索引**（主键 B+Tree 叶子页直接存整行），主键点查一次树下降即完事；PostgreSQL 采用**堆表（Heap）+ 独立主键索引**（先查 B+Tree 拿物理位置 TID，再读堆页），同时配合 Bitmap Scan 和丰富的多类型索引（GIN/GiST/BRIN）兼顾复杂查询。
- **ClickHouse / 列式引擎**：
  - 50 个列分散在 50 组独立的压缩列文件里。如果硬按 `order_id` 随机抓出完整 50 列，引擎必须分别定位、读取并解压 50 个列块再在内存里逐列拼装成一行——**不仅多出数十倍随机 I/O，还会连带解压每个列块里同批压缩的数千行无关数据**（单行点查天生不是经典列存的主战场）。

### 1.2.2 场景 B：按地区汇总订单金额（`SELECT region, SUM(amount) FROM orders WHERE dt >= '2026-01-01' GROUP BY region`）

现在换一条典型分析 SQL，只用到 `dt`、`region`、`amount` 这 **3 列**（每列 8 字节，共 24 字节，不到整行 500 字节的 **5%**）：

- **MySQL / PostgreSQL（行存扫描的物理硬伤）**：
  - 即使做了分区或顺序扫描，因为磁盘和内存按“完整行”组织，数据库依然不得不把毫不相干的 47 列（商品描述、收货地址、备注 JSON……）**全部 50 GB** 从磁盘搬进内存、再塞进 CPU 64 字节缓存行（缓存行里 95% 都是用不上的垃圾字节）。
  - 哪怕全走顺序读，受限于行存低压缩比与逐行元组解码开销，扫完 50 GB 也需要数十秒，顺带把在线业务的 Buffer Pool 热页冲刷得一干二净。
- **ClickHouse / Doris / StarRocks（列裁剪 + 轻量编码 + 稀疏索引三连击）**：
  1. **列裁剪（Column Pruning）**：只打开 `dt`、`region`、`amount` 3 个列文件，其余 47 列 **0 字节 I/O**，原始数据量瞬间从 **50 GB 砍到 2.4 GB**；
  2. **同列超高压缩**：同一列数据类型一致、重复度极高（`region` 走字典 + RLE、`dt` 走 Delta、`amount` 走 FOR + LZ4/Zstd），2.4 GB 压完通常只剩 **~400 MB**；
  3. **稀疏主键与块级裁剪**：ClickHouse 不为 1 亿行建几 GB 的稠密 B+Tree，而是每 **8,192 行**记一条稀疏主索引（`primary.idx` 全量仅几 MB 常驻内存），先按 `dt >= '2026-01-01'` 整块跳过历史 Granule，实际读盘量再砍一截——最终 **总 I/O 仅为行存的 1/30 到 1/100**！

> **一句话记住读路径分界**：OLTP 的稠密 B+Tree 是为了**“在万级并发下用最少页数精准拿到 1 行”**；OLAP 的列存 + 稀疏索引是为了**“在扫几亿行时少读列、少读块、少解码”**。

---

## 1.3 从写路径看差异：前台细粒度事务 vs 后台批量归并

读路径的巨大差异，反过来决定了两类系统完全不同的**写入方式**：

### 1.3.1 MySQL / PostgreSQL：前台把结构维护好，换取读稳定与强事务

在 OLTP 数据库里，每次 `INSERT` 或 `UPDATE` 都会在前台把长期数据结构维护完整：

```text
事务写入 → 顺序追加 Redo / WAL 日志（组提交 fsync 保持久性）
         → 在 Buffer Pool 中原地修改数据页（MySQL 写 Undo 版本链 / PG 追加新元组版本）
         → 同步更新聚簇索引与全部二级 B+Tree 索引
         → 提交释放行锁，后台 Checkpointer / Purge / VACUUM 异步刷脏页与清理旧版本
```

- **收益**：数据写完的瞬间，所有主键和二级索引立刻保持有序与最新，读路径延迟极度平稳且支持严格的 ACID 事务隔离。
- **代价**：高并发随机写入会引发**页内随机修改、B+Tree 页分裂（Page Split）、二级索引写放大、行锁与热页 Latch 竞争**，单机持续写入吞吐通常停留在数万行/秒量级。

### 1.3.2 ClickHouse / Doris / StarRocks：前台只做大批量追加，把整理留给后台

列存如果每插 1 行就去原地改 50 个压缩列文件，磁盘早就炸了。因此现代 OLAP 普遍借鉴 LSM-Tree 思想，把写路径彻底改成**不可变批量追加 + 后台异步归并**：

```text
批量写入（如每次 1 万～10 万行）
  → 内存中按排序键（ORDER BY）排好序、按列编码压缩
  → 一次性顺序落盘为一个全新的不可变 DataPart / Segment 目录
  → 原子更新元数据对外可见（零读写锁冲突）
  → 后台线程池持续做异步 Merge / Compaction（合并小 Part、折叠版本、清理过期 TTL）
```

- **收益**：全程顺序大块写入，单节点轻松扛住**每秒数十万至上百万行**的数据摄入，且写入期间完全不阻塞正在进行的分析大查询。
- **代价**：
  1. **忌高频单行小写入**：每秒插几千次 1 行数据会炸出海量碎片 Part，拖垮后台 Merge 甚至触发 ClickHouse 经典的 `too many parts` 拒写异常（需靠客户端攒批或 `async_insert` 缓冲）；
  2. **忌高频原地 `UPDATE / DELETE`**：修改不可变列文件要么走极昂贵的整 Part 重写（Mutation），要么靠“追加新版本 + 后台 Merge 去重 / Delete Bitmap 标记过滤”（Merge-on-Read 或 Merge-on-Write）曲线实现，无法承担银行扣款这类高并发细粒度事务。

---

## 1.4 从执行引擎与算子看差异：靠索引避开计算 vs 靠哈希吞下海量数据

同样的 `JOIN` 和 `GROUP BY`，放进 OLTP 和 OLAP 执行引擎里会走出完全不同的代码路径：

- **MySQL / PostgreSQL（靠索引把大计算化成小点查）**：
  - 传统采用行式**火山模型（Tuple-at-a-Time）**，接口简洁、首行响应极快且流式省内存。
  - 多表关联首选 **Index Nested Loop Join**（小驱动表每行去内表走 1 次 B+Tree 点查，零建表启动延迟）；聚合首选 **覆盖索引顺序扫描 + 流式排序聚合**（或业务在写事务里顺手维护计数列/余额字段），严控单查询内存（如 `work_mem` / `tmp_table_size`），绝不允许一条统计 SQL 把几千并发在线交易拖进 OOM。
- **ClickHouse / Doris / StarRocks（靠向量化与哈希压榨硬件带宽）**：
  - 全面采用**列式向量化批处理（`DataChunk` 驻留 L1/L2 Cache）+ SIMD 指令 + Morsel-Driven 多核并行**，把百万到亿级扫描的 CPU 效率推高一个数量级。
  - 面对无序、任意维度的宽表关联与分组，主力算子全面转向 **向量化 Hash Join（配合 Runtime Filter）** 与 **两阶段 Hash Aggregation（配合字典直址、Two-Level Hash Table 与 Spill-to-Disk 优雅溢写）**。

> 关于火山模型 vs 向量化、Index NLJ vs Hash Join、以及 OLTP 与 OLAP 在聚合算子上的逐项深度对照与场景选型，可直接结合 [第 3 部分第 2 章：查询执行模型](../03-查询引擎与查询优化/02-查询执行模型、物化、推拉架构与并行基础.md) 与 [第 3 部分第 5 章：核心物理算子与通信](../03-查询引擎与查询优化/05-核心物理算子与通信：Hash-Join、聚合与Shuffle.md) 阅读。

---

## 1.5 四维取舍总表与生产架构协同

把读、写、存储、执行四个维度的底层取舍收拢到一张总表里，可以作为架构选型的直接标尺：

| 架构维度 | 经典 OLTP（MySQL InnoDB / PostgreSQL） | 现代 OLAP（ClickHouse / Doris / StarRocks） |
| --- | --- | --- |
| **存储布局** | 行存页（8 KB / 16 KB），整行物理连续 | 列存文件 + 轻量编码（Dict/RLE/FOR）+ LZ4/Zstd |
| **核心索引** | 稠密聚簇/二级 B+Tree（精准定位单行） | 稀疏主键 + ZoneMap / Skip Index / Bloom（整块裁剪） |
| **读路径强项** | 亚毫秒级点查、窄范围查、多维二级索引 | 亿行少列扫描、高压缩低 I/O、多维即席聚合 |
| **写路径特征** | 前台维护 B+Tree 与行锁，强 ACID，随机写较重 | 批量顺序写不可变 Part，后台异步 Merge，忌单行高频改 |
| **执行引擎主力** | 火山模型 + Index NLJ + 覆盖索引流式聚合 | 向量化批处理 + SIMD + Hash Join + 两阶段 Hash Agg |
| **资源与并发哲学** | 万级高并发、保 P99 低抖动、严控单连接内存 | 中低并发、单查询吃满多核与大内存、支持外存 Spill |

### 生产中怎么选？为什么成熟系统几乎都是“两者并用”

理解了上面的物理边界，就会明白**真实业务极少拿一种引擎硬扛全部负载**，而是按规模与阶段演进：

1. **中小规模阶段（千万行以内、报表低频）**：优先只用 **MySQL / PostgreSQL 主库 + 只读副本（Read Replica）**。把报表查询路由到只读副本，配合合理的覆盖索引、时间分区表或嵌入式分析引擎（如 DuckDB），避免过早引入双库同步的运维复杂度。
2. **中大规模标准架构（亿行以上、实时 BI / 多维分析）**：**OLTP 与 OLAP 物理分离、CDC 实时协同**——在线交易稳稳留在 MySQL / PostgreSQL 主库，通过 Binlog / WAL 的 **CDC（变更数据捕获）管道**（如 Debezium / Flink CDC）秒级同步到 ClickHouse、Apache Doris 或 StarRocks。事务主库从此彻底摆脱重聚合与全表扫描干扰，分析端也能放开手脚做宽表打平与秒级多维下钻。
3. **写密集 KV / 状态存储等特殊边界**：若业务核心既不是复杂关系事务、也不是宽表分析，而是极高吞吐的 Key-Value 读写或流计算状态存储，则应下沉到 **RocksDB** 等 LSM-Tree 引擎（详见 [第 1 部分第 4 章](../01-存储内核与物理布局/04-写入路径、WAL、崩溃恢复与Compaction.md)）。

---

## 1.6 常见误区

1. **“ClickHouse 查得比 MySQL 快几十倍，所以应该把业务表全迁过去。”**  
   错。ClickHouse 赢在“列裁剪 + 批量扫描 + 向量化聚合”，代价是放弃了高并发单行事务更新与低抖动随机点查；一旦把下单、扣款迁过去，立刻会撞上高频 `UPDATE` 与 `too many parts` 的墙。
2. **“PostgreSQL / MySQL 根本不能做分析查询。”**  
   错。对于千万行以内、过滤条件命中索引或跑在独立只读副本上的常规统计，MySQL 8 与 PostgreSQL（支持并行扫描、Hash Join 与分区表）完全能够胜任；只有在进入亿级宽表扫描、任意多维下钻且需要亚秒响应时，专用列存 OLAP 才成为刚需。
3. **“把 OLAP 的分析 SQL 直接放 MySQL 主库上，加个索引就安全了。”**  
   危险。分析查询的过滤和分组维度常常随时变化，很难被固定二级索引完全覆盖；只要有一条偶发 SQL 走了大范围回表或全表扫描，不仅会拖慢自身，还会把 Buffer Pool 热页冲空、把磁盘 I/O 打满，连带引发核心交易雪崩。

---

## 本章关键 Takeaway

1. OLTP（MySQL InnoDB / PostgreSQL）与 OLAP（ClickHouse / Doris / StarRocks）的本质分界不在 SQL 语法，而在**物理存储布局、索引粒度、写路径整理时机与执行引擎算子**四个维度的系统性取舍。
2. 同样一张 1 亿行 50 列（50 GB）订单宽表，点查单行是行存 B+Tree 的绝对主场（1 次 16 KB 页读），而只查 3 列做聚合则是列存的绝对主场（列裁剪 + 压缩 + 稀疏索引把 I/O 压低 30～100 倍）。
3. OLTP 把索引维护放在前台换取强事务与平稳点查，OLAP 把整理推迟到后台 Merge 换取百万行/秒批量写入与极速扫描。
4. 生产架构不是“谁替代谁”，而是**让 MySQL / PostgreSQL 专心守住高并发事务与毫秒 P99，再通过 CDC 把分析流量干净地交给 ClickHouse / Doris / StarRocks**——接下来几章，我们就正式深入 ClickHouse 的内部架构与 MergeTree 引擎细节。

---

## 参考资料

1. Martin Kleppmann, *Designing Data-Intensive Applications (DDIA)* — Chapter 1 & Chapter 3 (Storage and Retrieval: OLTP vs OLAP, Column-Oriented Storage).
2. Michael Stonebraker et al., *One Size Fits All: An Idea Whose Time Has Come and Gone* (ICDE 2005) & *Part 2: Benchmarking Results*.
3. MySQL 8.4 Reference Manual, *The InnoDB Storage Engine*. https://dev.mysql.com/doc/refman/8.4/en/innodb-storage-engine.html
4. PostgreSQL Official Documentation, *Storage, MVCC & Indexes*. https://www.postgresql.org/docs/current/storage.html
5. ClickHouse Resource Hub, *The Definitive Guide to ClickHouse Query Optimization* & *Choosing a Primary Key*. https://clickhouse.com/docs/best-practices/choosing-a-primary-key
