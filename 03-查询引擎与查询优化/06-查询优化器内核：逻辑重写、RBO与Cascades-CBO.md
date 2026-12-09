# 06 查询优化器内核：逻辑重写、RBO 与 Cascades CBO

> [返回模块总览](./README.md) · [上一篇：核心物理算子与通信](./05-核心物理算子与通信：Hash-Join、聚合与Shuffle.md) · [下一篇：基数估计、代价模型与自适应执行（AQE）](./07-基数估计、代价模型与自适应执行（AQE）.md)

前两章我们把单核执行、多核并行和 Hash Join / Shuffle 算子打磨到了硬件极限。可现实中，哪怕引擎跑得像法拉利一样快，**同一条 SQL 换个执行顺序，耗时依然可能相差一万倍，甚至一脚油门冲进集群 OOM**。

为什么？因为 SQL 是一门“只说要什么、不说怎么做”的声明式语言。用户只管写 `JOIN` 和 `WHERE`，至于先过滤还是先关联、十张表谁先连谁、用 Hash Join 还是 Sort-Merge Join、在集群里走 Broadcast 还是 Hash Shuffle，全由数据库里公认**最难写、也最容易藏暗坑的模块——查询优化器（Query Optimizer）**来拍板。

这一章我们沿着四个环环相扣的问题，把现代查询优化器的内核拆开看透：从不看数据也能白嫖的 **RBO 逻辑重写**，一路讲到 **System R 动态规划**、**Cascades 自顶向下框架**，以及破解超多表外连接的 **DPhyp 超图枚举**。

---

## 6.1 从一条 SQL 文本到“计划树”：优化器到底在优化什么？

### 6.1.1 先立住地基：SQL 文本如何经 6 步编译变成一棵 9 层算子计划树？

在聊“谓词下推”和“上百亿种连接顺序”之前，很多初学者脑子里有一个很朴素的疑问：**“SQL 明明只是一段以 `SELECT` 开头的英文字符串，数据库到底要经过哪些步骤，按什么顺序把它规划成一棵算子树？”**

一条 SQL 走进执行引擎前，会依次穿过 **6 道前端编译管线**：
1. **Lexer（词法分析）**：把纯文本切成 Token 流（关键字 `SELECT`、标识符 `orders`、常量 `'PAID'`、运算符 `=`）。
2. **Parser（语法分析）→ AST**：按 SQL 文法把 Token 流拼成抽象语法树（`SelectStmt`、`JoinClause`、`WhereExpr`），只检查语法拼写，此时还不知道 `orders` 表存不存在。
3. **Binder / Analyzer（语义绑定）→ Bound AST**：查询系统元数据目录（Catalog），校验库表和列是否存在、把列名绑定成具体列 ID 与数据类型（`DECIMAL`）、展开 `SELECT *` 与视图，同时完成库表/列权限校验。
4. **Planner（逻辑计划生成）→ 初始逻辑计划树**：把绑定后的 AST 翻译成一棵**自底向上流动的关系代数算子树**——此时只描述“做什么”（如 `LogicalJoin`、`LogicalAggregate`），还不关心底层具体算法。
5. **Optimizer（RBO + CBO 优化）→ 最优物理计划树**：先由 RBO 做谓词下推、列裁剪、`Sort + Limit → TopN` 融合等等价瘦身，再由 CBO 结合统计信息敲定连接顺序、物理算子算法（Hash / Merge / Index NLJ）与分布式通信拓扑。
6. **Scheduler / Fragmenter（切段调度）**：分布式 MPP 引擎以 `Exchange` 为边界将物理树切分成多个可跨机并发的 **Fragment（Stage）**，单机执行器再以 Pipeline Breaker 切成 **Pipeline** 送入多核线程池执行。

![一条 SQL 的完整生命周期：6 步前端编译管线与 9 层算子规划树](../assets/diagrams/sql-to-physical-plan-pipeline.svg)

**最容易踩坑的认知反差：SQL 书写顺序 ≠ Planner 建树顺序！**  
SQL 语法规定把 `SELECT` 写在最前面，但数据流必须**从最底层的表扫描自底向上逐层加工**。拿一条覆盖几乎全部子句的“全家桶” SQL 举例：

```sql
SELECT DISTINCT u.city, SUM(o.amount) AS gmv,
       RANK() OVER (ORDER BY SUM(o.amount) DESC) AS rk
FROM orders o
JOIN users u ON o.user_id = u.id
WHERE o.status = 'PAID'
GROUP BY u.city
HAVING SUM(o.amount) > 10000
ORDER BY gmv DESC
LIMIT 10;
```

Planner 按严格的数据依赖顺序，自底向上依次规划出 9 层核心算子；进入优化阶段后，每层又会落地为具体的物理算子：

