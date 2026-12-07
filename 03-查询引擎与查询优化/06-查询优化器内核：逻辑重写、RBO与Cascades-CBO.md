# 06 查询优化器内核：逻辑重写、RBO 与 Cascades CBO

> [返回模块总览](./README.md) · [上一篇](./05-核心物理算子与通信：Hash-Join、聚合与Shuffle.md) · [下一篇](./07-基数估计、代价模型与自适应执行（AQE）.md)

SQL 是一门声明式语言（Declarative Language）：用户只描述“想要什么结果”，而从不指定“先扫哪张表、先连哪两张表、用哈希连接还是归并连接、在集群哪个节点做 Shuffle”。将一条声明式 SQL 翻译成真正高效的物理执行计划，正是 **查询优化器（Query Optimizer）** 的职责。

在数据库内核开发领域，查询优化器被公认为**最难写、也最容易引入隐蔽 Bug 的核心模块**。因为哪怕执行引擎再快，一旦优化器选错了连接顺序或分布式通信方式，查询耗时依然会在瞬间恶化 100 倍甚至触发节点 OOM。本章严格对照 CMU 15-721 课程脉络，深入剖析 RBO 逻辑重写、System R 动态规划以及现代开源引擎普遍采用的 **Cascades CBO 搜索框架**。

---

## 6.1 为什么查询优化器是数据库最难写的模块

查询优化之所以极其困难，核心在于 **NP-Hard 的组合搜索空间爆炸**。

仅以最基础的多表等值连接顺序（Join Ordering）为例：假设一条分析 SQL 关联了 $N$ 张表，即便不考虑物理算法和分布式 Shuffle，单看逻辑连接树的形态：

- **仅限左深树（Left-Deep Tree）**：每一步只把一张新基表连接到当前中间结果的右侧，共有 $N!$ 种排列。当 $N = 10$ 时：
  $$10! = 3{,}628{,}800 \approx 362\text{ 万种}$$
- **允许稠密树（Bushy Tree，即左右子树都可以是中间连接结果）**：总形态数等于卡特兰数 $C_{N-1}$ 乘以叶子排列数 $N!$，即 $\frac{(2N-2)!}{(N-1)!}$。当 $N = 10$ 时：
  $$C_9 \times 10! = 4{,}862 \times 3{,}628{,}800 \approx 1.76 \times 10^{10}\text{（超过 176 亿种！）}$$

| 关联表数 $N$ | 左深树数量 $N!$ | 稠密树数量 $\frac{(2N-2)!}{(N-1)!}$ | 叠加物理算子与分布后的工程现实 |
| --- | --- | --- | --- |
| $N = 3$ | $6$ | $12$ | 可瞬时穷举全部等价计划 |
| $N = 6$ | $720$ | $30{,}240$ | 动态规划或 Memo 压缩可毫秒级求解 |
| $N = 10$ | $3.62 \times 10^6$ | $1.76 \times 10^{10}$ | 暴力枚举彻底不可行，必须依靠剪枝与等价类共享 |
| $N = 15$ | $1.30 \times 10^{12}$ | $2.13 \times 10^{17}$ | 需退化为启发式、超图枚举或分层搜索 |

更复杂的是，真实优化空间还要乘上：每张表的访问路径（全表扫、二级索引、物化视图）、每个连接节点的物理算法（Hash Join / Sort-Merge Join / Nested Loop Join）、连接方向（谁做 Build、谁做 Probe），以及分布式 MPP 下的 **Exchange 分布策略**（Broadcast / Hash Shuffle / Bucket Shuffle / Colocate）。

面对如此庞大的空间，现代优化器普遍划分为两道接力工序：

1. **RBO（Rule-Based Optimization，基于规则的逻辑重写）**：应用“几乎恒为更优”的关系代数等价变换（如尽早过滤、裁剪无用列、消除相关子查询），在零代价估算开销下把逻辑计划瘦身并规范化。
2. **CBO（Cost-Based Optimization，基于代价的搜索优化）**：对存在明显权衡的决策（如连接顺序、Join 算法、索引与分布式 Shuffle 选型），系统性探索逻辑与物理等价空间，结合基数估计与代价模型挑出总成本最低的执行计划。

---

## 6.2 RBO（基于规则的逻辑重写）核心 SQL 改写走查

RBO 并不依赖表行数统计信息，它遵循确定性的关系代数恒等式。下面用 4 个真实 SQL 改写案例，走查最核心且最容易踩坑的逻辑重写规则。

### 6.2.1 谓词下推（Predicate Pushdown）与 `LEFT JOIN` 下推禁区

核心思想：把过滤条件尽可能推向叶子节点的 `Scan` 算子，让无效行在进入昂贵的 `Join`、`Agg` 或 `Shuffle` 之前就被消灭，同时顺便激活底层的索引与列存 ZoneMap 裁剪。

