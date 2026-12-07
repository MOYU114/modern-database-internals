# 6. 实战专题：MySQL InnoDB 索引与查询优化

> 适用版本：MySQL 8.4 LTS。  
> 本章是 [存储引擎内核](./02-存储引擎内核（行存列存、B+Tree与LSM-Tree）.md) 与 [索引设计与裁剪机制](./03-索引设计与裁剪机制.md) 的 MySQL 工业实战专题，重点拆解 InnoDB 的聚簇 B+Tree、联合索引、最左前缀、回表、覆盖索引、ICP 与执行计划分析。

## 1. 建立一条统一主线

索引不是“加了就快”的开关，而是一份额外维护的有序数据结构：

```text
查询条件
→ 在索引中确定扫描范围
→ 扫描索引记录
→ 在索引层过滤
→ 必要时按主键回表
→ Server 层继续过滤、排序、聚合
→ 返回结果
```

理解 MySQL 索引时，要始终区分四件事：

1. **Access**：哪些条件真正缩小了 B+Tree 的起止范围？
2. **Filter**：哪些条件只能对扫描到的索引项或完整行继续过滤？
3. **Cover**：查询所需字段是否都能从该索引获得，从而不回表？
4. **Order**：索引顺序能否满足 `ORDER BY`／`GROUP BY`，避免额外排序？

很多“索引失效”的说法，是把这四件事混成了一个二元结论。

## 2. 为什么 InnoDB 使用 B+Tree

B+Tree 是面向页式存储的多路平衡搜索树。一个节点通常对应一个数据库页，一个内部页可以容纳大量分隔键和子页指针，因此树的扇出大、高度低。

```text
                    internal page
                 [ 20 | 50 | 90 ]
                 /     |    |    \
              page   page  page  page
                ↓      ↓     ↓     ↓
             leaf pages ordered by key
```

适合数据库的原因：

- 树高低，单次点查需要访问的页数少；
- 内部页和热点叶子页可以被 Buffer Pool 缓存；
- 叶子记录按 Key 有序，适合范围扫描；
- 叶子页之间有顺序关系，可从起点连续读取；
- 页满时通过分裂维持平衡，不会退化为普通链表。

B+Tree 的代价也很明确：随机插入可能造成页分裂；删除和更新可能造成碎片；每增加一个二级索引，写入都要额外维护一棵树。

## 3. 聚簇索引与二级索引

### 3.1 聚簇索引的叶子存整行

InnoDB 每张表都有一个聚簇索引。选择顺序是：

1. 显式 `PRIMARY KEY`；
2. 第一个所有列均为 `NOT NULL` 的 `UNIQUE` 索引；
3. 如果都没有，InnoDB 生成隐藏的 6 字节 Row ID。

聚簇索引叶子页保存整行数据：

```text
PRIMARY KEY B+Tree

internal pages:  [separator key → child page]
leaf pages:      [primary key | complete row]
```