| 规划顺序（自底向上） | 对应 SQL 子句 | 初始逻辑算子 | 优化后常见物理算子与关键变身 |
| --- | --- | --- | --- |
| **1. 读表** | `FROM` | `LogicalScan` | `SeqScan` / `IndexScan` / `ColumnarScan`（承接下推后的谓词、列裁剪、ZoneMap 与 Runtime Filter） |
| **2. 关联** | `JOIN ... ON` | `LogicalJoin` | `HashJoin` / `SortMergeJoin` / `IndexNLJ`（分布式下前置 `Broadcast / Hash / Bucket Exchange`） |
| **3. 行过滤** | `WHERE` | `LogicalFilter` | RBO 尽可能下推到 `Scan` 内部甚至存储层（`PREWHERE` / 索引范围）；无法下推的留在 Join 上方 |
| **4. 分组聚合** | `GROUP BY` + 聚合函数 | `LogicalAggregate` | `Local HashAgg → Exchange → Global HashAgg`（已有序时切 `StreamAgg`；高基数升级 `Two-Level + Spill`） |
| **5. 组后过滤** | `HAVING` | `LogicalFilter` | 留在 `Aggregate` 上方过滤分组统计值（除非过滤条件仅涉及分组键，否则**严禁**下推到聚合前） |
| **6. 窗口计算** | `OVER (PARTITION BY ... ORDER BY ...)` | `LogicalWindow` | 常由 Enforcer 自动插入 `Exchange(PARTITION BY) + Sort(ORDER BY)`，再流式滑窗计算 |
| **7. 投影计算** | `SELECT` 列表达式与别名 | `LogicalProject` | 向量化表达式求值（算术、函数、类型强转）；纯列重命名常被融合消除 |
| **8. 去重** | `DISTINCT` | `LogicalDistinct` | 底层常直接复用无聚合函数的 `HashAgg` 或 `Sort + Unique` 实现 |
| **9. 排序与截断** | `ORDER BY` + `LIMIT` | `LogicalSort` + `LogicalLimit` | **经典合并为 `TopN` 堆排序算子**（只维护大小为 $K$ 的堆，避免全量排序；分布式走 `Local TopN → Gather → Global TopN`） |

> **瞬间解惑一个经典 SQL 报错**：为什么 `WHERE gmv > 10000` 会报错找不到列 `gmv`，而 `ORDER BY gmv DESC` 却完全合法？看上面这张自底向上的算子阶梯就秒懂了——`WHERE`（第 3 层）在 `SELECT` 投影（第 7 层）**之前**执行，当时别名 `gmv` 压根还没算出来；而 `ORDER BY`（第 9 层）排在 `SELECT` 之后，当然可以直接引用！

看懂初始逻辑树与优化后物理树的对照，整章的脉络也就一清二楚了：**查询优化器干的活，就是把左边这棵照字面直译的“笨拙逻辑树”，一步步变形、瘦身、合并并落地成右边这棵飞快且省资源的“最优物理树”！**

### 6.1.2 同样一条 SQL，为什么换个执行顺序速度能差一万倍？

想象你在手机导航里输了 **10 个途经点**，让它规划一条总耗时最短的路线。每多加一个点，排列组合就翻着跟头往上飙——数据库做多表连接（Join Ordering）面临的是完全一样、甚至更残酷的 **NP-Hard 搜索空间爆炸**。

哪怕先不管索引、物理 Join 算法和网络通信，光看 $N$ 张表“谁先和谁连”的逻辑形状，就有两种常见树形：

- **左深树（Left-Deep Tree）**：像串糖葫芦一样，每次只往当前结果右边串一张新表，共有 $N!$ 种排法。当 $N = 10$ 时：
  $$10! = 3{,}628{,}800 \approx 362\text{ 万种}$$
- **稠密树（Bushy Tree）**：允许先两两配对、再把两个中间结果合并，比如 `(A ⋈ B) ⋈ (C ⋈ D)`，总形态数等于卡特兰数 $C_{N-1}$ 乘以叶子排列数 $N!$，即 $\frac{(2N-2)!}{(N-1)!}$。当 $N = 10$ 时：
  $$C_9 \times 10! = 4{,}862 \times 3{,}628{,}800 \approx 1.76 \times 10^{10}\text{（超过 176 亿种！）}$$

| 关联表数 $N$ | 左深树数量 $N!$ | 稠密树数量 $\frac{(2N-2)!}{(N-1)!}$ | 叠加物理算子与分布式通信后的工程现实 |
| --- | --- | --- | --- |
| $N = 3$ | $6$ | $12$ | 眨眼间就能穷举完所有等价计划 |
| $N = 6$ | $720$ | $30{,}240$ | 靠动态规划或 Memo 压缩可毫秒级求解 |
| $N = 10$ | $3.62 \times 10^6$ | $1.76 \times 10^{10}$ | 暴力枚举彻底没戏，必须靠等价类压缩与剪枝 |
| $N = 15$ | $1.30 \times 10^{12}$ | $2.13 \times 10^{17}$ | 必须配合超图枚举、启发式或分层搜索兜底 |

而且这还只是“逻辑骨架”！真实选路时，每个节点还要再乘上：每张表的扫描方式（全表扫、二级索引、物化视图）、每个连接的物理算法（Hash / Sort-Merge / Nested Loop Join）与 Build/Probe 方向，以及分布式 MPP 下的 **Exchange 通信策略**（Broadcast / Hash Shuffle / Bucket Shuffle / Colocate）。

面对百亿级的路线图，现代优化器像经验老到的导航系统一样，把工作拆成**两道接力工序**：

1. **先用常识砍掉明显绕远的烂路——RBO（Rule-Based Optimization，基于规则的逻辑重写）**：不看路况数据，单凭数学恒等式就能确定“这么改一定更好”（比如能早点扔掉的数据绝不扛到后面），零代价把查询瘦身。
2. **再按实时路况算耗时挑最优解——CBO（Cost-Based Optimization，基于代价的搜索优化）**：对真正有得有失的权衡（先连哪两张表、选广播还是 Shuffle），在等价空间里结合行数估算与代价模型，挑出总开销最低的物理计划。

---

## 6.2 不用看数据也一定更快的“免费午餐”：RBO 逻辑重写