对于 `INNER JOIN`，`WHERE` 中只涉及单表的条件总能安全下推。但遇到 **外连接（`LEFT JOIN`）** 时，`ON` 与 `WHERE` 的语义存在严格的下推禁区：

```sql
-- 场景 A：WHERE 条件过滤右表（非保留侧）的非 NULL 值
SELECT o.id, p.amount
FROM orders o
LEFT JOIN payments p ON o.id = p.order_id
WHERE p.status = 'SUCCESS';
```

- **合法且强力改写（Outer-to-Inner Join 消除）**：任何未匹配上 `payments` 的订单行，在 `LEFT JOIN` 输出中 `p.status` 均为 `NULL`，必然被 `WHERE p.status = 'SUCCESS'` 过滤掉。优化器识别出该谓词是 **NULL-Rejecting（拒绝空值）** 的，于是先将 `LEFT JOIN` 降级为 `INNER JOIN`，再安全把 `p.status = 'SUCCESS'` 下推到 `payments` 的 `Scan` 层！
- **绝对禁区 1（`ON` 中过滤左表保留侧）**：
  ```sql
  SELECT o.id, p.amount
  FROM orders o
  LEFT JOIN payments p ON o.id = p.order_id AND o.region = 'CN';
  ```
  此处 `o.region = 'CN'` 写在 `ON` 中而非 `WHERE` 中！按 SQL 语义，`o.region != 'CN'` 的订单**仍必须保留在结果集中**（只是右表 `p` 补 `NULL`）。若错误把 `o.region = 'CN'` 下推到 `orders` 扫描层，就会凭空丢弃非中国区订单，导致**结果集严重错误**。只有写在 `WHERE o.region = 'CN'` 时才能下推到左表。
- **绝对禁区 2（`WHERE` 检测右表 `IS NULL` 的反连接模式）**：
  ```sql
  SELECT o.id
  FROM orders o
  LEFT JOIN payments p ON o.id = p.order_id
  WHERE p.order_id IS NULL;
  ```
  `p.order_id IS NULL` 筛选的是“没有支付记录的订单”，绝不能下推到 `payments` 表；正确的改写方向是将其整体识别并转换为 **Left Anti-Join**。

为了避免手写重写规则时破坏外连接语义，优化器内核通常按如下矩阵严格裁决谓词下推边界：

| 谓词所处位置 | 涉及表侧（以 `L LEFT JOIN R` 为例） | 能否直接下推到叶子 `Scan` | 正确处理方式 |
| --- | --- | --- | --- |
| `WHERE` 子句 | 仅涉及保留侧 `L` | **可以** | 直接下推到 `L` 的 `Scan` 算子 |
| `WHERE` 子句 | 涉及非保留侧 `R` 且拒绝 `NULL` | **先转换再下推** | 先将 `LEFT JOIN` 转为 `INNER JOIN`，再下推至 `R` |
| `WHERE` 子句 | 涉及 `R` 且允许 `NULL`（如 `R.k IS NULL`） | **严禁下推** | 留在连接上方，或识别为 `Left Anti-Join` |
| `ON` 子句 | 仅涉及非保留侧 `R` | **可以** | 安全下推至 `R`（过滤掉不匹配的右行不影响左表保留） |
| `ON` 子句 | 仅涉及保留侧 `L` | **严禁下推** | 必须留在 `Join` 匹配条件中，否则会错误丢失左表行 |

### 6.2.2 列裁剪（Projection Pruning）

现代数据仓库的宽表动辄包含 200～500 列，而单条查询通常只引用其中 3～5 列：

```sql
SELECT u.city, SUM(o.amount)
FROM (SELECT * FROM orders WHERE dt = '2026-06-01') o
JOIN users u ON o.user_id = u.id
GROUP BY u.city;
```

优化器自顶向下追踪每个算子真正消费的列集合：最终输出仅需 `u.city` 与 `o.amount`，连接键需 `o.user_id` 与 `u.id`，过滤需 `o.dt`。列裁剪会把内层 `SELECT *` 改写为仅投影 `(user_id, amount, dt)` 三列。在 Parquet / ORC / Doris / StarRocks 等列存引擎上，这一条规则即可直接省去 **95% 以上** 的磁盘读取与解压开销。

### 6.2.3 等值谓词传递（Predicate Equivalence / Transitivity）与常量折叠

```sql
-- 改写前：只在 a 表写了等值过滤，b 表缺少过滤条件
SELECT a.id, b.total
FROM orders a
JOIN order_items b ON a.id = b.order_id
WHERE a.id = 10000 + 24;

-- 改写后：常量折叠 + 等值闭包推理
SELECT a.id, b.total
FROM orders a
JOIN order_items b ON a.id = b.order_id
WHERE a.id = 10024 AND b.order_id = 10024;
```

