# 02 存储引擎内核：行存列存、B+Tree 与 LSM-Tree

存储引擎 (Storage Engine) 决定数据库如何把逻辑数据变成页、块、SSTable（Sorted String Table，有序且不可变的磁盘表文件）、列文件、日志和后台任务。它不是一个孤立的“落盘模块”，而是把数据布局、索引组织、缓存策略、刷盘机制、压缩编码和后台整理放在一起设计的核心子系统。

如果说查询执行器决定“怎么计算”，那么存储引擎决定“计算之前，数据以什么形态存在，以及把数据拿到中央处理器 (Central Processing Unit, CPU) 面前需要付出多少代价”。因此，存储引擎几乎直接决定：

1. 点查路径有多短。
2. 扫描路径会搬运多少无用数据。
3. 写入是前台付成本，还是后台付成本。
4. 系统更容易受限于中央处理器 (CPU)、输入输出 (Input/Output, IO)、内存带宽，还是后台维护压力。

本章围绕四个问题展开：

1. 行存和列存到底在物理上差在哪里，为什么它们分别适合联机事务处理 (Online Transaction Processing, OLTP) 和联机分析处理 (Online Analytical Processing, OLAP)。
2. B+ 树 (B+Tree) 为什么长期统治事务型数据库，它的页组织、查询路径和修改代价是什么。
3. 日志结构合并树 (Log-Structured Merge-Tree, LSM Tree) 为什么能把写入做快，它如何用 MemTable（前台可写的内存有序结构）、SSTable、Bloom Filter（布隆过滤器，一种擅长高效排除“不存在”的概率结构）和 Compaction（后台归并重写）管理读写成本。
4. 编码与压缩为什么不只是“省空间”，而是直接影响查询路径和 CPU 路径的数据库核心机制。

## 2.1 行存 vs 列存

### 2.1.1 数据布局的真实差异

行存 (Row Store) 按记录组织数据。一条记录的各个字段在物理上尽量相邻，因此读取一行时，系统通常一次页命中就能拿到大部分字段。列存 (Column Store) 按列组织数据，同一列的值连续存放，因此扫描部分列时不必把整行搬运出来。

同一张逻辑表在两种布局下可以粗略表示为：

```text
行存:
[id, name, city, score]
[id, name, city, score]
[id, name, city, score]

列存:
[id, id, id]
[name, name, name]
[city, city, city]
[score, score, score]
```

这里最重要的不是“长得不同”，而是后续所有成本都会被布局改变：

1. CPU cache 一次预取到的内容是什么。
2. 磁盘读取时会不会把无关字段一起带进来。
3. 是否容易做字典编码、RLE 和 Delta 编码。
4. 更新时是改一条记录，还是改多个列块。

### 2.1.2 行存为什么适合 OLTP

OLTP 的主路径通常是“定位少量记录并完成事务更新”。在这种场景下，行存天然占优：

1. 一条记录所需字段物理上已经聚在一起。
2. 主键或二级索引定位到页后，回到记录的路径较短。
3. 更新时通常不需要跨多个列文件做拼装与重写。

InnoDB 就是典型例子。它围绕页、聚簇索引、缓冲池和 WAL（Write-Ahead Log，预写日志）来组织数据。它假设热点集中在部分页和部分记录上，因此通过页缓存、页修改、日志持久化和后台刷盘，让随机点查与随机更新的路径尽量可预测。

### 2.1.3 列存为什么适合 OLAP

OLAP 的主路径通常不是“找某一行”，而是“在大量记录上读取少数几列并做过滤、聚合、排序”。这时，行存的主要问题是会搬运大量无关字段；列存的优势则是只读取参与计算的列。

列存的收益主要体现在三个层面：

1. 列裁剪：只读必要列，直接减少 IO。
2. 编码压缩：同一列类型一致、值分布集中，更容易压缩。
3. 批处理执行：同类型值连续排列，更适合向量化和 SIMD（Single Instruction Multiple Data，单指令处理多数据）风格处理。

ClickHouse 之所以快，不是因为“列存”三个字本身，而是因为列存与排序键、稀疏主键、数据粒度块 (granule，一次索引裁剪和顺序读取的基础粒度)、压缩、数据跳过和向量化执行形成了整套协同设计。

### 2.1.4 列存的工程现实：part、granule、mark