RBO 干的都是**“闭着眼睛改也稳赚不赔”**的买卖——它不依赖表有多少行，只靠关系代数恒等式就能瞬间省下数量级的计算量。下面用 4 个最核心的 SQL 改写，看看这顿“免费午餐”是怎么吃到的，以及哪里藏着一不小心就改错结果的暗坑。

### 6.2.1 谓词下推（Predicate Pushdown）与 `LEFT JOIN` 下推禁区

道理极其朴素：**把过滤条件尽量往最底层的 `Scan` 算子推**。脏数据在读盘那一刻就扔掉，压根不用进 `Join`、`Agg` 或跨网络 `Shuffle`，还能顺手激活索引和列存 ZoneMap 裁剪。

遇到 `INNER JOIN` 时，单表过滤条件闭着眼睛就能往下推；可一旦遇上 **`LEFT JOIN`**，条件写在 `ON` 里还是 `WHERE` 里，语义差之千里，推错了直接算错业务数据！看这三个经典场景：

```sql
-- 场景 A（可以先降级再下推）：WHERE 过滤右表的非 NULL 值
SELECT o.id, p.amount
FROM orders o
LEFT JOIN payments p ON o.id = p.order_id
WHERE p.status = 'SUCCESS';
```

- **合法且超赚（Outer-to-Inner Join 消除）**：在 `LEFT JOIN` 里，没匹配上支付记录的订单，其 `p.status` 全是 `NULL`，铁定过不了 `WHERE p.status = 'SUCCESS'`。优化器识别出这是 **NULL-Rejecting（拒绝空值）** 谓词，于是先把 `LEFT JOIN` 降级成 `INNER JOIN`，再放心地把 `p.status = 'SUCCESS'` 推到 `payments` 扫描层！
- **绝对禁区 1（`ON` 里过滤左表保留侧）**：
  ```sql
  SELECT o.id, p.amount
  FROM orders o
  LEFT JOIN payments p ON o.id = p.order_id AND o.region = 'CN';
  ```
  注意 `o.region = 'CN'` 写在 `ON` 里！按 SQL 语义，非中国区的订单**照样必须留着**（只是右表 `p` 补 `NULL`）。如果优化器傻乎乎把它推到 `orders` 扫描层，非中国区订单直接凭空消失，**结果集就错了**！只有写在 `WHERE o.region = 'CN'` 时才能下推。
- **绝对禁区 2（`WHERE` 检测右表 `IS NULL`）**：
  ```sql
  SELECT o.id
  FROM orders o
  LEFT JOIN payments p ON o.id = p.order_id
  WHERE p.order_id IS NULL;
  ```
  这句想找的是“还没支付的订单”，绝不能推到 `payments` 表；正确的改写方向是整体识别成 **Left Anti-Join**。

优化器内核用下面这张 **5 场景裁决表** 死守外连接语义红线：

| 谓词所处位置 | 涉及表侧（以 `L LEFT JOIN R` 为例） | 能否直接下推到叶子 `Scan` | 优化器正确做法 |
| --- | --- | --- | --- |
| `WHERE` 子句 | 仅涉及保留侧 `L` | **可以** | 直接下推到 `L` 的 `Scan` 算子 |
| `WHERE` 子句 | 涉及非保留侧 `R` 且拒绝 `NULL` | **先转换再下推** | 先将 `LEFT JOIN` 降级为 `INNER JOIN`，再下推至 `R` |
| `WHERE` 子句 | 涉及 `R` 且允许 `NULL`（如 `R.k IS NULL`） | **严禁下推** | 留在连接上方，或改写为 `Left Anti-Join` |
| `ON` 子句 | 仅涉及非保留侧 `R` | **可以** | 安全下推至 `R`（过滤不匹配的右行不影响左表保留） |
| `ON` 子句 | 仅涉及保留侧 `L` | **严禁下推** | 必须留在 `Join` 匹配条件中，否则会错误丢失左表行 |

### 6.2.2 列裁剪（Projection Pruning）：宽表里只拿用得上的几列

数仓宽表动辄 200～500 列，业务 SQL 往往随手在内层写了个 `SELECT *`，其实最后只用得上三四列：

```sql
SELECT u.city, SUM(o.amount)
FROM (SELECT * FROM orders WHERE dt = '2026-06-01') o
JOIN users u ON o.user_id = u.id
GROUP BY u.city;
```

优化器自顶向下算一笔“需求账”：最终输出只要 `u.city` 和 `o.amount`，连接需要 `o.user_id` 和 `u.id`，过滤需要 `o.dt`——其余几百列全程无人问津！列裁剪直接把内层 `SELECT *` 瘦身成只读 `(user_id, amount, dt)` 三列。在 Parquet / ORC / Doris / StarRocks 等列存引擎上，这一招就能凭空砍掉 **95% 以上** 的磁盘读取与解压开销。

### 6.2.3 常量折叠与等值谓词传递：把一张表的福利传给另一张表

```sql
-- 改写前：只过滤了 a.id，巨型明细表 order_items 看似只能全表扫
SELECT a.id, b.total
FROM orders a
JOIN order_items b ON a.id = b.order_id
WHERE a.id = 10000 + 24;

-- 改写后：常量折叠 + 等值闭包推导，两张表双双走点查！
SELECT a.id, b.total
FROM orders a
JOIN order_items b ON a.id = b.order_id
WHERE a.id = 10024 AND b.order_id = 10024;
```