优化器先通过 **常量折叠（Constant Folding）** 把 `10000 + 24` 归约为 `10024`，再维护一张 **等值类集合（Equivalence Class）** `{a.id, b.order_id, 10024}`，自动推导出隐含条件 `b.order_id = 10024`。结果不仅 `orders` 能走主键点查，原本要全表扫描的巨型 `order_items` 表也能立刻命中 `order_id` 索引或分桶裁剪！

### 6.2.4 相关子查询去关联（Subquery Unnesting / Decorrelation）

相关子查询（Correlated Subquery）在字面语义上要求“外层每扫描一行，就带入参数重跑一次内层子查询”，若直接按嵌套循环执行，面对百万级外表就是 $O(|U| \cdot |O|)$ 的灾难：

```sql
-- 改写前：相关 EXISTS 子查询（逐行触发内查询）
SELECT u.id, u.name
FROM users u
WHERE EXISTS (
    SELECT 1 FROM orders o
    WHERE o.user_id = u.id AND o.amount > 1000
);

-- 改写后：去关联为 Left Semi-Join（支持 Hash Semi-Join 并行执行）
SELECT u.id, u.name
FROM users u
LEFT SEMI JOIN (
    SELECT user_id FROM orders WHERE amount > 1000
) o ON u.id = o.user_id;
```

同理，`WHERE NOT EXISTS (...)`（及无空值陷阱的 `NOT IN`）会被去关联为 **Left Anti-Join**。

但现实分析 SQL 远不止简单 `EXISTS`——例如 `WHERE u.credit > (SELECT AVG(o.amount) FROM orders o WHERE o.user_id = u.id)` 或嵌套在 `OR` 条件里的相关子查询。对此，Thomas Neumann 与 Alfons Kemper 在 BTW 2015 提出了通用的 **任意相关子查询去关联算法（Unnesting Arbitrary Queries）**（现已成为 HyPer、DuckDB、StarRocks 与 Apache Doris Nereids 的核心标配）：

1. 将相关子查询先统一表示为带有相关参数的 **Dependent Join（依赖连接）**；
2. 利用一组代数下推规则，将外层去重后的相关键集合（Domain）逐步压穿内层的 `Filter`、`Project`、`Aggregation`、`Join` 与 `Union`，把“每行重算一次聚合”彻底转化为“按相关键做一次批量 `GROUP BY` + 一次常规 Hash Join”；
3. 对于出现在 `OR` 表达式中的 `EXISTS / IN`，引入 **Mark Join**（不直接丢弃外表行，而是追加一列布尔标记 `mark_col` 交给上层 `Filter` 统一求值），保证 100% 等价且彻底消除嵌套执行。

以带有相关聚合的典型分析查询为例，去关联前后的等价变换一目了然：

```sql
-- 改写前：每扫描一条订单，都要重算一次该用户的历史平均订单金额
SELECT o.id, o.user_id, o.amount
FROM orders o
WHERE o.amount > (
    SELECT AVG(o2.amount)
    FROM orders o2
    WHERE o2.user_id = o.user_id
);

-- 改写后（Dependent Join 下推聚合）：一次单遍 Hash Agg + 一次 Hash Join
SELECT o.id, o.user_id, o.amount
FROM orders o
JOIN (
    SELECT user_id, AVG(amount) AS avg_amt
    FROM orders
    GROUP BY user_id
) t ON o.user_id = t.user_id
WHERE o.amount > t.avg_amt;
```

这一变换将时间复杂度从难以承受的 $O(|O|^2)$ 骤降至线性可并行的 $O(|O|)$，是现代 OLAP 引擎能否顺利跑通 TPC-H Q2、Q17、Q20、Q21 等高难度复杂子查询的分水岭。

---

## 6.3 CBO 搜索框架演进：System R（自底向上）vs Cascades（自顶向下）

经过 RBO 规范化后，真正决定复杂 SQL 性能上限的是 **CBO 搜索架构**。数据库史上最具统治力的两条架构路线分别是 **System R 自底向上动态规划** 与 **Volcano / Cascades 自顶向下框架**。

### 6.3.1 System R 自底向上动态规划（PostgreSQL 继承路线）

1979 年 IBM System R 论文奠定了现代 CBO 的基石，PostgreSQL 至今沿用并持续演化这一经典范式。它的核心是按参与连接的表集合规模自底向上填动态规划表（DP Table）：

1. **Level 1（单表访问路径）**：为每张表 $\{A\}, \{B\}, \{C\}$ 枚举 `SeqScan`、`IndexScan`、`BitmapScan`，分别计算代价并保留最优方案。
2. **Level 2（两表连接）**：枚举所有合法的二元子集 $\{A, B\}, \{B, C\}, \{A, C\}$，基于 Level 1 的最优结果计算 Hash / Merge / Nested Loop Join 代价并剪枝。
3. **Level $N$（全集收敛）**：不断合并子集直至得到完整集合 $\{A, B, C, \dots\}$ 的最低代价计划。