所以按主键查找时，走到叶子页就获得了整行，不存在二次回表。[MySQL 官方：Clustered and Secondary Indexes](https://dev.mysql.com/doc/refman/8.4/en/innodb-index-types.html)

### 3.2 二级索引叶子保存“索引列 + 主键”

例如：

```sql
CREATE TABLE orders (
    id BIGINT PRIMARY KEY,
    a  INT NOT NULL,
    b  INT NOT NULL,
    c  INT NOT NULL,
    payload VARCHAR(200),
    INDEX idx_abc(a, b, c)
) ENGINE = InnoDB;
```

`idx_abc` 的叶子记录包含：

```text
(a, b, c, primary_key=id)
```

它不是保存磁盘地址。InnoDB 先从二级索引得到主键，再到聚簇索引查整行，这一步叫**回表**。

主键会被包含在所有二级索引记录中。因此主键越宽，所有二级索引都会膨胀，Buffer Pool 能缓存的索引项也会减少。MySQL 官方因此建议主键尽量短、稳定，避免频繁更新。[MySQL 官方：Optimizing InnoDB Storage Layout](https://dev.mysql.com/doc/refman/8.4/en/optimizing-innodb-storage-layout.html)

### 3.3 非叶子节点应怎样准确表述

核心结论可概括为：

> B+Tree 的内部节点保存用于导航的分隔键和子页指针，叶子节点保存完整索引记录。对于 InnoDB 二级索引，叶子记录包含声明的索引列和主键列。

不建议死背“非叶子节点只保存 a、b、c”。具体物理记录格式、主键扩展列和压缩方式属于实现细节；稳定结论是内部页用于导航，真正可扫描的索引记录位于叶子页。

## 4. `(a, b, c)` 联合索引究竟长什么样

### 4.1 它是一棵树，Key 是复合元组

假设叶子记录如下：

| a | b | c | id |
| ---: | ---: | ---: | ---: |
| 1 | 1 | 5 | 101 |
| 1 | 2 | 3 | 102 |
| 1 | 2 | 8 | 103 |
| 1 | 4 | 2 | 104 |
| 2 | 1 | 1 | 105 |
| 2 | 2 | 4 | 106 |
| 3 | 1 | 7 | 107 |

简化后的树可以表示为：

```text
                         Root
              [ (1,2,8) | (2,2,4) ]
                  /          |          \
                 /           |           \
Leaf Page 1             Leaf Page 2             Leaf Page 3
(1,1,5,101)             (1,4,2,104)             (2,2,4,106)
(1,2,3,102)      <-->   (2,1,1,105)      <-->   (3,1,7,107)
(1,2,8,103)
```

这不是三棵嵌套的树：

```text
错误理解：a 树 → 每个 a 下再建 b 树 → 每个 b 下再建 c 树
正确理解：一棵 B+Tree，每个 Key 是 (a,b,c,id) 复合元组
```

### 4.2 比较规则是字典序

比较两个 Key 时：

```text
先比较 a
a 相同再比较 b
a、b 都相同再比较 c
a、b、c 都相同再比较主键 id
```

可以理解为：

```text
(1, 2, 3) < (1, 2, 8) < (1, 4, 2) < (2, 1, 1)
```

正因为采用字典序：

- 全局上 `a` 有序；
- 在固定 `a` 的区间内，`b` 有序；
- 在固定 `(a,b)` 的区间内，`c` 有序；
- `b` 在整棵树上并不单独有序。

MySQL 官方把联合索引描述为按索引列值连接形成的有序数组，并说明普通查找可使用其任意最左前缀。[MySQL 官方：Multiple-Column Indexes](https://dev.mysql.com/doc/refman/8.4/en/multiple-column-indexes.html)

## 5. 最左前缀原则：不是简单的“用了／没用”

对于 `INDEX idx_abc(a,b,c)`，正常的 B+Tree Lookup 前缀是：

```text
(a)
(a,b)
(a,b,c)
```

而下面这些不是正常的最左前缀：

```text
(b)
(c)
(b,c)
```

### 5.1 常见查询逐条分析

| 查询条件                        | 用于确定扫描范围         | 后续条件的可能用途                    |
| --------------------------- | ---------------- | ---------------------------- |
| `a = 1`                     | `a`              | 扫描 `a=1` 的连续区间               |
| `a = 1 AND b = 2`           | `a,b`            | 定位更窄的连续区间                    |
| `a = 1 AND b = 2 AND c = 3` | `a,b,c`          | 精确定位复合 Key                   |
| `a = 1 AND c = 3`           | 通常是 `a`          | `c` 可作为 ICP／索引层过滤            |
| `b = 2`                     | 不能按普通最左前缀 Lookup | 可能全表／全索引扫描，特定条件下可能 Skip Scan |
| `a > 1 AND b = 2`           | 通常由 `a` 形成 Range | `b` 通常不再缩小单个连续范围，但可继续过滤      |
| `a = 1 AND b > 2 AND c = 3` | `a,b` 形成 Range   | `c` 可继续过滤，通常不能继续缩小同一连续范围     |

### 5.2 “遇到范围条件后索引失效”不准确

更准确的说法是：

> 联合索引中，前面的等值条件可以继续确定有序前缀；遇到第一个非等值范围后，后续列通常不能继续把它收缩成一个更窄的连续 B+Tree Range，但后续列仍可能用于 ICP、覆盖索引、排序判断或其他优化。

所以 `a=1 AND b>2 AND c=3` 不能说“c 完全没用”。它不能像完整前缀那样直接导航，但因为 `c` 存在于索引记录中，仍可能在回表前过滤。

### 5.3 WHERE 条件的书写顺序不决定索引顺序

下面两条在语义上等价：

```sql
WHERE a = 1 AND b = 2;
WHERE b = 2 AND a = 1;
```

优化器会分析表达式。决定 B+Tree 顺序的是索引定义 `(a,b,c)`，不是 SQL 中条件出现的文字顺序。

## 6. `WHERE b = 2` 是否一定“索引失效”

普通最左前缀查找无法直接用 `(a,b,c)` 定位 `b=2`，但实际执行计划可能有三种：

1. **Table Scan**：读取聚簇索引全部行并过滤；
2. **Full Index Scan**：二级索引更窄或能够覆盖查询时，扫描整棵 `idx_abc`；
3. **Skip Scan**：在满足严格条件时，枚举低基数的前导列值，为每个 `a` 构造一次 `a=? AND b...` 的子范围扫描。

Skip Scan 的直觉是：

```text
先找到第一个 distinct a
→ 搜索该 a 下满足 b 条件的范围
→ 跳到下一个 distinct a
→ 重复
```

MySQL 8.4 的 Skip Scan 有较严格限制，例如单表、查询列由索引覆盖、没有 `GROUP BY/DISTINCT`，并且后续列包含符合要求的范围条件。是否使用由成本优化器决定，`EXPLAIN Extra` 可出现 `Using index for skip scan`。[MySQL 官方：Skip Scan Range Access](https://dev.mysql.com/doc/refman/8.4/en/range-optimization.html#range-access-skip-scan)

最严谨的工程表述是：

> `b=2` 不满足 `(a,b,c)` 的普通最左前缀，通常不能直接做一次 B+Tree 定位；优化器仍可能选择全索引扫描，MySQL 8 在特定场景也可能选择 Skip Scan，所以不要笼统说这棵索引“完全失效”。

## 7. 回表、覆盖索引与索引扩展

### 7.1 什么是回表

```sql
SELECT payload
FROM orders
WHERE a = 1 AND b = 2;
```

执行路径：

```text
idx_abc 找到 (a,b,c,id)
→ 取出 id
→ PRIMARY 聚簇索引查完整行
→ 读取 payload
```

如果结果很多，随机回表可能比顺序扫描更昂贵，因此优化器不一定在“有索引”时选择索引。

### 7.2 什么是覆盖索引

```sql
SELECT a, c
FROM orders
WHERE a = 1 AND c = 3;
```

查询所需的过滤列和输出列都存在于 `idx_abc`，可以只扫描二级索引，无需访问聚簇索引。这叫覆盖索引。

判断覆盖的标准不是 `SELECT` 字段是否都在索引中这么简单，而是查询该表所需要读取的所有列能否从索引记录获得，包括用于过滤和输出的列。

传统格式的 `EXPLAIN Extra` 中：

```text
Using index
```

通常表示使用覆盖索引。注意：`Using index` 不是“用了某个索引”的通用标志；真正使用哪个索引看 `key` 字段。

### 7.3 二级索引隐式包含主键

即使显式定义只有：

```sql
INDEX idx_a(a)
```

InnoDB 内部也会将主键列作为二级索引扩展部分。若主键为 `(id1,id2)`，可以把物理排序 Key 理解为 `(a,id1,id2)`。优化器可以在 `ref`、`range`、排序和部分聚合优化中利用这些扩展列。[MySQL 官方：Use of Index Extensions](https://dev.mysql.com/doc/refman/8.0/en/index-extensions.html)

## 8. 索引条件下推 ICP

### 8.1 ICP 解决什么

仍以：

```sql
SELECT *
FROM orders
WHERE a = 1 AND c = 3;
```

为例。`a=1` 可以确定索引扫描范围，`c=3` 不能继续构成完整最左前缀。

没有 ICP：

```text
扫描 idx_abc 中所有 a=1 的记录
→ 每条都按 id 回表
→ Server 层读取完整行后判断 c=3
```

使用 ICP：

```text
扫描 idx_abc 中所有 a=1 的记录
→ 存储引擎直接读取索引项中的 c
→ 只有 c=3 才按 id 回表
```

ICP 不减少 `a=1` 范围内扫描的索引项数量，它主要减少无效回表和 Server／存储引擎交互。

### 8.2 ICP 的适用边界

MySQL 8.4 官方列出的关键限制包括：

- 适用于 `range`、`ref`、`eq_ref`、`ref_or_null` 等访问方式；
- 只有在仍需读取完整行时有意义；
- InnoDB 只对二级索引使用 ICP；
- 条件必须能仅根据该索引中的列求值；
- 涉及子查询或存储函数的条件不能下推；
- 虚拟生成列上的二级索引不支持 ICP。

使用时，传统 `EXPLAIN Extra` 显示：

```text
Using index condition
```

[MySQL 官方：Index Condition Pushdown](https://dev.mysql.com/doc/refman/8.4/en/index-condition-pushdown-optimization.html)

### 8.3 ICP 与覆盖索引的关系

如果查询已经被索引覆盖，就不需要读取完整行；而 ICP 的核心目标是避免不必要的完整行读取。MySQL 官方也说明，显示 `Using index condition` 时不会同时以 `Using index` 表示覆盖，因为该计划仍然需要读取完整行。

分析执行计划时不要只背 `Extra` 文案，应说清本质：

```text
ICP：先在二级索引中过滤，减少回表
覆盖索引：完全不回表
```

## 9. Index Merge 与 Multi-Range Read

### 9.1 Index Merge

如果只有两个单列索引：

```sql
INDEX idx_a(a),
INDEX idx_b(b)
```

查询：

```sql
WHERE a = 1 AND b = 2
```

优化器可能分别扫描两个索引，然后对 Row ID／主键结果做交集；`OR` 条件也可能做并集。这叫 Index Merge。

```text
idx_a result
INTERSECT / UNION
idx_b result
→ rows
```

它是可选的成本优化，不等于两个单列索引总能代替 `(a,b)` 联合索引。联合索引通常可以一次直接定位更窄范围，还可能覆盖查询或提供排序。[MySQL 官方：Index Merge](https://dev.mysql.com/doc/refman/8.0/en/index-merge-optimization.html)

### 9.2 Multi-Range Read

二级索引得到的主键顺序可能非常随机，直接逐条回表会产生随机 I/O。MRR 的基本思路是先收集一批主键／Row ID，按聚簇索引顺序组织后批量读取，改善局部性。

```text
secondary index scan
→ collect primary keys
→ sort/batch by primary-key order
→ clustered-index reads
```

它不会消除回表，但可能降低随机回表的成本。

## 10. 联合索引与排序、分组

索引不仅用于 `WHERE`，也可以提供有序输出。例如 `(a,b,c)` 可以天然支持：

```sql
ORDER BY a, b, c
ORDER BY a DESC, b DESC, c DESC
```

如果前导列被固定：

```sql
WHERE a = 1
ORDER BY b, c
```

也可以利用索引中 `a=1` 区间内的 `(b,c)` 顺序。

但下面情况通常无法直接复用完整顺序：

- 跳过未固定的前导列；
- 排序列顺序与索引不兼容；
- 不同列方向与索引方向不匹配；
- 在前面的范围跨越多个值后，又要求后续列形成全局顺序；
- 多表 Join 后输出顺序不再来自单一索引。

`Using filesort` 表示 MySQL 需要额外排序算法，不代表一定写了磁盘文件；是否落盘还取决于数据量、内存和执行方式。

## 11. 怎样设计联合索引

### 11.1 从查询模式出发

不要孤立地问“哪个字段选择性最高”，而应收集：

```text
高频 WHERE 条件
Join 条件
ORDER BY / GROUP BY
返回列
LIMIT
查询频率与延迟目标
写入和更新比例
```

然后设计一组能服务多个关键查询的最小索引集合。

### 11.2 一个实用但非绝对的顺序

常见思路：

1. 业务上必须隔离且几乎总出现的等值列，如 `tenant_id`；
2. 高频等值／`IN` 列；
3. 范围列；
4. 与主要排序相匹配的列；
5. 少量需要用于覆盖的返回列。

但“等值在前、范围在后”不是机械定律。例如一个几乎无过滤能力的等值列，不一定比极高选择性的范围列更值得放前面；还要结合排序、分组、覆盖和其他查询共同判断。

### 11.3 避免冗余前缀索引

如果已有：

```sql
INDEX idx_abc(a,b,c)
```

通常不需要再建：

```sql
INDEX idx_a(a)
INDEX idx_ab(a,b)
```

因为它们是联合索引的最左前缀。但如果短索引显著更小、热点查询只需要 `a`、缓存收益明显，保留它也可能有价值，需要以执行计划和压测验证。

### 11.4 不要为了覆盖把索引无限加宽

宽索引会带来：

- 更大的磁盘和 Buffer Pool 占用；
- 更低的页扇出和更多页访问；
- 更高的 Insert／Update／Delete 成本；
- 更频繁的页分裂；
- 更长的在线建索引时间。

覆盖索引只应服务重要且稳定的查询，而不是把 `SELECT *` 的所有列都塞进索引。

## 12. 常见“索引失效”说法的校正

| 常见说法 | 更准确的理解 |
| --- | --- |
| `WHERE` 条件顺序不同导致索引失效 | 条件书写顺序通常不决定索引使用，索引 Key 顺序才决定可用前缀 |
| 联合索引遇到范围，后面列完全没用 | 后续列通常不再缩小连续 Range，但仍可能用于 ICP、覆盖和其他优化 |
| `b=2` 完全不能使用 `(a,b,c)` | 不能做普通最左前缀 Lookup，但可能全索引扫描或在严格条件下 Skip Scan |
| `IS NULL` 一定不能走索引 | B+Tree 可以索引 `NULL`；是否选择由成本和数据分布决定 |
| `!=`／`NOT IN` 一定不走索引 | 可以形成范围，但若命中比例高，优化器可能认为扫描更便宜 |
| `OR` 一定导致全表扫描 | 如果各分支可索引，可能使用 Index Merge；仍要看成本 |
| 低基数字段绝对不能建索引 | 单独过滤价值常较低，但可作为联合索引前缀、覆盖、排序或 Bitmap 类场景的一部分 |
| `Using index` 表示用了索引 | 它通常表示覆盖；实际选择的索引看 `key` |
| `type=index` 表示高效点查 | 它通常表示全索引扫描，只是扫描索引而非整行 |

### 12.1 真正常见的不利写法

- 对索引列套普通函数：`DATE(created_at)=...`；
- 字符串与数字发生不合适的隐式类型转换；
- `LIKE '%keyword'` 前导通配符无法形成普通 B+Tree 前缀范围；
- 联合索引缺少最左前缀；
- 过滤结果占表中大多数行，回表成本高于扫描；
- 统计信息陈旧导致成本估计错误。

解决思路不只是“强制索引”，还包括改写为范围条件、统一类型、增加合适联合索引、使用生成列／函数索引、全文索引，或更新统计信息。

## 13. 如何看 EXPLAIN

### 13.1 关键字段

| 字段 | 重点看什么 |
| --- | --- |
| `type` | 访问方式，例如 `const`、`eq_ref`、`ref`、`range`、`index`、`ALL` |
| `possible_keys` | 优化器认为可能使用的索引，不代表最终选择 |
| `key` | 最终选择的索引 |
| `key_len` | 访问时使用的 Key 长度，可辅助判断用了哪些 Key Part |
| `ref` | 用什么值或列与索引比较 |
| `rows` | 估计读取行数，不是实际值 |
| `filtered` | 估计有多少比例通过剩余过滤 |
| `Extra` | 覆盖、ICP、排序、临时表等附加信息 |

大体上，单表访问方式从精确到宽泛可以理解为：

```text
const / system
→ eq_ref
→ ref
→ range
→ index
→ ALL
```

但不能脱离 `rows`、回表次数和总成本机械排序。扫描极小表的 `ALL` 可能比走多个随机索引页更快。

### 13.2 常见 Extra

| Extra | 含义 |
| --- | --- |
| `Using index` | 覆盖索引，不需要读取表中额外列 |
| `Using index condition` | 使用 ICP，在索引层过滤后再回表 |
| `Using where` | Server／执行层仍需应用过滤条件 |
| `Using filesort` | 需要额外排序，不等于必然落盘 |
| `Using temporary` | 使用内部临时表完成部分执行 |
| `Using index for skip scan` | 使用 Skip Scan |

### 13.3 EXPLAIN ANALYZE

普通 `EXPLAIN` 只展示优化器估计。MySQL 8.4 的 `EXPLAIN ANALYZE` 会实际执行语句，并输出：

- Estimated Cost／Rows；
- Actual Time；
- Actual Rows；
- Loops。

重点检查：

```text
estimated rows 与 actual rows 是否差异巨大
→ 如果差异大，可能是统计信息、数据倾斜或条件相关性问题

某个 iterator 的 loops 是否过多
→ 可能是 Join 驱动表或访问路径选择不佳

第一行时间和总时间差异
→ 可帮助区分首行延迟与完整扫描成本
```

注意 `EXPLAIN ANALYZE` 会真正执行 SQL，不应在不清楚副作用或生产开销时随意使用。[MySQL 官方：EXPLAIN ANALYZE](https://dev.mysql.com/doc/refman/8.4/en/explain.html)

## 14. 建索引也有生产成本

索引会增加：

- Insert 时的多树更新和页分裂；
- Update 索引列时的删除加插入；
- Delete 的索引清理；
- Redo／Undo 和 Buffer Pool 压力；
- 备份、复制和恢复数据量；
- DDL 构建时的 CPU、I/O、临时空间和元数据锁风险。

InnoDB 对许多二级索引操作支持 Online DDL，但“Online”不等于零影响。仍要确认：

```text
ALGORITHM
LOCK
是否重建表
临时空间峰值
DDL 日志空间
主从复制延迟
回滚时间
```

生产变更前，可以先用 Invisible Index 验证“隐藏某索引”对计划的影响，再决定删除；新索引也应结合真实查询、慢日志和 `EXPLAIN ANALYZE` 验证，而不是凭经验添加。

## 15. 高频概念辨析与核心速查

### 15.1 六个最易绝对化的表述辨析

1. **“非叶子页只存 `(a, b, c)`”过于绝对**：严谨表述是内部页保存**导航分隔键与子页指针**，不必对物理页内部字段布局做无依据简化。
2. **“缺少最左列 `b = 2` 一定导致索引完全失效”过于绝对**：它确实无法做普通最左前缀 Range Lookup，但优化器仍可能选择全二级索引扫描（`type = index`），MySQL 8.4 在前缀列基数极低时还可能触发 **Index Skip Scan**。
3. **ICP（索引条件下推）减少的是回表次数，而不是索引扫描范围**：例如 `INDEX(a, b, c)` 执行 `a = 1 AND c = 3` 时，`a = 1` 决定索引扫描区间，ICP 只是把 `c = 3` 的过滤下推到存储引擎二级索引层，跳过不满足条件的回表。
4. **覆盖索引不等于“必然很快”**：它消除了随机回表，但如果索引扫描本身命中数十万行，整体耗时依然可能很高。
5. **`Using index` 与 `Using index condition` 不是快慢排名**：二者描述的是不同执行路径（前者完全不回表，后者索引过滤后仍需回表），最终优劣必须结合 `rows`、实际 I/O 与 `EXPLAIN ANALYZE` 判断。
6. **不要为了覆盖 `SELECT *` 无限扩宽索引**：过宽的二级索引会显著降低单页扇出、拉高 B+Tree 高度，并放大写入与缓冲池成本。

### 15.2 核心问题速查

- **联合索引 `(a, b, c)` 究竟有几棵树？** 只有**一棵** B+Tree，叶子记录按 `(a, b, c, 主键)` 复合元组字典序排列：`b` 仅在 `a` 相等的区间内有序，`c` 仅在 `(a, b)` 相等的区间内有序，这是最左前缀原则的物理根源。
- **覆盖索引和 ICP 的本质区别？** 当查询所需列全部包含在二级索引（含末尾附带的主键）中时走覆盖索引（`Using index`，零回表）；当仍需读取索引外的列但过滤条件里的列在索引内时，走 ICP（`Using index condition`，减少无效回表）。
- **如何确定联合索引列顺序？** 从真实核心查询集合出发，综合高频等值条件、租户隔离键、范围条件、排序分组与覆盖需求，而不是机械套用“按区分度从高到低”；落库前用真实数据分布与 `EXPLAIN ANALYZE` 验证扫描行数与回表代价。
- **为什么优化器有时放弃已有索引？** 索引定位并非零成本：当过滤选择率较高时，大量二级索引随机回表的 I/O 代价往往高于直接顺序扫描聚簇索引，优化器会基于成本估算选择全表扫描。

## 16. 自测题

对 `INDEX idx_abc(a,b,c)`，先判断 Access、Filter、Cover、Order，再用 `EXPLAIN` 验证：

1. `SELECT * FROM t WHERE a=1 AND b=2 AND c>3;`
2. `SELECT c FROM t WHERE a=1 AND c=3;`
3. `SELECT * FROM t WHERE b=2;`
4. `SELECT * FROM t WHERE a>1 AND b=2;`
5. `SELECT b,c FROM t WHERE a=1 ORDER BY b,c LIMIT 20;`
6. `SELECT * FROM t WHERE a IN (1,2) ORDER BY b,c;`
7. `SELECT a,b,COUNT(*) FROM t GROUP BY a,b;`

回答时不要只写“走／不走索引”，而要指出：

```text
使用哪个索引
用哪些 Key Part 确定扫描范围
剩余条件在哪里过滤
是否回表
是否额外排序
大约扫描多少行
```

## 参考资料

- [MySQL 8.4 Reference Manual: Clustered and Secondary Indexes](https://dev.mysql.com/doc/refman/8.4/en/innodb-index-types.html)
- [MySQL 8.4 Reference Manual: Multiple-Column Indexes](https://dev.mysql.com/doc/refman/8.4/en/multiple-column-indexes.html)
- [MySQL 8.4 Reference Manual: Range Optimization and Skip Scan](https://dev.mysql.com/doc/refman/8.4/en/range-optimization.html)
- [MySQL 8.4 Reference Manual: Index Condition Pushdown](https://dev.mysql.com/doc/refman/8.4/en/index-condition-pushdown-optimization.html)
- [MySQL 8.4 Reference Manual: Optimizing InnoDB Queries](https://dev.mysql.com/doc/refman/8.4/en/optimizing-innodb-queries.html)
- [MySQL 8.4 Reference Manual: EXPLAIN](https://dev.mysql.com/doc/refman/8.4/en/explain.html)
- [MySQL 8.4 Reference Manual: Optimization and Indexes](https://dev.mysql.com/doc/refman/8.4/en/optimization-indexes.html)