优化器先通过 **常量折叠（Constant Folding）** 算出 `10000 + 24 = 10024`，再把相等关系收进同一个 **等值类（Equivalence Class）** `{a.id, b.order_id, 10024}`，顺理成章推导出隐含条件 `b.order_id = 10024`。原本要全表扫描的巨型 `order_items` 表，瞬间就能命中 `order_id` 索引或分桶裁剪。

### 6.2.4 相关子查询去关联：把卡死的 $O(N^2)$ 救成线性 $O(N)$

业务分析师特别爱写 **相关子查询（Correlated Subquery）**——内层查询引用了外层的列。如果照字面直译执行，外层每扫一行就要把内层重跑一遍，面对百万行大表直接退化成 $O(|U| \cdot |O|)$ 的死循环级灾难。

对于常见的 `EXISTS` / `NOT EXISTS`，RBO 直接将其改写为可并行哈希执行的 **Left Semi-Join** 或 **Left Anti-Join**（无 `NULL` 陷阱的 `NOT IN` 同理）：

```sql
-- 改写前：外层每扫一个用户，都要进 orders 查一遍
SELECT u.id, u.name
FROM users u
WHERE EXISTS (
    SELECT 1 FROM orders o
    WHERE o.user_id = u.id AND o.amount > 1000
);

-- 改写后：去关联为 Left Semi-Join（直接走并行 Hash Semi-Join）
SELECT u.id, u.name
FROM users u
LEFT SEMI JOIN (
    SELECT user_id FROM orders WHERE amount > 1000
) o ON u.id = o.user_id;
```

更棘手的是带相关聚合（如 `WHERE o.amount > (SELECT AVG(...) WHERE o2.user_id = o.user_id)`）甚至藏在 `OR` 条件里的子查询。对此，Thomas Neumann 与 Alfons Kemper 在 BTW 2015 提出了通用的 **任意相关子查询去关联算法（Unnesting Arbitrary Queries）**，如今已成为 HyPer、DuckDB、StarRocks 与 Apache Doris Nereids 的标配：

1. 先把所有相关子查询统一包成带相关参数的 **Dependent Join（依赖连接）**；
2. 用一组代数下推规则，把外层去重后的相关键集合（Domain）一路压穿内层的 `Filter`、`Project`、`Aggregation`、`Join` 和 `Union`，把“每行重算一次聚合”彻底变成“先按相关键做一次批量 `GROUP BY`，再做一次常规 `Hash Join`”；
3. 遇到藏在 `OR` 里的 `EXISTS / IN`，引入 **Mark Join**（不直接过滤外表行，而是追加一列布尔标记 `mark_col` 交给上层 `Filter` 统一判断），100% 保真且彻底告别嵌套循环。

```sql
-- 改写前：每扫一条订单，就重算一次该用户的历史均价——O(|O|^2) 灾难
SELECT o.id, o.user_id, o.amount
FROM orders o
WHERE o.amount > (
    SELECT AVG(o2.amount) FROM orders o2 WHERE o2.user_id = o.user_id
);

-- 改写后（Dependent Join 下推聚合）：一遍 Hash Agg + 一遍 Hash Join——线性 O(|O|)！
SELECT o.id, o.user_id, o.amount
FROM orders o
JOIN (
    SELECT user_id, AVG(amount) AS avg_amt FROM orders GROUP BY user_id
) t ON o.user_id = t.user_id
WHERE o.amount > t.avg_amt;
```

这一招把复杂度从 $O(|O|^2)$ 压到线性可并行的 $O(|O|)$，正是现代分析引擎能否丝滑跑通 TPC-H Q2、Q17、Q20、Q21 等高难度子查询的分水岭。

---

## 6.3 规则不够用了，怎么在亿万种计划里大海捞针？System R vs Cascades CBO

吃完 RBO 这顿免费午餐，剩下的全是有得有失的硬仗：先连哪两张表？选 Hash Join 还是 Merge Join？在集群里走广播还是 Shuffle？这些全看数据规模与分布，必须进入 **CBO（基于代价的搜索）**。

数据库发展四十多年，最终沉淀出两条最具统治力的 CBO 搜索路线：**System R 自底向上动态规划**，以及 **Cascades 自顶向下框架**。

### 6.3.1 自底向上填成绩单：System R 动态规划（PostgreSQL 路线）

1979 年 IBM System R 提出的思路非常像**自底向上填成绩单**（PostgreSQL 沿用至今）：

1. **Level 1（单表摸底）**：分别给每张表 $\{A\}, \{B\}, \{C\}$ 算一遍 `SeqScan`、`IndexScan`、`BitmapScan` 的代价，留下最便宜的；
2. **Level 2（两两配对）**：只拿 Level 1 的胜出者拼出 $\{A, B\}, \{B, C\}, \{A, C\}$，比完 Hash / Merge / Nested Loop Join 代价后再淘汰输家；
3. **Level $N$（最终收敛）**：一层层往上合并，直到拿到全表集合的最低代价计划。

这里藏着一个非常经典的巧思——**Interesting Orders（有趣排序）**。填 Level 1 成绩单时，**绝不能只留“分数最低的那一个”**！假设查表 $A$，全表扫只要 100 块（无序），按 `A.id` 走索引扫要 130 块（天然有序）。看起来 130 贵了点，可如果下游正好要 `Merge Join ON A.id = B.id` 或 `ORDER BY A.id`，这个“自带排序的 130 块方案”能省掉后面几百块的 `Sort` 算子！

看一条具体查询 `SELECT * FROM A JOIN B ON A.id = B.id ORDER BY A.id` 的填表过程：