**关键细节——保留 Interesting Orders（有趣排序）**：在动态规划剪枝时，不能只为每个表子集保留“绝对成本最低的 1 个计划”。假设 `{A}` 的全表扫成本是 100（无序），而按 `A.id` 的索引扫成本是 130（天然有序）。虽然 130 > 100，但如果下游恰好有 `ORDER BY A.id`、`GROUP BY A.id` 或 `Merge Join ON A.id = B.id`，保留这个“稍微贵一点但天然有序”的计划反而能省去后续昂贵的 `Sort` 算子（成本 500）。因此，System R 对每个表子集同时维护：**无序最优计划 + 每个有趣排序键下的局部最优计划**。

以查询 `SELECT * FROM A JOIN B ON A.id = B.id ORDER BY A.id` 为例，System R 动态规划表的自底向上填表过程如下：

| DP 阶段 | 表子集 | 物理属性维度（排序状态） | 保留的局部最优计划与估算代价 | 被剪枝的淘汰计划 |
| --- | --- | --- | --- | --- |
| **Level 1** | $\{A\}$ | 无序（Any） | `SeqScan(A)`（代价 100） | 无 |
| **Level 1** | $\{A\}$ | 有序 `A.id`（Interesting） | `IndexScan(A, id)`（代价 130，**保留！**） | `SeqScan(A) + Sort`（代价 350） |
| **Level 1** | $\{B\}$ | 无序 / 有序 `B.id` | `SeqScan(B)`（代价 200）；`IndexScan(B, id)`（代价 240） | `SeqScan(B) + Sort`（代价 620） |
| **Level 2** | $\{A, B\}$ | 无序（Any） | `HashJoin(SeqScan(A), SeqScan(B))`（代价 380） | `NestedLoopJoin`（代价 4,200） |
| **Level 2** | $\{A, B\}$ | 有序 `A.id` | `MergeJoin(IdxScan(A), IdxScan(B))`（代价 **410**） | `HashJoin + Sort`（代价 380 + 280 = 660） |

最终由于根节点要求 `ORDER BY A.id`，`MergeJoin`（总代价 410）干净利落地击败了“先 HashJoin 再 Sort”（总代价 660）。如果 Level 1 过早丢弃了代价 130 的 `IndexScan(A)`，全局最优解就会彻底失之交臂。

**System R 路线的工程局限**：它将“连接顺序枚举”硬编码在主循环里，导致其他代数变换（如把聚合下推到连接之下、自动物化视图改写、分布式多阶段 Exchange 选型）难以统一纳入同一套代价搜索中，往往只能退而求其次写成外部独立阶段，极易错失全局最优解。

### 6.3.2 Cascades 框架深度拆解（自顶向下搜索内核）

为了解决扩展性难题，Goetz Graefe 在 Volcano（1993）基础上提出了 **Cascades 框架（1995）**。它将所有逻辑变换、物理实现与物理属性约束统一抽象为**规则驱动 + 共享记忆表 + 自顶向下按需搜索**，成为 SQL Server、Apache Calcite、CockroachDB、StarRocks 与 Apache Doris Nereids 的共同内核。

理解 Cascades 必须掌握五大核心构件：

1. **Memo（紧凑等价类压缩表）**：整个搜索空间的数据结构核心。它是一张由多个 `Group` 组成的有向无环图（DAG），通过复用子问题避免显式展开成指数级数量的完整执行树。
2. **Group（逻辑等价类）**：代表语义完全等价的一组关系代数表达式（返回完全相同的多集行数据）。同一个 `Group` 内的所有表达式共享相同的 **逻辑属性（Logical Properties）**，例如输出列 Schema、估算行数（Cardinality）与列统计信息。
3. **GroupExpression（组内表达式）**：`Group` 中的单个具体算子，其**子节点不指向具体子树，而是直接引用子 Group ID**（例如 `LogicalJoin(G3, G2)`）。正是这一层间接引用，让 $O(N!)$ 种组合树得以压缩存储在极少数 `Group` 中。
4. **Transformation Rule vs Implementation Rule**：
   - **Transformation Rule（逻辑变换规则，Logical $\to$ Logical）**：在同 `Group` 内扩展等价逻辑形态，例如连接交换律（$A \bowtie B \to B \bowtie A$）、连接结合律（$(A \bowtie B) \bowtie C \to A \bowtie (B \bowtie C)$）、聚合下推连接等。
   - **Implementation Rule（物理实现规则，Logical $\to$ Physical）**：将逻辑算子映射为可执行物理算子，例如 `LogicalJoin` $\to$ `HashJoin` / `SortMergeJoin` / `NestedLoopJoin`。