现代列式数据库不是简单地“一列一个超大数组”。以 ClickHouse MergeTree 为代表的系统，通常会把数据先切成数据分片 (part，一次插入或合并后形成的独立数据分片)，再在 part 内按列组织；列内部还会进一步划分为数据粒度块 (granule，由一批连续行组成的基础读取粒度)、定位标记 (mark，指向某个 granule 起点的定位标记)、block 等更小粒度。

这套设计有三个工程目的：

1. 支持并行读取，不必为整张表建立单一巨大列文件。
2. 让稀疏主键与 mark 对应到固定粒度的数据段，便于数据跳过。
3. 让压缩、合并、后台 merge 和冷热分布更容易控制。

这说明列存不是“没有索引，只能暴力扫描”。它只是不用像 B+Tree 那样逐行索引，而是用更轻量、粒度更粗的结构减少扫描范围。

### 2.1.5 缓存局部性 (cache locality) 的正确理解

“列存 locality 更好”只在分析型负载下成立。更准确的说法应该是：

1. 对按列扫描的查询，列存有更好的空间局部性 (spatial locality)，因为连续内存中几乎都是当前算子要处理的数据。
2. 对按行点查和小事务更新，行存有更好的访问局部性 (locality)，因为需要的字段已经在一条记录附近。

因此，locality 不是某种布局的永久属性，而是物理布局与访问模式匹配后的结果。

### 2.1.6 行存与列存的真正权衡

| 维度 | 行存 | 列存 |
| --- | --- | --- |
| 点查 | 很强 | 通常较弱 |
| 小事务更新 | 很强 | 一般较弱 |
| 范围扫描 | 中等 | 很强 |
| 聚合/过滤 | 需要搬运整行 | 只读相关列 |
| 压缩效果 | 一般 | 通常更好 |
| 向量化执行 | 受限 | 更友好 |
| 更新维护 | 直接 | 常需批量化、延迟整理 |

最核心的 trade-off 在于：

1. 行存把“单记录访问”做短，但把“批量扫描”做重。
2. 列存把“批量扫描”做轻，但把“原地更新和单记录拼装”做重。

### 2.1.7 常见误区

1. “列存一定比行存快。”  
   错。列存只在少列、大扫描、重聚合下占优。
2. “列存没有索引。”  
   错。列存常用稀疏主键、mark、minmax、Bloom Filter（布隆过滤器）或其他跳过索引，只是索引粒度和目标不同。
3. “行存不适合分析。”  
   不精确。行存能做分析，只是路径更重、压缩与列裁剪天然不占优。

## 2.2 B+ 树 (B+Tree) 存储模型

### 2.2.1 为什么数据库偏爱 B+Tree

B+Tree 长期是事务型数据库存储模型的核心，不是因为它理论复杂度最漂亮，而是因为它同时满足几个工程要求：

1. 支持点查。
2. 支持范围查与顺序遍历。
3. 与页式存储天然匹配。
4. 在大多数实际数据规模下，树高足够低。

数据库里的 B+Tree 不是教科书里的抽象树，而是“页组成的多叉有序索引”。真正重要的复杂度单位不是“比较次数”，而是“跨了几层页访问”。

### 2.2.2 页级结构才是真实的 B+Tree

数据库里的 B+Tree 更接近下面这个结构：

```text
                         [根页 Root Page]
                      /                     \
       [内部页 Internal Page]         [内部页 Internal Page]
         键范围 1-200                    键范围 201-400
            /         \                    /          \
           /           \                  /            \
[叶子页 Leaf 1] [叶子页 Leaf 2] [叶子页 Leaf 3] [叶子页 Leaf 4]
   键 1-100        键 101-200      键 201-300      键 301-400
      |                |               |                |
  记录/主键/指针    记录/主键/指针   记录/主键/指针    记录/主键/指针

[叶子页 Leaf 1] <-> [叶子页 Leaf 2] <-> [叶子页 Leaf 3] <-> [叶子页 Leaf 4]
```

这张图强调了 B+ 树 (B+Tree) 的三个物理事实：

1. 根页和内部页负责按键范围裁剪访问路径。
2. 叶子页之间通常保持顺序链接，因此范围查可以沿叶子顺扫。
3. 叶子页保存的要么是整行记录，要么是回到主记录所需的定位信息。