| DP 阶段 | 表子集 | 物理属性维度（排序状态） | 保留的局部最优计划与估算代价 | 被剪枝的淘汰计划 |
| --- | --- | --- | --- | --- |
| **Level 1** | $\{A\}$ | 无序（Any） | `SeqScan(A)`（代价 100） | 无 |
| **Level 1** | $\{A\}$ | 有序 `A.id`（Interesting） | `IndexScan(A, id)`（代价 130，**必须保留！**） | `SeqScan(A) + Sort`（代价 350） |
| **Level 1** | $\{B\}$ | 无序 / 有序 `B.id` | `SeqScan(B)`（代价 200）；`IndexScan(B, id)`（代价 240） | `SeqScan(B) + Sort`（代价 620） |
| **Level 2** | $\{A, B\}$ | 无序（Any） | `HashJoin(SeqScan(A), SeqScan(B))`（代价 380） | `NestedLoopJoin`（代价 4,200） |
| **Level 2** | $\{A, B\}$ | 有序 `A.id` | `MergeJoin(IdxScan(A), IdxScan(B))`（代价 **410**） | `HashJoin + Sort`（代价 380 + 280 = 660） |

结果一目了然：`MergeJoin`（总代价 **410**）稳赢“先 `HashJoin` 再 `Sort`”（总代价 **660**）。当初要是只按单表最低价把 130 的 `IndexScan(A)` 提前毙掉，全局最优解就彻底没了。

**那 System R 的痛点在哪？** 它把“连表顺序枚举”写死在了主循环里。一旦现代数据库想往里塞新能力——比如把 `GROUP BY` 下推到 `JOIN` 下面、自动改写物化视图、或者在分布式集群里自由组合多阶段 `Exchange`——这些规则很难融入同一套 DP 主循环，只能外挂成独立阶段，很容易错失全局最优。

### 6.3.2 乐高等价抽屉 + 压缩图纸目录：Cascades 自顶向下框架

为了把所有逻辑改写、物理实现和分布约束统一装进同一套发动机，Goetz Graefe 在 Volcano（1993）基础上提出了 **Cascades 框架（1995）**——它如今是 **SQL Server、Apache Calcite、CockroachDB、StarRocks 与 Apache Doris Nereids** 的共同心脏。

别被论文里的五个术语吓到，把 Cascades 想象成一家**乐高积木工坊**：

1. **Group（乐高等价抽屉）**：语义完全等价的方案，全塞进同一个抽屉里（比如 `A ⋈ B` 和 `B ⋈ A` 输出的行一模一样，都归 `G3` 抽屉）。同一个抽屉共享相同的 **逻辑属性（Logical Properties）**：输出列 Schema、估算行数（Cardinality）与列统计信息。
2. **GroupExpression（抽屉里的拼装卡片）**：抽屉里放的每一张具体算子卡片，**不直接画死子树的样子，只写“去哪个抽屉拿组件”**（比如 `LogicalJoin(G3, G2)`）。
3. **Memo（整面压缩图纸墙）**：由所有 `Group` 抽屉拼成的有向无环图（DAG）。靠“卡片只指抽屉号”这层间接引用，几千上万种完整执行树瞬间被压缩进寥寥几个抽屉里！
4. **Transformation Rule vs Implementation Rule**：
   - **逻辑变换规则（Logical $\to$ Logical）**：在同抽屉内衍生等价玩法，如连接交换律（$A \bowtie B \to B \bowtie A$）、结合律（$(A \bowtie B) \bowtie C \to A \bowtie (B \bowtie C)$）、聚合下推；
   - **物理实现规则（Logical $\to$ Physical）**：把逻辑算子落地成真干活的物理算子，如 `LogicalJoin` $\to$ `HashJoin` / `SortMergeJoin` / `NestedLoopJoin`。
5. **Enforcer（物理属性强加器）**：这是 Cascades 最优雅的发明！父节点找子抽屉要组件时会附带一张 **规格要求单（Required Properties）**——比如“必须按 `k` 有序 `Sort(k ASC)`”，或者 MPP 集群里的“必须按 `k` 哈希分布 `HashDist(k)` / 全量广播 `Replicated` / 汇聚单点 `Gather`”。如果子抽屉里的最便宜方案天然不达标，Cascades 会自动套上一个 **Enforcer**（要有序就强插 `Sort`，要同分布就强插 `Exchange`），然后把 `cost(天然达标方案)` 和 `cost(最便宜方案 + Enforcer)` 放到同一把尺子上公平比价！

### 6.3.3 手走一遍 3 表连接：7 个抽屉如何装下上千计划，并靠剪枝秒砍烂路

假设初始计划是 `(A ⋈ B) ⋈ C`，先装进初始 Memo（`G0`、`G1`、`G2`、`G3`、`G6`）。随着交换律和结合律不断展开，整面 **Memo 图纸墙** 长这样：