5. **Enforcer（物理属性强加器）**：父节点向子 `Group` 索要计划时会附带 **物理属性需求（Required Properties）**，最典型的是 **排序属性**（如 `Sort(k ASC)`）与分布式 MPP 下的 **分布属性**（如 `HashDist(k)`、`Replicated`、`Gather`）。如果子 `Group` 中某物理计划的输出属性（Delivered Properties）天然不满足要求，Cascades 会自动插入一个 **Enforcer 算子**（`Sort` 满足有序性、`Exchange` 满足分布要求），再把 `cost(天然满足计划)` 与 `cost(最廉价无序计划 + Enforcer)` 放到同一把尺子上精确比价！

### 6.3.3 手把手走查：3 表连接（$A \bowtie B \bowtie C$）的 Memo 压缩与分支定界

假设初始逻辑计划是左深树 `(A ⋈ B) ⋈ C`，首先将其载入初始 Memo（此时仅有 `G0`、`G1`、`G2`、`G3`、`G6` 五个组）。随着 Cascades 应用连接交换律与结合律（Transformation Rules）探索等价逻辑计划，Memo 演进为如下紧凑表格：

| Group ID | 逻辑语义集合 | 组内 GroupExpression（子指针为 Group ID） | 共享逻辑属性（估算基数） |
| --- | --- | --- | --- |
| **G0** | $\{A\}$ | `Scan(A)`；物理：`SeqScan(A)` / `IdxScan(A)` | `Card = 10,000` |
| **G1** | $\{B\}$ | `Scan(B)`；物理：`SeqScan(B)` | `Card = 50,000` |
| **G2** | $\{C\}$ | `Scan(C)`；物理：`SeqScan(C)` | `Card = 2,000` |
| **G3** | $\{A, B\}$ | `Join(G0, G1)`、`Join(G1, G0)`；物理：`HashJoin(G0, G1)` ... | `Card = 8,000` |
| **G4** | $\{B, C\}$ | `Join(G1, G2)`、`Join(G2, G1)`；物理：`HashJoin(G1, G2)` ... | `Card = 45,000` |
| **G5** | $\{A, C\}$ | `Join(G0, G2)`、`Join(G2, G0)`；物理：`HashJoin(G0, G2)` ... | `Card = 1,500` |
| **G6（Root）** | $\{A, B, C\}$ | `Join(G3, G2)`、`Join(G2, G3)`、`Join(G0, G4)`、`Join(G5, G1)` ... | `Card = 1,200` |

仔细观察 **G6** 中的 `Join(G3, G2)`：仅这一条 `GroupExpression`，就已经隐式打包了 `G3` 内所有逻辑/物理变体与 `G2` 内所有变体的笛卡尔积。原本 12 种逻辑树叠加物理算子与 Exchange 后可能膨胀为数千棵物理执行树，在 Memo 中仅仅占用了 **7 个 Group**！

接下来，Cascades 通过 **基于任务栈（Task-Based Stack）的自顶向下搜索** 驱动优化流程，并利用 **Branch-and-Bound（分支定界剪枝）** 实时砍掉注定输掉的高代价分支：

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

这一 **Branch-and-Bound 剪枝** 过程极具威力：

1. **刷新全局上界**：搜索 `G6` 的第一个分支 `HashJoin(G3, G2)`（即 `(A ⋈ B) ⋈ C`）并插入满足根节点要求的 `Gather Exchange` Enforcer 后，得到完整可行计划，总代价为 **1,200**。优化器立即把 `(G6, Gather)` 的 **Winner Cache** 与 **成本上界（Upper Bound）** 更新为 `1,200`。
2. **携带上界下探第二分支**：轮到评估 `HashJoin(G0, G4)`（即 `A ⋈ (B ⋈ C)`）时，Cascades 把 `upper_bound = 1,200` 往下传递。在递归求取右子组 `G4`（`B ⋈ C`，估算中间结果高达 45,000 行）时，仅仅 `G4` 自身的物理代价就已经达到 **1,350**。
3. **即时剪枝止损**：由于当前局部累计代价 `1,350` 已经大于等于已知最优上界 `1,200`（且任何算子代价均非负），`HashJoin(G0, G4)` 无论左子组 `G0` 多便宜都不可能翻盘！Cascades **当场中止该分支的探索与 Enforcer 枚举**，彻底免除后续无用计算。

此外，每个 `Group` 按 `(RequiredProperty) -> BestPlan` 缓存最优胜者（**Winner Cache**）。当其他分支再次需要 `(G3, HashDist(id))` 时，直接 $O(1)$ 查表复用，绝不重复优化同一个子问题。

### 6.3.4 Cascades 落地 MPP 的两大核心机制：分布属性推导与规则防死循环