在这个结构里：

1. 内部页保存分隔键和子页引用。
2. 叶子页保存记录本身，或保存能回到主记录的定位信息。
3. 页内通常还包含页头、槽目录、空闲空间和记录元数据。

页级结构决定了 B+Tree 的核心性能边界：每下降一层，意味着一次潜在的 cache miss、buffer miss 或磁盘读。

### 2.2.3 查询路径为什么稳定

一次典型点查的路径是：

```text
根页 -> 中间页 -> 叶子页 -> 记录
```

范围查则是：先定位到起始叶子页，再沿叶子顺序继续扫描。也正因如此，B+Tree 可以同时服务：

1. 精确定位。
2. 范围过滤。
3. `ORDER BY` 与有序输出。

这也是它比哈希索引更通用的原因。哈希更擅长等值定位，但不天然支持范围查和顺序遍历。

### 2.2.4 聚簇索引与二级索引：为什么会回表

在 InnoDB 中，主键索引通常就是聚簇索引：表数据本身存放在主键 B+Tree 的叶子页里；二级索引叶子页通常保存索引键和主键值，而不是整行数据。

因此会出现两个典型路径：

1. 主键查询：一棵树内完成定位与取数。
2. 二级索引查询：**先在二级索引找到主键，再回到主键树查整行**，即“回表”。

很多“索引命中了但还是慢”的问题，本质上就是非覆盖二级索引回表成本过高。

### 2.2.5 写入代价：页分裂、重排与竞争

B+Tree 并不是只对读友好。它的主要代价来自于“始终有序”：

1. 插入可能触发页内重排。
2. 目标页写满后可能发生页分裂 (Page Split)。
3. 父节点分隔键可能随之更新。
4. 热页竞争会带来闩竞争 (latch contention) 或缓冲池写压力。

特别是在随机主键写入时，修改会被打散到整棵树的不同叶子页中，顺序性差、页分裂更多、缓存命中更不稳定。

### 2.2.6 主键设计为什么重要

主键不仅决定逻辑唯一性，也决定物理写入模式。若主键单调递增，插入更容易集中在索引右边界；若主键高度随机，插入会分散到全树各处，更容易带来页分裂、碎片和缓存抖动。

因此，主键设计其实是数据库物理设计的一部分，而不是单纯的业务字段选择问题。

### 2.2.7 B+Tree 的优缺点

| 维度 | 优势 | 代价 |
| --- | --- | --- |
| 点查 | 路径稳定、树高低 | 需要维护树平衡 |
| 范围查 | 叶子有序，天然支持 | 范围大时仍可能扫描很多页 |
| 排序 | 可借索引顺序输出 | 依赖索引顺序匹配查询 |
| 更新 | 可直接改页 | 页分裂、随机写、热页竞争 |
| 空间 | 结构成熟，利用率较高 | 二级索引复制部分信息 |

### 2.2.8 常见误区

1. “B+Tree 只是二叉树的升级版。”  
   错。数据库里的 B+Tree 本质上是页式、多叉、磁盘友好型结构。
2. “命中索引就一定快。”  
   错。过滤率、覆盖性、回表成本、扫描页数都会影响结果。
3. “B+Tree 适合读，不适合写。”  
   过于粗糙。事务型数据库完全依赖 B+Tree 写入，只是它的写入成本更偏前台、随机且持续。

## 2.3 日志结构合并树 (Log-Structured Merge-Tree, LSM Tree) 存储模型

### 2.3.1 LSM 的核心思想不是树，而是延迟整理

LSM Tree (Log-Structured Merge-Tree) 的本质，不是“另一种树形索引”，而是一种写优化策略：前台先接受写入，把新数据放进内存中的小型有序结构和追加日志里；等数据积累到一定规模，再批量刷盘并在后台合并成更大的有序文件。

它要解决的问题非常明确：如果每次写都立即更新一个长期有序的大型磁盘结构，前台延迟会被随机写和结构维护拖住；不如先把有序维护推迟到后台。

### 2.3.2 现代 LSM 的写入数据流

典型的数据流如下：