| Group ID | 抽屉代表的表集合 | 抽屉里的 GroupExpression（子节点只指抽屉号） | 共享逻辑属性（估算行数） |
| --- | --- | --- | --- |
| **G0** | $\{A\}$ | `Scan(A)`；物理：`SeqScan(A)` / `IdxScan(A)` | `Card = 10,000` |
| **G1** | $\{B\}$ | `Scan(B)`；物理：`SeqScan(B)` | `Card = 50,000` |
| **G2** | $\{C\}$ | `Scan(C)`；物理：`SeqScan(C)` | `Card = 2,000` |
| **G3** | $\{A, B\}$ | `Join(G0, G1)`、`Join(G1, G0)`；物理：`HashJoin(G0, G1)` ... | `Card = 8,000` |
| **G4** | $\{B, C\}$ | `Join(G1, G2)`、`Join(G2, G1)`；物理：`HashJoin(G1, G2)` ... | `Card = 45,000` |
| **G5** | $\{A, C\}$ | `Join(G0, G2)`、`Join(G2, G0)`；物理：`HashJoin(G0, G2)` ... | `Card = 1,500` |
| **G6（Root）** | $\{A, B, C\}$ | `Join(G3, G2)`、`Join(G2, G3)`、`Join(G0, G4)`、`Join(G5, G1)` ... | `Card = 1,200` |

看看 **G6** 里的 `Join(G3, G2)`：区区一条卡片，就已经打包了 `G3` 里所有逻辑/物理变体与 `G2` 里所有变体的笛卡尔积。原本 12 种逻辑树叠加上物理算法和 `Exchange` 能膨胀到数千棵树，在 Memo 里仅仅占了 **7 个抽屉**！

![Cascades 优化器内核：Memo 压缩图纸墙、分支定界剪枝与 Enforcer](../assets/diagrams/cascades-memo-search.svg)

接下来，Cascades 从根节点自顶向下发任务栈搜索，并靠 **分支定界剪枝（Branch-and-Bound）** 实时止损——**如果第一条路总共只要 1,200 块，另一条路刚走到一半就花了 1,350 块，哪怕后半段白送也不可能赢，当场砍掉不看！**

```mermaid
flowchart TD
    Root["OptimizeGroup(G6, Req: Gather, Bound: INF)"] --> Explore["ExploreGroup(G6): 触发交换律与结合律"]
    Explore --> Expr1["OptimizeExpr: HashJoin(G3, G2)"]
    Explore --> Expr2["OptimizeExpr: HashJoin(G0, G4)"]
    Expr1 --> Sub1["递归优化子组 G3 与 G2 + 必要 Exchange Enforcer"]
    Sub1 --> Win1["算出总成本 = 1,200 (刷新 G6 上界 Bound = 1,200)"]
    Win1 --> Check{"继续评估候选分支 Expr2: 传入新上界 Bound = 1,200"}
    Expr2 --> Check
    Check --> Sub2["先优化子组 G4 (B Join C): 局部成本已达 1,350"]
    Sub2 --> Prune{"局部累计成本 1,350 >= 上界 1,200?"}
    Prune -->|"是: 触发 Branch-and-Bound 剪枝"| Drop["立即放弃 Expr2 (不再计算 G0 与外层 Join/Enforcer)"]
    Prune -->|"否: 继续完成剩余子组"| Better["更新 Winner Cache 中的更优计划"]
```

这一刀剪得有多干脆：
1. **立好预算上限**：第一条路 `HashJoin(G3, G2)` 算完加上根节点 `Gather Exchange`，总代价 **1,200**，立刻写入 `(G6, Gather)` 的 **Winner Cache**，并把成本上界（Upper Bound）压成 `1,200`。
2. **超预算当场止损**：评估 `HashJoin(G0, G4)` 时，右子组 `G4`（`B ⋈ C` 中间结果暴涨到 45,000 行）光自己就花掉了 **1,350**，已经突破 `1,200` 上限（任何算子代价非负），Cascades **当场中止该分支**，连 `G0` 和外层 Enforcer 都省得算了。
3. **查表复用不返工**：每个抽屉按 `(RequiredProperty) -> BestPlan` 缓存最优胜者（**Winner Cache**），后续其他分支再要 `(G3, HashDist(id))` 时直接 $O(1)$ 查表拿现成的。

### 6.3.4 Cascades 搬进分布式 MPP 的两道关键护栏

把论文里的 Cascades 真正用到 StarRocks、Apache Doris Nereids、Greenplum Orca 这类 MPP 集群里，还得配上两套核心工程机制：

- **护栏一：分布式属性自动推导（Property Derivation & Enforcement）**。遇到 `HashJoin(G3, G2)` 时，它不写死网络通信方式，而是向框架提交三组候选需求让代价模型同台竞价：
  - **Hash Shuffle**：左要 `HashDist(join_key)`，右要 `HashDist(join_key)`；
  - **Broadcast**：左要 `Any`（大事实表原地不动），右要 `Replicated`（小维表广播）；
  - **Colocate / Bucket Shuffle**：先看子抽屉自带的物理分桶属性（Delivered Property），若两表同属一个 Colocate Group，**零代价直接满足，连 `Exchange` 都省了**！
  - 更妙的是，它还能跨算子做全局协同——发现底层按 `user_id` 做完 Hash Shuffle Join 后，上层 `GROUP BY user_id` 已经天然同分布，直接砍掉第二次 Shuffle！
- **护栏二：全局去重表 + 规则位图防死循环**。交换律（`A ⋈ B -> B ⋈ A`）来回触发会立刻死循环。Cascades 一边用 **Memo 全局哈希表**查重（发现两个抽屉其实等价时触发 **Group Merge** 合并），一边给每张卡片配一张 **规则触发位图（Rule-Fired Bitmap）**——交换律新生成的 `Join(G1, G0)` 直接把 `JOIN_COMMUTATIVITY` 位标 1，禁止再反手交换回去，保证搜索严格收敛。