在 StarRocks、Apache Doris Nereids 与 Greenplum Orca 等分布式数据库将 Cascades 投入生产时，有两项底层工程机制至关重要：

**1. 分布式 MPP 物理属性推导（Property Derivation & Enforcement）**

当物理算子 `HashJoin(G3, G2)` 准备向左右两个子 `Group` 发起递归优化（`OptimizeInputs`）时，它不会把通信方式写死，而是向框架提交**多组候选的子节点分布需求组合**：

- **候选组合 A（Hash Shuffle Join）**：要求左子组 `G3` 满足 `HashDist(join_key)`，右子组 `G2` 满足 `HashDist(join_key)`；
- **候选组合 B（Broadcast Join）**：要求左子组 `G3` 为 `Any`（不移动事实表），右子组 `G2` 满足 `Replicated`（通过 `Broadcast Exchange` 广播）；
- **候选组合 C（Colocate / Bucket Shuffle）**：检查子组当前自带的物理分桶属性（Delivered Property），若两表同属一个 Colocate Group，则双方均零代价直接满足，无需插入任何 `Exchange` Enforcer！

通过把网络通信统一抽象为“物理属性需求 + Exchange Enforcer”，Cascades 自动完成了全链路最优分布决策——甚至能发现“底层先按 `user_id` 做一次 Hash Shuffle Join，上层 `GROUP BY user_id` 就天然满足分布要求、无需第二次 Shuffle”的跨算子全局协同优化！

**2. 去重哈希表与防规则死循环（Duplicate Detection & Rule Masking）**

连接交换律（`A ⋈ B -> B ⋈ A`）和结合律是完全可逆的，如果不加约束，规则触发会立刻陷入 `A ⋈ B -> B ⋈ A -> A ⋈ B` 的无限循环。Cascades 通过两道护栏彻底根治该问题：

- **Memo 全局去重表（GroupExpression Hash Table）**：每当规则生成一个新的 `GroupExpression`（例如 `(LogicalJoin, G0, G1)`），先在全局哈希表中查重。若它已存在于 `G3`，则直接丢弃（或当发现两个原本独立的 `Group` 原来逻辑等价时，执行 **Group Merge** 合并等价类）。
- **规则触发位图（Rule-Fired Bitmap）**：每个 `GroupExpression` 携带一个位图记录“哪些规则已经由我生成或作用于我”。例如由交换律新产生的 `Join(G1, G0)` 会直接把 `JOIN_COMMUTATIVITY` 比特位置 1，禁止再次触发交换律，从根源上保证搜索图严格收敛。

综合对比两条经典 CBO 架构路线，二者在搜索方向、剪枝时机与扩展能力上的核心权衡如下：

| 对比维度 | System R（自底向上动态规划） | Cascades（自顶向下规则框架） |
| --- | --- | --- |
| **搜索驱动方式** | 从单表子集逐步合并至全表（必须算完全部下层子集） | 任务栈驱动（`OptimizeGroup → ExploreGroup → ApplyRule → OptimizeInputs`），按需展开 |
| **剪枝机制** | 同子集同排序维度只留最优解，无法利用全局代价上界提前跳过子集 | 支持 **Branch-and-Bound**，借助已有完整计划上界提前砍断高代价子树 |
| **物理属性处理** | 将 Interesting Orders 硬编码在 DP 表维度中 | 统一抽象为 `RequiredProperty` + `Enforcer`（Sort / Exchange），极易扩展 MPP 分布 |
| **代数扩展性** | 新增复杂改写（如 Agg 下推、物化视图匹配）难以融入主 DP 循环 | 所有变换与物理实现皆为独立 Rule，高度模块化且易于演进 |
| **编译延迟与内存** | 小中规模连接下极快、内存极省 | Memo 与规则匹配开销略高，超多表（$>12$ 表）常需配合 DPhyp 或超时熔断 |

### 6.3.5 复杂连接图枚举进阶：DPhyp 算法直觉

无论是经典的 System R 自底向上动态规划，还是纯依靠交换律与结合律（Commutativity / Associativity）展开搜索空间的 Cascades，在面对**10 张表以上的复杂多表连接**或**包含外连接、非等值谓词的真实分析 SQL**时，都会暴露出两类棘手瓶颈：