```mermaid
flowchart TD
    W["写请求 (Write Request)"] --> WAL["预写日志 (WAL) - 顺序追加"]
    W --> MEM["内存写缓冲 (MemTable) - 前台有序写入"]
    MEM --> IMEM["不可变内存表 (Immutable MemTable)"]
    IMEM --> L0["L0 SSTable - 新生成的小文件"]
    L0 --> C1["压实归并 (Compaction)"]
    C1 --> L1["L1 SSTable - 重叠更少"]
    L1 --> C2["继续归并"]
    C2 --> L2["L2 / Ln SSTable - 更大更稳定"]

    BF["布隆过滤器 (Bloom Filter) - 快速排除不存在"] -. 参与读路径裁剪 .-> L0
    BF -. 参与读路径裁剪 .-> L1
    BF -. 参与读路径裁剪 .-> L2
```

这张图强调了 LSM Tree 的结构重点不是“像树一样分叉”，而是：

1. 前台先落到日志和内存结构，把提交路径做短。
2. 磁盘上长期存在的是多层 SSTable，而不是一棵持续原地修改的树。
3. 后台 compaction 和 Bloom Filter 一起决定后续读写成本是否可控。

各阶段的作用分别是：

1. WAL：预写日志 (write ahead log)，先顺序记录变更，再允许提交，用于保证崩溃恢复。
2. MemTable：前台可写的内存有序结构，用来吸收随机写。
3. Immutable MemTable：冻结后等待刷盘的只读内存表。
4. SSTable：有序、不可变的磁盘文件，适合顺序写和顺序读。
5. Compaction：把多个 SSTable 归并、重写、清理旧版本和墓碑标记 (Tombstone)。

### 2.3.3 SSTable 为什么强调“不可变”

SSTable 的不可变属性是 LSM 工程设计的核心。文件一旦生成，就不在原地修改；**新的写入形成新的 MemTable 和新的 SSTable，旧文件则在后台 compaction 时被归并替换**。

这带来三个好处：

1. 顺序写友好。
2. 并发读路径简单。
3. 元数据切换和恢复逻辑更清晰。

代价也同样明显：新旧版本会暂时共存，因此读放大和空间放大天然存在。

### 2.3.4 版本管理：为什么旧值不会立刻消失

LSM Tree 的多版本，不是额外“补丁机制”，而是不可变文件模型自然产生的结果。因为 SSTable 不原地更新，所以同一个 key 的新值往往表现为：

1. 先写入新的内存写缓冲 (MemTable)。
2. 再刷成更新的 SSTable 记录。
3. 旧值仍暂时留在更老的 SSTable 中。
4. 删除操作通常不会立刻物理删除，而是写入墓碑标记 (Tombstone)。

这意味着 LSM 的“更新”本质上更接近“追加一个更新版本”，而不是“覆盖原记录”。

#### 版本如何区分新旧

工程实现里，LSM 通常会给写入分配序列号 (Sequence Number) 或版本时间戳，用来回答两个问题：

1. 多个版本同时存在时，哪个版本更新。
2. 读请求在遍历多个 MemTable 和 SSTable 时，应该返回哪个版本。

所以，LSM 的读路径不只是“找到 key”，还要在多个候选版本中选出当前应返回的那个版本。

#### 为什么不能立刻清掉旧版本

旧版本不能马上删除，通常有三个原因：

1. 新版本和旧版本还分散在不同层级、不同 SSTable 中。
2. 正在运行的快照读 (Snapshot Read) 可能仍需要看到旧版本。
3. 删除操作只是先写入 Tombstone，只有在确认更老版本以后不会再被读取时，才能在后续 compaction 中真正回收。

因此，LSM 的版本管理和空间放大直接相关。只要旧版本还可能被读到，它就必须继续保留。

#### 版本管理和事务型 MVCC 不是一回事

这里要特别区分：LSM 的多版本文件管理，不等于多版本并发控制 (Multi-Version Concurrency Control, MVCC)。LSM 更关心的是：

1. 不可变文件下如何表达新旧值并存。
2. 读路径如何选择正确版本。
3. 后台 compaction 何时可以安全回收旧版本。

而 MVCC 讨论的是**事务隔离、可见性规则和并发读写语义**。很多基于 LSM 的 KV 存储会提供 snapshot，但它和 InnoDB / PostgreSQL 那种完整事务语义并不是同一个层次的问题。

### 2.3.5 读路径：为什么需要索引块和 Bloom Filter

LSM 的读路径通常比 B+Tree 更复杂。一次点查 (point lookup，按单个 key 精确查找) 往往要依次检查：