| 对比维度 | System R（自底向上动态规划） | Cascades（自顶向下规则框架） |
| --- | --- | --- |
| **搜索驱动方式** | 从单表子集逐层合并到全表（必须算完下层所有子集） | 任务栈驱动（`OptimizeGroup → ExploreGroup → ApplyRule → OptimizeInputs`），按需展开 |
| **剪枝机制** | 同子集同排序维度只留最优，无法用全局上界提前跳过 | 支持 **Branch-and-Bound**，靠已有完整计划上界提前砍断高代价分支 |
| **物理属性处理** | 把 Interesting Orders 硬编码进 DP 表维度 | 统一抽象为 `RequiredProperty` + `Enforcer`（Sort / Exchange），天然适配 MPP 分布 |
| **代数扩展性** | 聚合下推、物化视图匹配等很难融入主 DP 循环 | 所有变换与物理实现皆为独立 Rule，高度模块化易演进 |
| **编译延迟与内存** | 小中规模连接极快、内存极省 | Memo 与规则匹配略重，超多表（$>12$ 表）常配合 DPhyp 或超时熔断 |

### 6.3.5 连表超过 10 张、还混着外连接怎么办？DPhyp 超图枚举

无论是传统自底向上 DP，还是纯靠交换律/结合律展开的 Cascades，一撞上 **10 表以上稀疏连接图** 或 **混杂外连接与多表非等值谓词的真实 SQL**，都会卡在两道坎上：

1. **传统 `DPsize` / `DPsub` 白忙活太多**：业务里的多表查询往往是稀疏的链状或星型结构，但 `DPsize`/`DPsub` 会傻乎乎凑出 $O(3^N)$ 对子集再把连不上的全扔掉，大量时间花在判断连通性上。
2. **外连接不能随便交换位置**：内等值连接只是普通图里连接两张表的“二元边”，随便调顺序都合法；可现实 SQL 满是 `LEFT / FULL OUTER JOIN`、`SEMI / ANTI JOIN` 和跨三表条件（如 `R.a + S.b < T.c`）——某条连接条件往往要求左边必须**打包凑齐整组表 $u$**、右边必须**打包凑齐整组表 $v$** 才能合法执行！把“两端各连着一组表”画出来，在图论里就叫 **超图（Hypergraph）**，这条打包起来的边就是 **超边（Hyperedge）** $(u, v)$。

Guido Moerkotte 与 Thomas Neumann 在 SIGMOD 2008 提出的 **DPhyp（Dynamic Programming over Hypergraphs）** 一举攻克了这两个难题（现已成为 **HyPer、Umbra、DuckDB、MySQL 8.x Hypergraph 与 Doris Nereids** 的多表连接核心）：它压根不瞎凑子集，而是**直接顺着合法超边，不重不漏地长出所有合法的连通子图互补对 `(S1, S2)`**：

```mermaid
flowchart TD
    Init["将 N 张表编号为 v0..v(N-1)，按降序选取种子节点 vi"] --> B["构造排除集 B_i = (v0..vi)，保证仅向大编号扩展"]
    B --> S1["EmitCsg: 沿超边递归扩展连通子图 S1 (避开 B_i)"]
    S1 --> N["收集与 S1 相连且合法的外部超边邻域 N(S1)"]
    N --> S2["EmitCmp: 沿邻域超边递归扩展互补连通子图 S2 (避开 S1 与 B_i)"]
    S2 --> DP["EmitCsgCmp(S1, S2): 查表组合最优子树并更新 DP(S1 ∪ S2)"]
```

它靠三条精巧不变量做到 **“全覆盖、零重复、零非法”**：
- **覆盖完整 Bushy Tree**：`S1` 和 `S2` 都可以是任意大小的连通表子集，不会错过 `((A ⋈ B) ⋈ (C ⋈ D))` 等高并发好计划；
- **倒序编号 + 排除集 $B_i$ 彻底免去重**：从大编号 $v_{N-1}$ 倒着挑种子 $v_i$，生长 `S1` 时严禁碰任何编号更小的节点（排除集 $B_i = \{v_0, \dots, v_i\}$）。因为每个连通子图都有唯一的“最小编号节点”，每个合法配对 `(S1, S2)` 数学上**恰好只生成一次**，连哈希去重表都省了；
- **超边端点天然守护外连接语义**：先按冲突规则（Conflict Rules）算出每条谓词的**总依赖表集（TES, Total Eligibility Set）**编成超边 $(u, v)$，只有 $u \subseteq S_1$ 且 $v \subseteq S_2$ 时才允许配对——**既绝不产生无谓的笛卡尔积，也绝不踩爆外连接语义红线**。

| 连接枚举算法 | 枚举空间形态 | 无效/非连通子集浪费 | 外连接与多表超边支持 | 链状图（$N$ 表）有效对数 |
| --- | --- | --- | --- | --- |
| **System R 经典左深 DP** | 仅左深树（Left-Deep） | 中（需过滤无边连接） | 需大量手工特判规则 | $O(N \cdot 2^N)$ 级状态 |
| **DPsize / DPsub** | 全量 Bushy Tree | 高（稀疏图扫 $O(3^N)$ 对大量丢弃） | 仅原生支持二元内连接图 | 实际扫描 $O(3^N)$ 对 |
| **纯 Cascades 规则枚举** | 全量 Bushy Tree | 中高（交换/结合律反复派生查重） | 需维护易错的复杂外连接规则集 | $N > 10$ 后规则匹配急剧膨胀 |
| **DPhyp（超图动态规划）** | **全量合法 Bushy Tree** | **近乎为零**（只沿合法超边生长） | **原生统一支持**（超边编码冲突规则） | **精确 $\frac{N^3 - N}{6} = O(N^3)$ 对**（20 表仅 1,330 对！） |

