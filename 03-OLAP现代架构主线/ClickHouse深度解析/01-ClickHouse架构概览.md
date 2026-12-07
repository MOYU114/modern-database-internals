# 11. ClickHouse 专题引言

从这章开始，文稿不再只是把 ClickHouse 当作联机分析处理 (Online Analytical Processing, OLAP) 的一个案例，而是把它作为独立研究对象。原因很简单：ClickHouse 不是“把列存做快一点”这么简单，它把表引擎、排序键、稀疏主键、数据分片 (part)、归并维护 (merge)、物化视图 (Materialized View)、投影 (Projection)、聚合状态 (Aggregation State) 和分布式查询组织成了一整套分析型数据库方法论。若只把它当作“一个会结构化查询语言 (Structured Query Language, SQL) 的列式库”，很容易误解它的设计边界。

本专题的目标不是复述功能清单，而是用 ClickHouse 官方 `SQL Reference`（SQL 参考）、`Concepts`（核心概念）和 `Best Practices`（最佳实践）反推它的物理设计逻辑：

1. 为什么它会有这么多 `MergeTree` 变体。
2. 为什么 `ORDER BY`、`PRIMARY KEY`、`PARTITION BY` 在 ClickHouse 里不能按 OLTP 数据库直觉理解。
3. 为什么插入策略、数据分片 (parts) 数量、变更重写 (mutation) 和归并维护 (merge) 会直接决定系统上限。
4. 为什么查询加速不只是“建个索引”，而是要同时考虑投影 (Projection)、物化视图 (Materialized View)、聚合状态 (Aggregation State) 与连接 (JOIN) 策略。

## 11.1 为什么 ClickHouse 值得单独研究

### 11.1.1 它代表一种完整的分析型数据库路线

ClickHouse 值得单独研究，不是因为它“热门”，而是因为它把分析型数据库的几条关键路线都拉通了：

1. 列式存储。
2. 稀疏主键与数据跳过 (Data Skipping)。
3. 批处理与向量化执行。
4. 以 merge 为核心的后台生命周期管理。
5. 通过物化视图 (Materialized View)、投影 (Projection) 和聚合状态 (Aggregation State) 把计算前移。

这意味着它既可以作为一个产品学习，也可以作为理解“现代 OLAP 数据库为什么这样设计”的研究样本。

### 11.1.2 它和 OLTP 数据库的问题域不同

如果把 ClickHouse 和 InnoDB 按同一把尺子衡量，很容易得出错误结论。InnoDB 优先解决的是：

1. 小事务。
2. 行级更新。
3. 强事务语义。
4. 点查与范围查的低抖动。

而 ClickHouse 优先解决的是：

1. 海量扫描。
2. 聚合、过滤与排序。
3. 高压缩率。
4. 在追加写和批量写前提下维持高查询吞吐。

所以，ClickHouse 的很多设计都应该从“分析型工作负载”出发，而不是拿事务型数据库的直觉去批评它。

## 11.2 研究方法：从 SQL Reference 反推物理设计

### 11.2.1 为什么要从 SQL Reference 倒推

研究 ClickHouse 的一个有效方法，是从 `SQL Reference`（SQL 参考）中那些看起来“只是语法”的对象倒推到底层结构。例如：

1. 为什么 `ENGINE = ReplacingMergeTree` 会影响最终查询语义。
2. 为什么 `ORDER BY` 在很多场景比 `PRIMARY KEY` 更值得先设计。
3. 为什么 生存时间 (Time To Live, TTL) 不是简单删除策略，而是生命周期管理机制。
4. 为什么 `MATERIALIZED VIEW` 与 `PROJECTION` 分别对应不同的查询加速思路。

这说明 ClickHouse 的 SQL 层并不是一层薄包装，它暴露出来的很多对象，本身就是物理设计接口。

### 11.2.2 SQL 语义与底层组织强耦合

在许多关系型数据库里，SQL 与底层物理结构相对解耦：表建好了，索引再补，优化器再决定计划。ClickHouse 则更强烈地要求用户在模式设计 (schema) 阶段就参与物理设计：