1. MemTable。
2. Immutable MemTable。
3. 较新的 SSTable。
4. 更旧层级的 SSTable。

为了避免“每个 SSTable 都打开看看”，现代 LSM 实现通常会配合：

1. block index（块索引）：快速定位文件内相关数据块。
2. Bloom Filter：快速判断某个 key 在某个 SSTable 中大概率不存在。它允许“误判存在”，但不允许把一个真实存在的 key 误判成“不存在”。
3. 文件范围元数据：根据 key range 先裁掉不可能命中的文件。

Bloom Filter 的价值在于把“不必要的文件探测”压下来，尤其对不存在查询和点查很重要。它不能让查询一定命中，但能快速排除大量“不可能命中”的 SSTable，所以特别适合给 LSM 这种“文件多、层级多”的读路径减负。

### 2.3.6 Compaction 才是 LSM 的真正灵魂

如果没有 compaction，LSM 最终会退化成“一堆永远追加的新文件”，读放大和空间放大会很快失控。Compaction 的目标就是通过持续归并文件，恢复更好的全局组织状态。

从效果上看，compaction 至少承担四个责任：

1. 把重叠文件重写成更少的文件。
2. 让 key range 更规整，减少点查需要探测的文件数。
3. 清理旧版本与删除标记 (Tombstone)。
4. 控制读放大和空间放大恶化。

### 2.3.7 Leveled 与 Universal/Tiered 的差异

LSM 的 compaction 风格，本身就是数据库设计权衡的缩影。

#### 分层压实 (Leveled Compaction)

特点是：

1. Level 0 文件可能相互重叠。
2. Level 1 及以下层级尽量保持 key range（键值范围）非重叠，但仍会有重叠情况出现。
3. 读路径更稳定，因为每层通常只需检查少量文件。

代价是写放大较高，因为数据会在多个 level 中反复重写。

#### 通用或分层堆叠压实 (Universal or Tiered Compaction)

特点是：

1. **保留多个 sorted run**（各自内部有序、彼此并存的文件序列），更少做深度重写。
2. 前台写入和总体写放大通常更友好。
3. 但读路径通常更重，空间放大也更明显。

因此，两种策略的根本区别不在名字，而在于：

- Leveled 更偏向压读放大。
- Universal/Tiered 更偏向压写放大。

### 2.3.8 三种放大是理解 LSM 的主线

讨论 LSM 最有用的方法，是直接看三大放大：

1. 写放大 (Write Amplification)：同一数据在多个层级反复重写。
2. 读放大 (Read Amplification)：查询需要检查多个文件、多个层级。
3. 空间放大 (Space Amplification)：旧版本、墓碑和待归并文件临时共存。

LSM 的工程水平，最终就体现在它如何通过 compaction、Bloom Filter、文件大小和后台资源，把这三种放大控制在业务可接受范围内。

### 2.3.9 为什么说 LSM 更适合写密集系统

LSM 更适合写密集场景，原因不是总工作量更少，而是前台写路径更短：

1. WAL 是追加写。
2. MemTable 插入是内存操作。
3. Flush 生成 SSTable 时顺序性更强。
4. 后台 compaction 可以与前台解耦。

所以，LSM 写得更快，真正含义是“把成本从前台转移到了后台”，而不是“消灭了成本”。

### 2.3.10 常见误区

1. “LSM 写快，所以整体更省资源。”  
   错。它只是把更多工作转移到后台 compaction。
2. “LSM 不适合查询。”  
   错。LSM 可以支持很强的点查，但必须依赖 Bloom Filter、索引块和合理 compaction。
3. “Compaction 只是后台细节。”  
   错。它会直接影响磁盘带宽、缓存竞争和尾延迟。

## 2.4 数据压缩与编码

### 2.4.1 编码不等于压缩

数据库里谈压缩，真正关心的不是“压缩率越高越好”，而是“在给定 CPU 预算下，能否减少更多 IO、内存带宽和缓存污染”。

因此，编码 (Encoding) 与压缩 (Compression) 需要分开理解：

1. 编码利用数据分布，把原值变成更规则、更适合处理的表示。
2. 压缩在编码后的字节流上进一步减小体积。