1. **传统 DPsize / DPsub 的无效子集浪费**：早期支持 Bushy Tree 的自底向上算法（如按集合大小递增配对的 **DPsize**，或按位掩码枚举子集的 **DPsub**），在面对真实业务中高度稀疏的连接图（例如链状查询或星型/雪花模型）时，会生成大量内部并不连通、或彼此之间没有连接边的非法子集对 $(S_1, S_2)$，必须反复做连通性与交叉判定，白白耗费 $O(3^N)$ 级别的枚举开销。
2. **普通查询图无法表达外连接与多表超边约束**：在纯粹的内等值连接中，每个谓词只连接 2 张表（普通图的一条二元边），任意满足连通性的重排都是合法的。但真实 SQL 中充斥着 **`LEFT / FULL OUTER JOIN`、`SEMI / ANTI JOIN` 以及跨三表的复杂非等值条件**（如 `R.a + S.b < T.c`）。外连接不满足随意交换律与结合律——某个连接谓词往往要求左侧必须已经完整囊括表集 $u$、右侧必须完整囊括表集 $v$ 才能合法求值。在图论上，这种“边连接的是两个**表集合**而非单张表”的结构，正是 **超图（Hypergraph）**，其连接边被称为 **超边（Hyperedge）** $(u, v)$。

为了一举攻克“稀疏图零浪费枚举”与“外连接/超边严格保序”两大难题，Guido Moerkotte 与 Thomas Neumann 在 SIGMOD 2008 提出了划时代的 **DPhyp（Dynamic Programming over Hypergraphs）** 算法，现已成为 **HyPer、Umbra、DuckDB、MySQL 8.x Hypergraph Optimizer 与 Apache Doris Nereids** 处理多表 Join Reorder 的核心引擎。

DPhyp 的核心直觉极为优雅：它不再盲目枚举所有集合再筛除非法项，而是**直接沿着超图的合法连接边，不重不漏地递归生长所有合法的连通子图互补对（CCP, Connected Subgraph Complement Pair）`(S1, S2)`**：

```mermaid
flowchart TD
    Init["将 N 张表编号为 v0..v(N-1)，按降序选取种子节点 vi"] --> B["构造排除集 B_i = (v0..vi)，保证仅向大编号扩展"]
    B --> S1["EmitCsg: 沿超边递归扩展连通子图 S1 (避开 B_i)"]
    S1 --> N["收集与 S1 相连且合法的外部超边邻域 N(S1)"]
    N --> S2["EmitCmp: 沿邻域超边递归扩展互补连通子图 S2 (避开 S1 与 B_i)"]
    S2 --> DP["EmitCsgCmp(S1, S2): 查表组合最优子树并更新 DP(S1 ∪ S2)"]
```

这一过程靠三条精巧不变量保证了“全覆盖、零重复、零非法”：

1. **全量覆盖合法 Bushy Tree 空间**：`S1` 与 `S2` 都可以是任意规模的连通表子集（而不仅限于单张基表），因此天然涵盖完整的稠密树（Bushy Tree）搜索空间，不会像左深树枚举那样错过 `((A ⋈ B) ⋈ (C ⋈ D))` 等高并发最优计划。
2. **靠节点编号与排除集 $B_i$ 彻底去重**：算法从编号最大的节点 $v_{N-1}$ 倒序遍历至 $v_0$ 作为种子。以 $v_i$ 为最小编号节点构造 `S1` 时，严格禁止引入任何编号小于 $v_i$ 的节点（即排除集 $B_i = \{v_0, \dots, v_i\}$）。由于任意连通子图都存在唯一的“最小编号节点”，这一规则从数学上保证**每个连通子图 `S1` 及其合法配对 `(S1, S2)` 恰好只被生成一次**，连哈希去重表的开销都省掉了。
3. **超边端点约束天然守护外连接语义**：在构建超图阶段，优化器先依据外连接/半连接的重排冲突规则（Conflict Rules）算出每条谓词的**总依赖表集（TES, Total Eligibility Set）**并编码为超边 $(u, v)$。扩展 `S2` 时，一条超边仅在其左端点 $u \subseteq S_1$ 且右端点 $v \subseteq S_2$（以及不跨越排除集）时才会被激活——因此 DPhyp 既**绝不会浪费时间生成无谓的笛卡尔积**，也**绝不会生成违反外连接语义的非法连接树**。

| 连接枚举算法 | 枚举空间形态 | 非连通/无效子集开销 | 外连接与多表超边支持 | 链状图（$N$ 表）生成的有效对数 |
| --- | --- | --- | --- | --- |
| **System R 经典左深 DP** | 仅左深树（Left-Deep） | 中（需过滤无边连接） | 需大量手工特判规则 | $O(N \cdot 2^N)$ 级状态 |
| **DPsize / DPsub** | 全量 Bushy Tree | 高（稀疏图上枚举 $O(3^N)$ 对并大量丢弃） | 仅原生支持二元内连接图 | 实际扫描 $O(3^N)$ 对 |
| **纯 Cascades 规则枚举** | 全量 Bushy Tree | 中高（交换/结合律易产生大量重复派生与查重） | 需编写完备且易错的复杂外连接转换规则集 | 随 $N > 10$ 规则匹配急剧膨胀 |
| **DPhyp（超图动态规划）** | **全量合法 Bushy Tree** | **近乎为零**（只沿合法超边生长连通对） | **原生统一支持**（超边精准编码冲突规则） | **精确 $\frac{N^3 - N}{6} = O(N^3)$ 对**（20 表链状图毫秒级求解） |