1. 列类型会影响压缩率和聚合速度。
2. 排序键会影响稀疏主键效果和数据跳过 (data skipping) 能力。
3. 分区键会影响归并维护 (merge) 范围、生存时间 (Time To Live, TTL) 和数据分片 (parts) 管理。
4. 表引擎会影响更新语义、聚合方式和最终查询姿态。

因此，研究 ClickHouse 不能只看 SQL 会不会写，更要看每个 SQL 对象背后在磁盘和后台线程里意味着什么。

## 11.3 ClickHouse 的典型工作负载

### 11.3.1 它擅长什么

ClickHouse 最擅长的，是以下类型工作负载：

1. 日志与事件分析。
2. 宽表聚合与报表统计。
3. 实时指标看板。
4. 交互式 OLAP 查询。
5. 时间序列明细与聚合并存的分析场景。

这些场景的共同点是：

1. 数据量大。
2. 查询以扫描和聚合为主。
3. 写入多为追加写或批量写。
4. 能接受围绕查询模式来设计模式 (schema)。

### 11.3.2 它不擅长什么

ClickHouse 的非目标场景同样重要：

1. 高频单行更新。
2. 强事务 OLTP 主库。
3. 大量外键约束与复杂事务回滚语义。
4. 低延迟、高冲突、细粒度并发写场景。

这不是 ClickHouse “做不到”，而是这些问题不是它优先优化的目标函数。

## 11.4 一个研究切面：用户行为日志平台

为了让后面三章更具体，后续分析统一围绕一个实例：用户行为日志平台。数据特征如下：

1. 每天数十亿条事件。
2. 字段包括事件时间、用户 ID、设备 ID、国家、页面、事件类型、若干 JSON（JavaScript Object Notation）扩展属性。
3. 主要查询包括：
   - 按时间范围过滤
   - 按国家、设备、事件类型分组统计
   - 漏斗和留存分析
   - TopN（Top N）页面与用户画像聚合
4. 偶尔需要删除或修正少量数据，但不是高频主路径。

这个例子典型地符合 ClickHouse 的目标工作负载，也最容易把排序键、分区键、聚合状态、物化视图和投影 (projection) 的设计关系串起来。

## 11.5 后续三章的研究主线

后面三章会按下面三条主线展开：

1. 第 12 章：表引擎、排序键、分区键、TTL 和数据类型，回答“数据怎么放”。
2. 第 13 章：插入、parts、merge、mutation 与复制，回答“数据怎么进、怎么变、怎么被后台维护”。
3. 第 14 章：数据跳过 (Data Skipping)、物化视图 (Materialized View)、投影 (Projection)、连接 (JOIN) 与分组聚合 (GROUP BY)，回答“查询为什么能快，以及什么时候会慢”。

这样组织的目的，是把 ClickHouse 从“一个工具”还原成“一个有清晰物理设计哲学的数据库系统”。

## 本章关键 takeaway

1. ClickHouse 值得单独研究，因为它代表了一条完整的分析型数据库设计路线，而不是单点功能组合。
2. 研究 ClickHouse 最有效的方法，是从 SQL Reference 和 Best Practices 反推底层物理组织与后台机制。
3. ClickHouse 的 SQL 对象很多本身就是物理设计接口，不能按传统 OLTP 数据库心智简单理解。
4. 它擅长海量扫描、过滤和聚合，不擅长把自己当成高冲突事务主库使用。
5. 后续三章会围绕一个统一的日志分析实例，把 ClickHouse 的表引擎、写入生命周期和查询加速机制串起来。

## 参考资料

1. ClickHouse Docs, *CREATE TABLE*  
   https://clickhouse.com/docs/en/sql-reference/statements/create/table
2. ClickHouse Docs, *SELECT*  
   https://clickhouse.com/docs/en/sql-reference/statements/select
3. ClickHouse Docs, *Choosing a Primary Key*  
   https://clickhouse.com/docs/best-practices/choosing-a-primary-key
4. DDIA, *第 1 章：数据系统架构中的权衡*  
   https://ddia.vonng.com/ch1/