很多高性能列式系统不是直接对原始字节做通用压缩，而是先字典化、差分化、运行长度化，再配合合适的 codec（具体采用的压缩算法或压缩链），让压缩和执行路径协同工作。

### 2.4.2 三类常见编码

#### RLE：连续重复值的编码

运行长度编码 (Run-Length Encoding, RLE) 把“值 + 连续重复次数”作为表示方式。它适合长重复段数据，例如排序后低变化率列，但对高度随机数据收益有限。

#### 字典编码：把高成本值替换成低成本 ID

字典编码 (Dictionary Encoding) 为不同取值建立字典，再用短整数表示原值。它对低基数列尤其有效，例如国家、设备类型、状态码等。它不仅节省空间，还能让过滤和分组直接在整数域上完成。

#### Delta Encoding：把绝对值变成相对值

Delta Encoding 保存相邻值之间的差，而不是原始值本身。它对时间戳、单调 ID、平滑变化数值列很有效，因为差值通常更小、更集中。

### 2.4.3 编码如何影响执行路径

编码不是存储层小技巧，它会直接改变查询执行路径：

1. 字典编码列常常可以直接在编码值上过滤和分组，而不必先还原长字符串。
2. Delta 和 RLE 更适合顺序扫描，也更容易与批处理执行结合。
3. 编码后的数据分布更规则，往往让压缩器和向量化算子都更高效。

换句话说，编码会同时影响“存多少”和“怎么算”。

### 2.4.4 压缩为什么和列存天然协同

列存之所以压缩效果通常更好，不只是因为“同列类型一致”，更深层的原因是：

1. 同列值域更集中，更容易做字典编码。
2. 排序后相邻值更相似，Delta 和 RLE 收益更高。
3. 查询时只读部分列，所以只需为参与计算的列付解压代价。

因此，排序键、主键、granule 组织和 codec 选择，其实会共同决定列式系统的压缩率和扫描效率。

### 2.4.5 对 CPU、IO 和更新路径的影响

压缩与编码的收益主要来自：

1. 更少的磁盘读取。
2. 更少的内存带宽消耗。
3. 更低的网络传输量。

但代价也非常明确：

1. 编码和解码需要 CPU。
2. 点查场景下，过重压缩会抬高单次访问延迟。
3. 更新频繁时，如果压缩单位太大，重写代价会被放大。

因此，OLTP 系统通常更谨慎地使用重压缩；OLAP 系统则更愿意用 CPU 去换带宽。

### 2.4.6 ClickHouse 给出的关键启发

ClickHouse 的一个关键启发是：列式系统的高性能不是“列存”单点带来的，而是多个设计同时成立的结果，包括：

1. 列布局。
2. 排序键。
3. 稀疏主键。
4. granule 粒度。
5. data skipping（借助块级统计信息直接跳过不可能命中的数据段）。
6. 编码和 codec 选择。
7. 向量化与批处理执行。

这意味着压缩不是最后一步的“存储优化”，而是 schema 设计的一部分。列类型、排序键和值分布选错，压缩效果和扫描效率都会一起变差。

### 2.4.7 常见误区

1. “压缩率越高越好。”  
   错。数据库关心的是总体查询成本，不是压缩比赛。
2. “编码只是文件格式细节。”  
   错。编码会直接影响过滤、聚合和向量化执行路径。
3. “只要用了列存，压缩自然就好。”  
   错。排序键、值分布、granule 和 codec 选择都会显著改变结果。

> 延伸深读：关于 PAX 混合页布局、压缩态直接求值、Apache Parquet / ORC 磁盘列式结构以及 Apache Arrow 零拷贝内存标准，详见第三部分 [01-列式文件格式、编码与内存标准（Parquet、ORC 与 Arrow）](../03-查询引擎与查询优化/01-列式文件格式、编码与内存标准（Parquet、ORC与Arrow）.md)。

## 2.5 不能只用“读多选 B+Tree，写多选 LSM”概括

工程选型中“读多选 B+Tree，写多选 LSM”只是一句启发性口诀，远不足以支撑真实架构决策。实际落地时应沿着五条具体维度并排比较：

