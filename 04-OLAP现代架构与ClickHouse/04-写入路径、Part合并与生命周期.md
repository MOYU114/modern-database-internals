# 04 ClickHouse 写入路径、Part 合并与生命周期

ClickHouse 的写入路径和事务数据库最大的不同，不在于“它也会写磁盘”，而在于它把写入、可见性、后台归并维护 (merge)、变更重写 (mutation) 和复制看成同一条生命周期上的不同阶段。对 ClickHouse 来说，真正的系统健康度常常不由单次插入 (INSERT) 决定，而由数据分片 (parts) 数量、归并维护 (merge) 压力、变更重写 (mutation) 队列和复制延迟共同决定。

继续沿用日志平台例子，这一章回答三个问题：

1. 为什么插入策略不对会导致 “parts 过多” (`too many parts`)。
2. 为什么变更重写 (mutation) 很昂贵。
3. 为什么复制与分布式写入的成本，最终也会落回数据分片 (parts) 和后台线程池。

## 4.1 插入策略 (Insert Strategy) 与数据分片 (Parts)

### 4.1.1 INSERT 最终写出的不是“几行数据”，而是 part

ClickHouse 写入完成后，物理上最关键的产物不是某个页修改，而是新的数据分片 (part)。一个 part 可以粗略理解为：

1. 一批按 `ORDER BY` 排好序的数据。
2. 这批数据对应的列文件。
3. 该 part 自己的稀疏主索引、定位标记 (mark) 和元数据。

这意味着：每一次插入，最终都可能增加一个新的物理数据单元，而后续查询和 merge 都要面对它。

### 4.1.2 为什么小批量插入会伤系统

如果应用持续以很小批次插入，例如每秒数百次、每次几百行，ClickHouse 会产生大量小 part。问题很快会出现：

1. 查询要检查更多索引和更多文件。
2. 后台 merge 线程压力上升。
3. 在复制场景下，协调服务 (Keeper) 与副本同步压力上升。
4. 最终可能触发 `too many parts`（parts 过多）相关异常。

因此，ClickHouse 的“写入快”有前提：它更偏好批量写，而不是极高频率的小事务式写入。

### 4.1.3 一个实例：日志采集管道

假设日志平台每 100ms 就向 ClickHouse 插入一小批事件。短期看似乎实时性很好，但长期会导致：

1. 每分钟创建大量小 part。
2. merge 跟不上 part 产生速度。
3. 查询越来越慢，因为需要检查的 part 变多。

更合理的策略通常是：

1. 在采集端聚合到更大的批次再写入。
2. 尽量按排序键预排序。
3. 控制并发写入源数量。

这说明写入策略不是客户端小优化，而是 ClickHouse 存储健康度的一部分。

## 4.2 归并维护 / 变更重写 / 删除（Merge / Mutation / Delete）

### 4.2.1 merge 是常态，不是补救措施

Merge 是 ClickHouse 后台持续进行的核心任务。它的作用包括：

1. 把多个小 part 合并成更大的 part。
2. 维持更好的查询路径。
3. 让 Replacing / Summing / Aggregating 等引擎的语义逐步显现。
4. 配合 TTL 完成过期、迁移或汇总。

如果没有 merge，ClickHouse 只会不断累积碎片化的小 part，查询性能和管理成本都会恶化。把“批量写入生成不可变 Part → 后台异步 Merge 原子切换 → 旧 Part 标记 Inactive 延迟 GC”与 `Too many parts` 故障链路串到一张图里看，整套生命周期设计一目了然：

![ClickHouse 写入路径、Part 不可变生命周期与后台 Merge 演进](../assets/diagrams/clickhouse-part-lifecycle-merge.svg)

### 4.2.2 mutation 为什么昂贵

ClickHouse 支持 `ALTER ... UPDATE`、`ALTER ... DELETE` 等变更重写 (mutation)，但它们的代价比很多人想象的大得多。原因很直接：ClickHouse 不是为频繁原地更新设计的，它往往需要重写包含受影响行的整个 part 或大量列文件。

这意味着 mutation 的成本通常表现为：

1. 大量 IO 重写。
2. 后台线程池被占用。
3. merge 与 mutation 争资源。
4. 集群中每个副本都要重复执行。

