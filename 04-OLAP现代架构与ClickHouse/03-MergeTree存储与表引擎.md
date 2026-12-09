# 03 ClickHouse MergeTree 存储与表引擎

如果说前一章建立了研究视角，那么这一章回答的就是 ClickHouse 最核心的问题：数据到底如何被组织。对 ClickHouse 来说，表引擎、排序键、主键、分区键、生存时间 (Time To Live, TTL) 和数据类型不是彼此独立的配置项，而是一组共同定义物理布局和后台生命周期的接口。

继续沿用“用户行为日志平台”的例子，假设原始明细表大致如下：

```sql
CREATE TABLE events
(
    event_time DateTime64(3),
    event_date Date,
    user_id UInt64,
    device_id String,
    country LowCardinality(String),
    event_type LowCardinality(String),
    page String,
    properties JSON
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(event_date)
ORDER BY (event_date, country, event_type, user_id)
TTL event_date + INTERVAL 180 DAY;
```

这个数据定义语言 (Data Definition Language, DDL) 看起来像“只是定义一张表”，但它实际上同时定义了：

1. 数据按什么键排序。
2. 稀疏主键如何建立。
3. 数据分片 (parts) 如何被分区管理。
4. TTL 何时回收旧数据。
5. 哪些列能高效压缩与聚合。

## 3.1 MergeTree 及其家族

### 3.1.1 为什么 ClickHouse 以 MergeTree 为核心

`MergeTree` 是 ClickHouse 最重要的表引擎家族。它的基本思想是：

1. 新数据以数据分片 (part) 的形式写入。
2. 每个 part 按 `ORDER BY` 指定的键排序。
3. 每个 part 都有自己的稀疏主索引与定位标记 (mark)。
4. 后台 merge 持续把多个小 part 合并成更大的 part。

因此，`MergeTree` 不是简单的“一个表引擎名字”，而是 ClickHouse 存储模型的中心。

### 3.1.2 基础 MergeTree 适合什么场景

基础 `MergeTree` 适合“写入后基本不改、主要做扫描与聚合”的明细数据。对日志平台这种追加写导向 (append-oriented) 负载来说，它通常就是默认起点。

它的优势是：

1. 结构简单。
2. 查询路径清晰。
3. 和数据跳过 (data skipping)、列压缩、聚合执行配合良好。

### 3.1.3 ReplacingMergeTree

`ReplacingMergeTree` 用来处理“逻辑上像插入或更新 (upsert)，但物理上仍以追加写为主”的场景。它通过后台 merge 过程中按主键折叠重复记录，保留较新的版本或指定版本列。

它解决的问题是：避免频繁原地更新，把“更新”改写成“写入新版本，后续归并时消重”。

代价是：

1. 最终去重是异步发生的。
2. 查询若想看到合并后的结果，常常要依赖最终合并读取关键字 `FINAL` 或正确的建模方式。
3. merge 压力会影响最终语义显现速度。

### 3.1.4 SummingMergeTree 与 AggregatingMergeTree

这两个引擎都和聚合前移有关，但目标不同：

1. `SummingMergeTree` 更偏向对可相加列做折叠求和。
2. `AggregatingMergeTree` 更偏向存储聚合状态，例如 `sumState`、`uniqState`、`avgState` 这类中间状态。

如果日志平台要长期保存“按天、国家、事件类型”的预聚合结果，那么 `AggregatingMergeTree` 常常比每次重扫原始明细更合适。

### 3.1.5 MergeTree 家族的真实分界

MergeTree 家族的根本区别，不是功能多少，而是“把什么语义交给后台 merge 来完成”：

1. 基础 `MergeTree`：不额外折叠语义。
2. `ReplacingMergeTree`：把版本消重交给 merge。
3. `SummingMergeTree`：把部分求和折叠交给 merge。
4. `AggregatingMergeTree`：把聚合状态合并交给 merge。

所以，选引擎其实是在决定：查询时算，还是写入后、merge 时逐步算。

## 3.2 ORDER BY / PRIMARY KEY / PARTITION BY

### 3.2.1 ORDER BY 是最重要的物理设计接口

在 ClickHouse 中，`ORDER BY` 的意义远大于很多用户在 OLTP 数据库里的直觉。它决定：

1. part 内部的物理排序。
2. 稀疏主索引的有效性。
3. 相邻值的压缩效果。
4. data skipping 能否生效。

所以，`ORDER BY` 不是“结果排序提示”，而是“磁盘组织规则”。

### 3.2.2 PRIMARY KEY 与 ORDER BY 的边界

ClickHouse 中很多表只写 `ORDER BY`，而不显式写 `PRIMARY KEY`。在大量场景里，`PRIMARY KEY` 默认就是 `ORDER BY` 的前缀或等价定义。更重要的是：ClickHouse 的主键不是 OLTP 式逐行精确定位索引，而是服务于稀疏索引与范围裁剪。

因此，理解 ClickHouse 主键时要把重点从“能不能秒查一行”转成“能不能迅速缩小扫描范围”。下面这张图直观展示了 `primary.idx`（每 8,192 行 1 条 Mark 常驻内存）如何经由 `.mrk2` 偏移映射精准定位到 `.bin` 压缩列块并裁掉绝大部分无关 Granule：