正因为 DPhyp 在稀疏连接图与星型/链状查询上的复杂度从指数级骤降至多项式级（例如 20 张表的链状查询仅需评估 $\frac{20^3 - 20}{6} = 1{,}330$ 个有效连接对），现代高性能优化器（如 Apache Doris Nereids）常将其无缝嵌入 Cascades 的 Join Reorder 阶段：小中规模灵活运用 Cascades 规则融合聚合下推与物化视图改写，遇到超多表复杂连接图时则直接交由 DPhyp 毫秒级产出最优 Bushy Tree，再交回 Cascades 完成物理算子与 MPP 分布属性（Enforcer）推导。

---

## 6.4 RBO 与 Cascades CBO 在主流开源系统中的工程落点

真实开源数据库并不会死板照搬论文，而是根据目标负载（OLTP vs MPP OLAP vs 嵌入式分析）做了大量务实的架构裁剪与融合：

| 开源数据库 | 核心优化器架构 | Join 枚举策略与大表兜底 | 标志性工程特性 |
| --- | --- | --- | --- |
| **PostgreSQL** | 启发式预处理 + **System R 自底向上 DP** | $\le 12$ 表走标准 DP；$>12$ 表自动切换遗传算法 **GEQO** | 极其成熟的 Interesting Orders 与多类索引路径（Bitmap / Index-Only Scan） |
| **MySQL 8.x** | 传统贪心左深树；新一代 **Hypergraph Optimizer** | 传统路径仅枚举左深树；Hypergraph 基于 **DPhyp** 支持 Bushy Tree | 兼容海量轻量 OLTP 低编译延迟要求，逐步向现代超图枚举演进 |
| **ClickHouse** | 早期以 **RBO 规则重写** 为主；新版引入 **Analyzer** | 早期严格依赖 SQL 书写顺序；新版逐步补齐基于统计的 Join Reorder | 为单大宽表极速扫描而生，刻意压低简单查询的优化器编译开销 |
| **Apache Doris (Nereids)** | 完整 **Cascades CBO** + RBO 流水线 | 小中规模走 Cascades 规则搜索；超多表（如 $>10$ 表）切换 **DPhyp 超图枚举** | 深度集成 MPP 分布 Enforcer（Broadcast / Shuffle / Bucket / Colocate）与物化视图透明改写 |
| **StarRocks** | 完整 **Cascades CBO** | Cascades Memo + 启发式剪枝与多阶段规则组 | 针对星型/雪花模型深度优化 Runtime Filter 规划、Colocate 属性推导与低延迟并发编译 |
| **DuckDB** | 丰富 RBO 重写 + **DPhyp 自底向上超图 DP** | 基于 Moerkotte & Neumann 的 **DPhyp**（直接支持复杂非内连接与 Bushy Tree） | 完整落地 Neumann 2015 通用去关联算法，单机编译极快且极少产生笛卡尔积 |

> **现代大一统趋势**：在 MPP OLAP 领域（StarRocks、Apache Doris Nereids），**“前置确定性 RBO + 中段 Cascades（含 Enforcer 与物化视图改写）+ 多表连接场景嵌入 DPhyp 超图枚举”** 已经成为事实上的黄金架构——既保留了 Cascades 对分布式属性与复杂代数规则的优雅扩展能力，又解决了纯 Cascades 在 15 表以上连接时规则重复派生的组合爆炸问题。

---

## 参考资料

1. Patricia G. Selinger, Morton M. Astrahan, Donald D. Chamberlin, Raymond A. Lorie, Thomas G. Price. *Access Path Selection in a Relational Database Management System* (System R). SIGMOD 1979.
2. Goetz Graefe. *The Cascades Framework for Query Optimization*. IEEE Data Engineering Bulletin, 1995.
3. Thomas Neumann, Alfons Kemper. *Unnesting Arbitrary Queries*. BTW 2015.
4. Guido Moerkotte, Thomas Neumann. *Dynamic Programming Strikes Back* (DPhyp). SIGMOD 2008.
5. CMU 15-721 (Spring 2024), *Advanced Database Systems — Lectures #13–#15: Query Optimization & Cascades*. https://15721.courses.cs.cmu.edu/spring2024/
6. Apache Doris Nereids Optimizer Architecture & StarRocks Cost-Based Optimizer (CBO) Official Documentation.

---

> [返回模块总览](./README.md) · [上一篇](./05-核心物理算子与通信：Hash-Join、聚合与Shuffle.md) · [下一篇](./07-基数估计、代价模型与自适应执行（AQE）.md)