因此，mutation 更适合偶发性、批量式修正，而不是把 ClickHouse 当成 OLTP 表去高频 `UPDATE`。

### 4.2.3 DELETE 的两条路线

ClickHouse 中删除常见有两条路线：

1. 轻量删除 (Lightweight Delete)：更像打删除掩码，查询时忽略这些行。
2. 基于重写的删除 (Mutation-based Delete)：重写 part，代价更高，但能更直接回收磁盘内容。

两者的分界不是“谁更新”，而是：业务是否能接受删除先以逻辑掩码生效，再由后台逐步清理。

### 4.2.4 一个实例：修正埋点数据

假设某一天的 `event_type` 被错误上报，需要把一部分值从 `click` 改成 `view`。若直接在原始大表上做大范围 `ALTER UPDATE`，系统可能要重写很多 part，影响正常分析查询。

更合理的思路往往是：

1. 重新写入正确版本数据。
2. 用版本化设计或 `ReplacingMergeTree` 在后续 merge 中折叠。
3. 或把修正逻辑前移到下游汇总层，而不是频繁改原始明细。

## 4.3 Replication / Distributed 写入边界

### 4.3.1 ReplicatedMergeTree 在解决什么问题

`ReplicatedMergeTree` 不是简单地“多一份数据副本”，它解决的是：

1. 多副本下的 part 元数据协调。
2. 副本之间的数据同步与一致可见。
3. 节点失效后的可恢复性。

在这个模型里，副本之间并不是逐条日志重放事务，而是围绕 part、merge、mutation 和元数据顺序进行协同。

### 4.3.2 Distributed 表的边界

`Distributed` 表更像一个分发与查询路由层。它本身不定义底层数据组织，而是把写入和查询转发到多个本地表或分片节点。

因此要区分：

1. 本地 `MergeTree` 系列表定义真正的存储布局。
2. `Distributed` 表定义跨节点的写入入口与查询扇出 (fan-out)。

### 4.3.3 复制与 merge 的关系

复制场景下，parts 越多、merge 越频繁、mutation 越重，元数据和副本压力就越大。因此很多看似只是“本地写入策略”的问题，一旦放到复制集群里就会被放大。

典型表现包括：

1. 小 part 多，Keeper 压力大。
2. mutation 多，每个副本都要重复重写。
3. merge backlog 累积，副本追赶变慢。

## 4.4 常见误区

1. “ClickHouse 插入很快，所以怎么插都行。”  
   错。它快的前提是批量写和可控的 part 生命周期。
2. “mutation 只是后台慢一点，不影响线上。”  
   错。它会直接和 merge、查询抢资源。
3. “有了 ReplicatedMergeTree 就像事务数据库多副本提交一样。”  
   不精确。它围绕 parts 和元数据工作，语义边界不同。
4. “Distributed 表就是分布式存储引擎。”  
   错。真正的存储仍然在底层本地表引擎上。

## 本章关键 takeaway

1. ClickHouse 写入的核心物理单元是 part，而不是单行更新。
2. 批量写、合理批次和 parts 数量控制，是 ClickHouse 写路径健康度的关键。
3. merge 是常态维护机制，不是偶发补救动作。
4. mutation 之所以昂贵，是因为它经常意味着重写 part，而不是轻量原地更新。
5. 复制和分布式写入最终仍然会把压力放大到 parts、merge 和后台线程池上。

## 参考资料

1. ClickHouse Docs, *Selecting an Insert Strategy*  
   https://clickhouse.com/docs/best-practices/selecting-an-insert-strategy
2. ClickHouse Docs, *Avoid Mutations*  
   https://clickhouse.com/docs/best-practices/avoid-mutations
3. ClickHouse Blog, *Handling Updates and Deletes in ClickHouse*  
   https://clickhouse.com/blog/handling-updates-and-deletes-in-clickhouse
4. ClickHouse Docs, *Distributed table engine*  
   https://clickhouse.com/docs/engines/table-engines/special/distributed
5. ClickHouse Docs, *ReplicatedMergeTree*  
   https://clickhouse.com/docs/engines/table-engines/mergetree-family/replication
6. ClickHouse Blog, *Getting started with ClickHouse? 13 mistakes and how to avoid them*  
   https://clickhouse.com/blog/common-getting-started-issues-with-clickhouse