![ClickHouse MergeTree 稀疏主键索引定位 Granule 全链路](../assets/diagrams/clickhouse-mergetree-sparse-index.svg)

### 3.2.3 PARTITION BY 不是查询优化主按钮

`PARTITION BY` 的主要目标首先是生命周期与管理，而不是一般意义上的查询优化。它决定：

1. 不同 part 属于哪个分区目录。
2. merge 只能在同一分区内进行。
3. `DROP PARTITION`、TTL 和冷热管理如何工作。

这意味着：

1. 分区键基数不能太高。
2. 不能把它当作“多切点分区就一定更快”的万能优化。
3. 错误的高基数分区设计会直接导致 too many parts 和 merge 失控。

对日志场景来说，按月或按周分区通常更合理，而不是按毫秒时间戳或高基数业务键分区。

### 3.2.4 一个实例分析

对 `events` 表来说：

1. `PARTITION BY toYYYYMM(event_date)` 主要解决 180 天保留和按月清理。
2. `ORDER BY (event_date, country, event_type, user_id)` 主要解决查询里最常见的时间过滤、国家过滤和事件类型过滤。
3. `PRIMARY KEY` 本质上是服务于按这些维度裁剪数据粒度块 (granule)，而不是按 `user_id` 做 OLTP 式定位。

这说明 ClickHouse 的模式设计 (schema) 必须从查询分布反推，而不是先想“业务主键是什么”。

## 3.3 生存时间 / 数据类型 / 编解码器（Time To Live / Data Types / Codecs）

### 3.3.1 生存时间 (Time To Live, TTL) 是生命周期管理接口

生存时间 (Time To Live, TTL) 在 ClickHouse 里不只是“过期删除”。它可以驱动：

1. 数据过期回收。
2. 列级过期。
3. 分层存储迁移。
4. 按时间做汇总或清理。

因此，TTL 本质上是把数据生命周期规则编进物理系统，而不是依赖外部脚本周期性清理。

### 3.3.2 Data Types 为什么重要

ClickHouse 官方非常强调类型选择，因为类型不是单纯的语义注解，而是压缩率、聚合速度和内存占用的核心来源。对日志平台最关键的几个点是：

1. `LowCardinality(String)` 适合国家、事件类型等低基数字符串列。
2. `Date`、`DateTime`、`DateTime64` 的选择会影响存储与函数成本。
3. `Nullable` 会增加额外开销，不能无条件滥用。
4. `Decimal`、整数位宽、枚举类型都会影响编码与聚合效率。

### 3.3.3 codec 不是最后一步优化

编解码器 (`CODEC`) 决定列级压缩链。它并不只是“再省一点空间”，而是直接影响：

1. 解压成本。
2. 顺序扫描速度。
3. 磁盘占用与网络传输量。

例如时间列常常配合 `Delta` 类编码，字符串列更依赖字典化与通用压缩组合。codec 选择应建立在列分布、排序键和查询模式上，而不是拍脑袋统一设一个等级。

## 3.4 常见误区

1. “ClickHouse 的主键和 MySQL 主键是一回事。”  
   错。它更接近范围裁剪结构，而不是逐行定位结构。
2. “分区越细越好。”  
   错。过细分区会直接破坏 merge 和生命周期管理。
3. “TTL 只是自动删除。”  
   错。它本质上是数据生命周期管理接口。
4. “数据类型只是建表语法细节。”  
   错。类型选择会直接改变压缩率、聚合速度和内存占用。

## 本章关键 takeaway

1. ClickHouse 的表引擎、排序键、分区键、TTL 和数据类型是共同定义物理布局的一组接口。
2. `MergeTree` 家族的本质差异，在于把哪些语义交给后台 merge 来完成。
3. `ORDER BY` 是 ClickHouse 最重要的物理设计接口，通常比很多人想象得更重要。
4. `PARTITION BY` 首先服务于生命周期和管理，其次才可能顺带帮助查询裁剪。
5. ClickHouse 的模式设计 (schema) 必须从查询模式和保留策略反推，而不是套用事务数据库主键直觉。

## 参考资料

1. ClickHouse Docs, *CREATE TABLE*  
   https://clickhouse.com/docs/en/sql-reference/statements/create/table
2. ClickHouse Resource Hub, *The definitive guide to ClickHouse query optimization*  
   https://clickhouse.com/engineering-resources/clickhouse-query-optimisation-definitive-guide
3. ClickHouse Docs, *Choosing a Primary Key*  
   https://clickhouse.com/docs/best-practices/choosing-a-primary-key
4. ClickHouse Docs, *Choosing a Partitioning Key*  
   https://clickhouse.com/docs/best-practices/choosing-a-partitioning-key
5. ClickHouse Docs, *Selecting Data Types*  
   https://clickhouse.com/docs/best-practices/select-data-types
6. ClickHouse Docs, *MergeTree*  
   https://clickhouse.com/docs/engines/table-engines/mergetree-family/mergetree