把复杂度从指数级压到多项式级后，**20 张表的链状查询只需评估 $\frac{20^3 - 20}{6} = 1{,}330$ 个有效连接对**，毫秒级出结果！

---

## 6.4 主流开源数据库都怎么选优化器？一张表对号入座

真实开源引擎从不盲从单一论文，而是根据自己的主战场（OLTP / MPP OLAP / 单机分析）做了极其务实的组合与裁剪：

| 开源数据库 | 核心优化器架构 | Join 枚举策略与多表兜底 | 标志性工程特性 |
| --- | --- | --- | --- |
| **PostgreSQL** | 启发式预处理 + **System R 自底向上 DP** | $\le 12$ 表走标准 DP；$>12$ 表自动切换遗传算法 **GEQO** | 极其成熟的 Interesting Orders 与多类索引路径（Bitmap / Index-Only Scan） |
| **MySQL 8.x** | 传统贪心左深树；新一代 **Hypergraph Optimizer** | 传统路径仅枚举左深树；Hypergraph 基于 **DPhyp** 支持 Bushy Tree | 兼顾海量轻量 OLTP 低编译延迟，平滑向现代超图枚举演进 |
| **ClickHouse** | 早期以 **RBO 规则重写**为主；新版引入 **Analyzer** | 早期严格按 SQL 书写顺序；新版逐步补齐基于统计的 Join Reorder | 为单大宽表极速扫描而生，刻意压低简单查询的编译开销 |
| **Apache Doris (Nereids)** | 完整 **Cascades CBO** + RBO 流水线 | 小中规模走 Cascades 规则搜索；超多表（$>10$ 表）切换 **DPhyp** | 深度集成 MPP 分布 Enforcer（Broadcast / Shuffle / Bucket / Colocate）与物化视图透明改写 |
| **StarRocks** | 完整 **Cascades CBO** | Cascades Memo + 启发式剪枝与多阶段规则组 | 针对星型/雪花模型深度优化 Runtime Filter 规划、Colocate 推导与低延迟并发编译 |
| **DuckDB** | 丰富 RBO 重写 + **DPhyp 自底向上超图 DP** | 基于 Moerkotte & Neumann 的 **DPhyp**（原生支持非内连接与 Bushy Tree） | 完整落地 Neumann 2015 通用去关联算法，单机编译极快且极少产生笛卡尔积 |

> **现代 MPP 优化器的“黄金大一统配方”**：以 StarRocks 和 Apache Doris Nereids 为代表，**“前置确定性 RBO 瘦身 + 中段 Cascades 统一管 Enforcer 与物化视图 + 遇超多表自动嵌入 DPhyp 超图枚举”** 已成事实标准——既吃透了 Cascades 对分布式属性与复杂规则的优雅扩展性，又靠 DPhyp 彻底化解了 15 表以上连接时的规则匹配爆炸。

---

## 本章关键 Takeaway

1. **搜索空间爆炸决定两阶段架构**：10 表连接的 Bushy Tree 超过 **176 亿种**，因此现代优化器先用 **RBO** 吃掉不看数据也必赚的“免费午餐”，再把真正有得有失的权衡交给 **CBO**。
2. **RBO 四板斧与外连接红线**：谓词下推、列裁剪（列存直省 95%+ I/O）、等值传递和 Neumann 通用子查询去关联（$O(N^2) \to O(N)$）威力巨大，但 `LEFT JOIN` 中 **`ON` 里的左表条件** 与 **`WHERE` 里的 `R.k IS NULL`** 严禁下推。
3. **System R vs Cascades**：System R 靠自底向上填表和 **Interesting Orders** 立足单机 OLTP；Cascades 靠 **Group 抽屉 + Memo 压缩墙 + Enforcer 属性强加器 + Branch-and-Bound 剪枝** 统治现代 MPP 分布式优化器。
4. **DPhyp 攻克超多表与外连接**：把复杂外连接编码成超边 $(u, v)$ 并沿合法超边生长连通对，把 20 表链状查询的搜索量从指数级压到精准的 **1,330 对**，实现零重复、零笛卡尔积、严格保序。

---

## 参考资料

1. Patricia G. Selinger, Morton M. Astrahan, Donald D. Chamberlin, Raymond A. Lorie, Thomas G. Price. *Access Path Selection in a Relational Database Management System* (System R). SIGMOD 1979.
2. Goetz Graefe. *The Cascades Framework for Query Optimization*. IEEE Data Engineering Bulletin, 1995.
3. Thomas Neumann, Alfons Kemper. *Unnesting Arbitrary Queries*. BTW 2015.
4. Guido Moerkotte, Thomas Neumann. *Dynamic Programming Strikes Back* (DPhyp). SIGMOD 2008.
5. CMU 15-721 (Spring 2024), *Advanced Database Systems — Lectures #13–#15: Query Optimization & Cascades*. https://15721.courses.cs.cmu.edu/spring2024/
6. Apache Doris Nereids Optimizer Architecture & StarRocks Cost-Based Optimizer (CBO) Official Documentation.

---

> [返回模块总览](./README.md) · [上一篇：核心物理算子与通信](./05-核心物理算子与通信：Hash-Join、聚合与Shuffle.md) · [下一篇：基数估计、代价模型与自适应执行（AQE）](./07-基数估计、代价模型与自适应执行（AQE）.md)