| 维度 | B+Tree 倾向（如 MySQL InnoDB） | LSM-Tree 倾向（如 RocksDB） |
| --- | --- | --- |
| **前台写入** | 原地更新页，靠 WAL 与 Buffer Pool 吸收随机写 | 追加日志 + 写有序内存表，后台批量顺序落盘 |
| **点查路径** | 路径固定且短（3～4 层），缓存命中时延迟极稳 | 可能跨内存与多层 SSTable 探测，强依赖 Bloom Filter 与块缓存 |
| **范围扫描** | 叶子页天然有序链表，单流顺序读友好 | 需用多路归并迭代器跨越 MemTable 与多层 SSTable 合并版本 |
| **空间回收** | 页合并、页内重组较局部（或由 `VACUUM` 回收死元组） | 由后台 Compaction 集中归并旧版本与墓碑（Tombstone） |
| **尾延迟风险** | 刷脏风暴、页分裂、热点页锁争用 | Flush / Compaction 抢占磁盘 I/O 与 CPU、触发 Write Stall |

关于 MySQL InnoDB 聚簇 B+Tree、二级索引、联合索引最左前缀、回表与覆盖索引的完整实战剖析，参见本章末尾的专题章：[实战专题：MySQL InnoDB 索引与查询优化](<./06-实战专题：MySQL InnoDB索引与查询优化.md>)。

## 本章关键 takeaway

1. 行存与列存的差异，本质上是“物理布局是否匹配主访问模式”。
2. B+Tree 的优势在于点查、范围查和有序遍历统一在同一结构中完成，代价是持续维护有序页结构。
3. LSM Tree 通过延迟整理和后台 compaction 把前台写路径做短，但把部分成本转移到读放大、空间放大和后台重写。
4. Bloom Filter、索引块和 compaction 策略，是理解 LSM 读写权衡的关键补充结构。
5. 编码与压缩不是附属优化，而是直接决定 IO、CPU 和执行路径成本的核心设计点。

## 参考资料

1. Joseph M. Hellerstein, Michael Stonebraker, James Hamilton, *Architecture of a Database System*  
   https://db.cs.berkeley.edu/papers/fntdb07-architecture.pdf
2. Michael Stonebraker et al., *C-Store: A Column-oriented DBMS*  
   https://www.vldb.org/archives/website/2005/program/paper/thu/p553-stonebraker.pdf
3. DDIA, *第 4 章：存储与检索*  
   https://ddia.vonng.com/ch4/
4. MySQL 8.4 Reference Manual, *InnoDB Architecture*  
   https://dev.mysql.com/doc/refman/8.4/en/innodb-architecture.html
5. MySQL 8.4 Reference Manual, *Clustered and Secondary Indexes*  
   https://dev.mysql.com/doc/refman/8.4/en/innodb-index-types.html
6. MySQL Reference Manual, *The Physical Structure of an InnoDB Index*  
   https://dev.mysql.com/doc/refman/en/innodb-physical-structure.html
7. PostgreSQL Documentation, *B-Tree Indexes*  
   https://www.postgresql.org/docs/current/btree.html
8. Patrick O'Neil et al., *The Log-Structured Merge-Tree (LSM-Tree)*  
   https://doi.org/10.1007/s002360050048
9. RocksDB Docs, *Getting Started*  
   https://rocksdb.org/docs/getting-started.html
10. RocksDB Blog, *Dynamic Level Size for Level-Based Compaction*  
   https://rocksdb.org/blog/2015/07/23/dynamic-level.html
11. RocksDB Blog, *New Bloom Filter Format*  
   https://rocksdb.org/blog/2014/09/12/new-bloom-filter-format.html
12. RocksDB Blog, *Universal Compaction Improvements*  
   https://rocksdb.org/blog/2021/04/12/universal-improvements.html
13. Apache Parquet Documentation, *Encodings*  
   https://parquet.apache.org/docs/file-format/data-pages/encodings/
14. ClickHouse Resource Hub, *The definitive guide to ClickHouse query optimization*  
   https://clickhouse.com/engineering-resources/clickhouse-query-optimisation-definitive-guide
15. ClickHouse Docs, *Choosing a Primary Key*  
   https://clickhouse.com/docs/best-practices/choosing-a-primary-key
16. ClickHouse Docs, *Use Data Skipping Indices Where Appropriate*  
   https://clickhouse.com/docs/best-practices/use-data-skipping-indices-where-appropriate
17. RocksDB Wiki, *Snapshot*  
   https://github.com/facebook/rocksdb/wiki/Snapshot
