# 07 基数估计、代价模型与自适应执行（AQE）

> [返回模块总览](./README.md) · [上一篇](./06-查询优化器内核：逻辑重写、RBO与Cascades-CBO.md) · [下一部分：现代 OLAP 与 ClickHouse](../04-OLAP现代架构与ClickHouse/01-OLTP与OLAP架构取舍.md)

在数据库内核的三个优化支柱中——**搜索枚举算法（Search）**、**代价模型（Cost Model）** 与 **基数估计（Cardinality Estimation）**——工程界有一个经受过无数次线上事故检验的共识：**“优化器选错执行计划，90% 以上都死在基数估计。”**

Viktor Leis 等人在 VLDB 2015 经典论文 *How Good Are Query Optimizers, Really?* 中，使用真实 IMDB 电影数据集（Join Order Benchmark, JOB）对 PostgreSQL、HyPer 及多款主流商业数据库做了系统评测，得出了两个震撼结论：
1. 在多表关联与多条件过滤查询中，主流优化器的基数估计误差动辄高达 **$10^2$ 到 $10^4$ 倍**，且随着连接表数增加呈指数级放大；
2. 只要给优化器喂入准确的真实行数（True Cardinality），哪怕代价模型公式相当粗糙，各家引擎也几乎都能稳定挑出接近最优的执行计划。

本章拆解数据库统计信息的底层结构、标准基数估算公式、三大经典失效陷阱与一次完整线上事故算账，并系统梳理现代数据库的四大演进补救手段。

---

## 7.1 代价模型解剖：为什么行数估错 100 倍会引发灾难

在 Cascades 或 System R 搜索空间里，物理算子的总代价本质上是硬件资源消耗的加权和：

$$\text{Cost} = w_{\text{io}} \cdot N_{\text{pages}} + w_{\text{cpu}} \cdot N_{\text{tuples}} + w_{\text{net}} \cdot B_{\text{shuffle}} + w_{\text{mem}} \cdot M_{\text{build}}$$

其中 $N_{\text{pages}}$（磁盘页读写数）、$N_{\text{tuples}}$（算子处理行数）、$B_{\text{shuffle}}$（跨节点网络字节数）与 $M_{\text{build}}$（哈希表构建内存），**全部直接或间接正比于输入与中间结果的估算基数（Estimated Cardinality）**。

不同架构数据库对各项权重参数的标定也反映了其硬件假设差异：

| 权重参数 | 单机 OLTP 典型设定（以 PostgreSQL 为例） | 分布式 MPP OLAP 典型设定（StarRocks / Doris Nereids） | 工程调优含义 |
| --- | --- | --- | --- |
| **磁盘 I/O 权重 $w_{\text{io}}$** | `seq_page_cost = 1.0`，`random_page_cost = 4.0`（NVMe SSD 生产环境常调低至 `1.1–1.2`） | 按列式扫描字节数与压缩率折算（列存顺序扫描权重较低） | 若 SSD 上未调低 `random_page_cost`，优化器会过度抗拒索引扫描 |
| **CPU 权重 $w_{\text{cpu}}$** | `cpu_tuple_cost = 0.01`，`cpu_operator_cost = 0.0025` | 结合向量化批处理、哈希计算与表达式求值成本加权 | 当数据全在内存缓冲池时，CPU 权重成为连接算法胜负手 |
| **网络权重 $w_{\text{net}}$** | 单机为 $0$ | 显著高于本地 CPU 权重（Broadcast 乘以节点数 $N$） | 决定优化器倾向本地 Colocate、小表广播还是双表 Shuffle |
| **内存惩罚 $w_{\text{mem}}$** | 受 `work_mem` 约束，超限时叠加外排/溢写惩罚 | 对 Build 端哈希表体积施加惩罚，优先用小表做 Build | 避免把大表错放右侧构建巨型哈希表引发 Spill 或 OOM |

然而，正如 Leis 等人在 JOB 基准中揭示的：微调权重系数最多改善 10%–30%，真正决定计划生死的仍然是输入给代价公式的**基数估计精度**——而且误差在多表连接中会呈链式放大：

| 查询连接规模 | 典型单列估算误差 | 多表级联后的中位 / 长尾基数误差 | 对执行计划的实际冲击 |
| --- | --- | --- | --- |
| **单表多条件过滤** | $1.5\times \sim 10\times$ | 相关列触发 $10^2\times$ 低估 | 索引扫描与顺序全表扫决策反转 |
| **2–3 表连接** | 单表误差相乘 | 常出现 $10^2\times \sim 10^3\times$ 偏移 | Build/Probe 左右颠倒、Broadcast 误选 |
| **5–10 表星型/雪花连接** | 缺乏多表联合统计 | 长尾误差可达 $10^4\times \sim 10^6\times$ | 连接顺序完全崩坏，产生巨型中间笛卡尔积 |

换句话说，代价模型就像一台精密天平，而基数估计是放上托盘的砝码。一旦上游算子的估算行数偏小 100 倍，天平就会在关键临界点上发生灾难性翻转：

- **分布式 MPP 场景（Broadcast Join 变 OOM 杀手）**：假设优化器误判维表过滤后只有 5,000 行（约 2 MB），果断选择 **Broadcast Join** 将其全量广播给 32 个计算节点；而真实数据其实是 50 万行（约 200 MB），甚至在关联放大后达到 2 GB。32 节点瞬间承受 $32 \times 2\text{ GB} = 64\text{ GB}$ 广播流量，且每个节点本地同时构建 2 GB 哈希表，直接击穿单机内存引发 **Worker OOM**。
- **单机 OLTP 场景（索引扫描退化成随机回表灾难）**：在 PostgreSQL / MySQL 中，优化器误判 `WHERE` 条件仅命中 200 行，于是放弃顺序全表扫描（SeqScan），选定二级索引扫描加 **Nested Loop Join**；实际运行时却命中了 20 万行，引发 20 万次随机回表 I/O 与 20 万次内表循环探测，查询耗时从 50 毫秒暴涨至数十分钟。

---

## 7.2 数据库如何维护与计算统计信息

由于编译 SQL 时不可能真正把几十亿行数据全扫一遍，数据库通过后台或手动执行的 `ANALYZE` 命令预先收集表级与列级元数据摘要（Catalog Statistics），核心由三大数据结构构成。

### 7.2.1 等宽直方图（Equi-Width）vs 等深直方图（Equi-Depth）

直方图用于刻画非均匀列的数值分布。假设 `orders.amount` 有 **100,000 行** 订单，其中 80%（80,000 行）集中在小额区间 `[0, 100]`，其余 20% 稀疏分布在 `[100, 10000]`。现在把数据分成 4 个桶：

| 直方图类型 | 分桶规则 | 4 个桶的边界与桶内行数 | 估算 `amount BETWEEN 0 AND 25` 的精度 |
| --- | --- | --- | --- |
| **等宽直方图（Equi-Width）** | 区间长度相等（每桶宽 2,500） | `[0, 2500]`: 91,000 行；`[2500, 5000]`: 4,000 行；`[5000, 7500]`: 3,000 行；`[7500, 10000]`: 2,000 行 | 桶 1 跨度太大，线性插值算出 $\frac{25}{2500} \times 91000 \approx 910\text{ 行}$（真实值可能高达 20,000 行，**误差超 20 倍**） |
| **等深直方图（Equi-Depth）** | 每桶行数相等（每桶 25,000 行） | `[0, 30]`: 25,000 行；`[30, 62]`: 25,000 行；`[62, 95]`: 25,000 行；`[95, 10000]`: 25,000 行 | 落在极精细的桶 1 `[0, 30]` 内，插值算出 $\frac{25}{30} \times 25000 \approx 20{,}833\text{ 行}$（**误差不到 5%**） |

**核心结论**：真实业务数据几乎都服从长尾或倾斜分布。**等深直方图（PostgreSQL、MySQL 8、StarRocks、Apache Doris 默认采用）** 自动把更多桶分辨率倾注在数据最密集的热点区间，显著压低了单个桶内的最大误差上界。

### 7.2.2 MCV（高频值清单）与 HyperLogLog（低内存 NDV 估算）

仅靠等深直方图仍然难以应对极端点倾斜（例如 `status = 'COMPLETED'` 一项就占 82% 的行数，会霸占多个等深桶）。因此现代数据库（如 PostgreSQL `pg_stats`、Apache Doris）普遍将直方图与另外两项紧凑结构组合使用：

- **MCV（Most Common Values，高频值清单）**：单独挑出出现频率最高的 Top-$K$（例如 $K = 100$）个值，精确记录 `(value, frequency)`；再把剔除 MCV 后的剩余长尾数据构建成等深直方图。这样热点等值查询可以直接查表获得近乎 100% 精准的选择率。
- **HyperLogLog（HLL，去重基数估算）**：计算精确的去重值个数 **NDV（Number of Distinct Values）** 在百亿行大表上需要昂贵的排序或巨型哈希表；借助 Flajolet 等人提出的 HyperLogLog 算法，每个元素经过 64-bit 哈希后，用低 $p$ 位选中 $m = 2^p$ 个寄存器中的一个（典型取 $p = 14 \Rightarrow m = 16{,}384$ 个 6-bit 寄存器，总内存仅占 **12 KB**），用剩余高位统计前导零个数最大值，最后对 $m$ 个寄存器求调和平均数得出基数估计，理论标准误差仅：
  $$\sigma \approx \frac{1.04}{\sqrt{m}} = \frac{1.04}{128} \approx 0.81\%$$
  更妙的是，分布式 MPP 引擎（StarRocks / Apache Doris / ClickHouse）只需在每个 Tablet 或 Segment 上独立维护一份 12 KB HLL 摘要，聚合全局表 NDV 时只需把各分片的寄存器数组逐位取 `max()`，即可实现零精度损失的分布式无锁合并。

在 PostgreSQL 中，查询系统视图 `pg_stats` 可以直观看到优化器真正握在手里的全套列级统计信息（StarRocks / Apache Doris 则通过 `SHOW COLUMN STATS table_name` 查看同类列摘要）：

```sql
-- 查看 car_orders 表 brand 与 amount 列的元数据统计快照
SELECT attname, null_frac, avg_width, n_distinct,
       most_common_vals, most_common_freqs, histogram_bounds
FROM pg_stats
WHERE tablename = 'car_orders' AND attname IN ('brand', 'amount');
```

| 关键字段 | 含义与编码约定 | 优化器如何使用它 |
| --- | --- | --- |
| `null_frac` | 列中 `NULL` 值占比（0.0–1.0） | 估算 `IS NULL`、`IS NOT NULL` 与连接空值过滤率 |
| `avg_width` | 列平均物理字节宽度 | 计算哈希表 Build 内存占用与 Exchange Shuffle 网络字节数 |
| `n_distinct` | 正数表示绝对 NDV；负数（如 `-0.8`）表示占总行数的比例 | 等值过滤与 Equi-Join 基数估算的核心分母 |
| `most_common_vals / freqs` | Top-$K$ 高频值列表及其精确频率 | 优先命中热点等值过滤，规避直方图倾斜误差 |
| `histogram_bounds` | 剔除 MCV 后的等深直方图分桶边界数组 | 区间范围谓词（`<`、`>`、`BETWEEN`）线性插值依据 |

### 7.2.3 标准选择率与基数估算公式

记表 $T$ 总行数为 $|T|$，谓词 $P$ 的选择率（Selectivity）为 $S(P) \in [0, 1]$，估算基数 $\text{Card} = |T| \cdot S(P)$。优化器默认采用一套经典概率公式：

| 谓词或操作类型 | 经典选择率 / 基数估算公式 | 隐含的数学前提假设 |
| --- | --- | --- |
| **等值过滤 `col = c`** | 命中 MCV 取精确 $f(c)$；未命中则取 $\frac{1 - \sum f_{\text{MCV}}}{\text{NDV} - K}$（简化为 $\frac{1}{\text{NDV}}$） | 非 MCV 值在剩余域内均匀分布 |
| **范围过滤 `a <= col <= b`** | 累加全覆盖的等深桶占比 + 边界桶内线性插值 $\frac{x - \text{low}}{\text{high} - \text{low}} \cdot \frac{1}{B}$ | 单个直方图桶内部均匀分布 |
| **合取 `P1 AND P2`** | $S(P_1 \land P_2) = S(P_1) \cdot S(P_2)$ | **列间相互独立假设**（最致命！） |
| **析取 `P1 OR P2`** | $S(P_1 \lor P_2) = S(P_1) + S(P_2) - S(P_1) \cdot S(P_2)$ | 列间相互独立假设 |
| **等值连接 `A ⋈ B`（`A.k = B.k`）** | $\text{Card}(A \bowtie B) \approx \frac{|A| \cdot |B|}{\max(\text{NDV}(A.k), \text{NDV}(B.k))}$ | **值域包含假设**（小 NDV 键集完全包含于大 NDV 键集内）与键均匀分布 |

> **推导直觉**：为什么等值连接的分母是 $\max(\text{NDV}(A.k), \text{NDV}(B.k))$？假设 $A$ 是外键订单表（$\text{NDV} = 100$ 万），$B$ 是主键用户表（$\text{NDV} = 100$ 万，每用户 1 行）。对 $A$ 中任意一行，它在 $B$ 中恰好命中 1 行的概率是 $\frac{1}{\text{NDV}(B.k)}$，总结果行数为 $|A| \cdot |B| / \max(10^6, 10^6) = |A|$，完美符合主键-外键关联直觉。

---

## 7.3 三大经典估算失效陷阱与完整事故走查

上述公式在数学上极其优雅，但现实世界的数据几乎每天都在公然违背它们背后的三个假设：**独立性假设、均匀性假设、以及统计信息实时性假设**。

### 7.3.1 陷阱一：独立性假设灾难（100 倍低估事故完整走查）

假设有一张 **1,000 万行** 的汽车销售订单表 `car_orders`，需要和 **5,000 万行** 的明细表 `order_items` 做关联分析：

```sql
SELECT i.part_category, SUM(i.price)
FROM car_orders o
JOIN order_items i ON o.order_id = i.order_id
WHERE o.brand = 'BMW' AND o.model = 'X5'
GROUP BY i.part_category;
```

单列统计信息（极其准确，刚刚跑完 `ANALYZE`）显示：
- `brand = 'BMW'` 的选择率 $S(\text{brand}=\text{'BMW'}) = 1\%$ $\Rightarrow$ 单独命中 **100,000 行**；
- `model = 'X5'` 的选择率 $S(\text{model}=\text{'X5'}) = 0.2\%$ $\Rightarrow$ 单独命中 **20,000 行**。

**真实业务世界**：汽车型号 `X5` 与品牌 `BMW` 存在强函数依赖（`model = 'X5' ⇒ brand = 'BMW'`），市场上所有 `X5` 都是宝马。因此同时满足两个条件的真实行数是：

$$\text{Actual Card} = \min(100{,}000,\ 20{,}000) = \mathbf{20{,}000\text{ 行}}$$

**优化器的单列独立性估算**：由于优化器只分别保存了 `brand` 和 `model` 各自的单列直方图，它天真地把两个条件相乘：

$$\text{Estimated Card} = 10^7 \times 0.01 \times 0.002 = \mathbf{200\text{ 行}}$$

**结果：足足低估了 100 倍！** 如果再叠加第三个关联列（例如 `engine_series = 'B58'`），低估倍数会瞬间滚雪球到 **10,000 倍**！紧接着，这场 100 倍误差在下游执行计划中引爆了连锁事故：

| 对比维度 | 优化器以为的世界（200 行） | 线上真实的世界（20,000 行 + 宽表载荷） | 线上故障现象 |
| --- | --- | --- | --- |
| **MPP 分布式选型** | 误判左侧仅 ~40 KB，强行选 **Broadcast Join** 广播给 32 个节点 | 真实中间数据大 100 倍，叠加关联放大后各节点重复构建巨型哈希表 | 集群网络瞬间打满、单个 Worker 内存超限 **OOM Kill** |
| **单机 OLTP 选型** | 误判外层仅 200 行，选 **Nested Loop Join** 驱动 200 次索引探查 | 外层实际驱动 **20,000 次** 内表随机索引探查（若每单关联 10 条明细则产生 20 万次随机读） | 原本 100 ms 的 Hash Join 退化成耗时 **30+ 秒** 的慢查询 |

在生产排障现场，执行 `EXPLAIN ANALYZE` 时会一眼看到这种触目惊心的“估 200 行、实跑 20,000 行”典型指纹：

```text
-- 事故现场（独立性假设触发 100x 低估 -> 误选 Nested Loop Join，耗时 31.4 秒）
Nested Loop  (cost=14.50..1820.30 rows=2000 width=32) (actual time=0.45..31420.18 rows=200000 loops=1)
  -> Index Scan on car_orders o  (cost=0.43..310.20 rows=200 width=8) (actual time=0.12..145.60 rows=20000 loops=1)
       Filter: ((brand = 'BMW') AND (model = 'X5'))
  -> Index Scan on order_items i (cost=0.56..7.45 rows=10 width=24) (actual time=1.54..1.56 rows=10 loops=20000)
       Index Cond: (order_id = o.order_id)

-- 修复统计信息后（准确估算 20,000 行 -> 自动切换并行 Hash Join，耗时 0.19 秒，加速 165 倍）
Hash Join  (cost=8420.00..42150.00 rows=200000 width=32) (actual time=42.10..191.40 rows=200000 loops=1)
  Hash Cond: (i.order_id = o.order_id)
```

对比两个计划的 `cost` 与 `actual time` 可以发现极具讽刺意味的现象：在优化器眼中，出错的 `Nested Loop` 代价只有 `1,820`（远低于 `Hash Join` 的 `42,150`），但真实耗时却是后者的 **165 倍**——不是代价公式算错了，而是 `rows=200` 这个源头错误把整个代价天平彻底推翻了。

### 7.3.2 陷阱二：均匀性与值域包含假设失效

- **时间与状态的隐性相关**：电商订单表保存了 3 年历史数据，其中 `status = 'PENDING'`（待支付）占比 0.5%，而 `created_at >= NOW() - INTERVAL 1 DAY` 占比 0.1%。按均匀性假设，优化器以为“今天的待支付订单”只有 $0.5\% \times 0.1\% = 0.0005\%$；但实际上所有待支付订单**100% 集中在最近 24 小时**，真实行数比估算大上千倍！
- **值域不相交（违背 Containment 假设）**：表 $A$ 存的是 2024 年归档订单，表 $B$ 存的是 2026 年新注册用户。两张表 `user_id` 的 NDV 都很高，公式 $\frac{|A| \cdot |B|}{\max(\text{NDV}_A, \text{NDV}_B)}$ 估出上百万行结果，实际交集几乎为 **0 行**，白白把本来应该放最前面做过滤的连接推到了连接树最顶层。

### 7.3.3 陷阱三：过时统计信息与“刚导入大表未 ANALYZE”

在生产运维中，最常见也最容易预防的事故来自 **统计信息陈旧或缺失**：

1. **冷启动空表陷阱**：通过 `CREATE TABLE` 建完新表后直接批量 `COPY` / `Stream Load` 导入 5,000 万行数据，尚未触发自动或手动 `ANALYZE`。元数据目录仍记录该表为 **0 行**（或默认极小兜底行数），优化器把一张 5,000 万行的大事实表当成 10 行小表四处广播，瞬间拖垮整个集群。
2. **递增主键/时间列的直方图越界（Ascending Key Problem）**：昨天凌晨 2 点跑完的 `ANALYZE` 记录 `created_at` 的最大值是 `'2026-06-01 02:00:00'`。到了下午，业务高频查询 `WHERE created_at >= '2026-06-01 12:00:00'`——这个过滤区间完全落在了直方图记录的 `[min, max]` 之外！部分老版本优化器会直接给出接近 0 的选择率，导致“查今天最新热数据”的报表反而走错索引。

> **千万级大表的自动 `ANALYZE` 盲区**：PostgreSQL 默认的 `autovacuum_analyze_scale_factor = 0.1`（变更比例达 10% 才触发自动分析）。对于一张 1 亿行的流水表，这意味着必须新增或修改 **1,000 万行** 才会触发下一次自动统计刷新！在高速写入的大表上，往往需要为单表显式调低该阈值（如 `ALTER TABLE car_orders SET (autovacuum_analyze_scale_factor = 0.01)`），或在 OLAP 引擎（StarRocks / Apache Doris）的批量 ETL 导入任务末尾显式追加轻量级分区统计收集。

---

## 7.4 现代数据库的四大补救与演进手段

既然静态单列统计信息在数学上存在天然盲区，过去十年间，学术界与开源数据库工业界发展出了四层层层递进的补救体系。

### 7.4.1 多列联合统计信息（Extended / Multi-Column Statistics）

针对 `brand` 与 `model` 这类明确存在业务关联的列，PostgreSQL（10+ 持续增强至 18）提供了显式的 **扩展多列统计信息**，允许 DBA 直接把列间相关性写进元数据目录：

```sql
-- 在 PostgreSQL 中为强相关列创建联合统计信息
CREATE STATISTICS stat_car_brand_model (dependencies, ndistinct, mcv)
ON brand, model FROM car_orders;

ANALYZE car_orders;
```

- `dependencies`：记录列间函数依赖程度 $d \in [0, 1]$（例如 `model => brand` 测得 $d \approx 1.0$）。优化器再次遇到 `brand = 'BMW' AND model = 'X5'` 时，不再把两个选择率直接相乘，而是套用条件依赖修正公式：
  $$S(\text{brand} \land \text{model}) = S(\text{model}) \cdot \Big[d + (1 - d) \cdot S(\text{brand})\Big]$$
  代入 $d = 1.0$、$S(\text{model}) = 0.002$、$S(\text{brand}) = 0.01$，瞬间算出联合选择率 $0.002 \times [1.0 + 0] = 0.002$，将估算行数从 **200 行精准拉回 20,000 行**！
- `ndistinct`：记录 `(brand, model)` 组合去重数，修复 `GROUP BY brand, model` 的分组基数高估（避免高估导致过度分配聚合内存）。
- `mcv`：记录高频多列值组合的真实联合频率，彻底根治组合条件倾斜（即使两列并非严格函数依赖，只要某组高频搭配显著偏离独立乘积也能精准捕捉）。

### 7.4.2 运行时动态采样（Dynamic Sampling）

当遇到刚导入尚未 `ANALYZE` 的新表、复杂表达式（如 `WHERE LOWER(email) LIKE '%@example.com'`）或未建联合统计的多列组合条件时，Oracle、StarRocks 与 Apache Doris 支持在 **查询编译期执行毫秒级动态采样**：随机抽取目标表的几十个数据页（如 32–128 个块或少量 Tablet 样本），直接把真实 `WHERE` 谓词跑在样本上测出经验选择率。虽然多花了 5–20 毫秒编译时间，却能把 100 倍的估算离谱误差压低到 2 倍以内，对耗时数秒的分析查询极其划算。

动态采样的工程边界同样清晰：
- **对中低选择率谓词极准**：当条件真实命中率在 $0.5\%$ 以上时，抽样 10,000 行即可获得稳定的统计显著命中数，完美捕捉单表内任意数量列之间的隐式相关性。
- **对极低选择率点查存在零命中陷阱**：如果某个精确过滤在 10 亿行表里只命中 50 行（选择率 $5 \times 10^{-8}$），抽样 1 万行几乎必然命中 0 行。因此现代引擎不会把“样本命中 0 行”直接当成 0 行估算，而是平滑回退到单列直方图/NDV 估算或设置最小安全下界（如至少估算为总行数的 $1 / N_{\text{sample}}$）。
- **跨表多跳 Join 难以直接采样**：仅靠对单表抽样无法低成本观测 5 表连接后的交集大小（样本各自独立抽取后几乎无法撞上相同的连接键），跨表偏差仍需依靠 AQE 接力兜底。

### 7.4.3 自适应查询执行（AQE, Adaptive Query Execution）

如果说联合统计与动态采样仍在试图“把编译期猜得更准”，那么 **自适应查询执行（AQE，由 Apache Spark SQL 3.x 发扬光大，并逐步被 Trino、StarRocks 等现代 MPP 引擎吸收）** 则从根本上打破了“编译完就永不修改计划”的旧范式：

**核心思想**：既然上游 Stage 执行完、数据写到 **Shuffle 边界（Materialization Point）** 时，引擎已经拿到了**100% 精确的真实行数与字节大小**，为什么不顺手用这份真实数据，现场重新优化剩下的未执行阶段？

```mermaid
flowchart LR
    S1["Stage 1: Scan + Filter + Shuffle Write"] --> Stat["汇总 Shuffle 边界真实统计 (字节数与分区分布)"]
    Stat --> ReOpt{"AQE 运行时重优化器"}
    ReOpt -->|"过滤后真实体积 <= 10MB"| F1["动态降级: Shuffle Join -> Broadcast Join"]
    ReOpt -->|"出现大量空/极小分区"| F2["动态合并: Coalesce 细碎 Shuffle 分区"]
    ReOpt -->|"单分区体积达 4GB (倾斜)"| F3["动态拆分: 切分倾斜分区并复制对端匹配块"]
    F1 --> S2["执行优化后的 Stage 2 物理计划"]
    F2 --> S2
    F3 --> S2
```

AQE 精准命中了分布式执行最痛的三大病灶：
1. **动态降级 Broadcast Join**：编译期保守选了 Sort-Merge / Hash Shuffle Join，运行完上游过滤后发现某侧真实输出仅 8 MB，立刻原地改写为 Broadcast Join，省掉大表的全网 Shuffle；
2. **动态合并过小分区（Coalesce Partitions）**：防止默认 `200` 或 `1000` 个 Shuffle 分区在过滤后变成上千个几 KB 的空任务，消除海量调度与小文件开销；
3. **动态拆分倾斜分区（Skew Join Optimization）**：实时检测到某个 Shuffle 分区远大于中位数（例如 4 GB vs 平均 50 MB），自动将其劈成 20 个子任务并行处理，彻底消灭长尾卡顿。

### 7.4.4 执行反馈闭环（Query Feedback）与工程调优核查清单

从早期 IBM DB2 的 **LEO（LEarning Optimizer）** 到现代 SQL Server 的 **Memory Grant & Cardinality Feedback**，再到近年来学术界探索的 **Learned Cardinality Estimation（学习型基数估计）**，数据库正在尝试把上一次查询执行中观测到的“估算行数 vs 真实行数”偏差自动回写缓存，用来校准后续同类查询。不过在生产内核中，深度神经网络估算仍面临数据更新漂移（Drift）与高尾延迟挑战，短期内依然是 **直方图 + HLL + 联合统计 + AQE** 的辅助补充。

四种现代补救手段在适用边界、开销与工业成熟度上的横向对比如下：

| 补救手段 | 核心作用时机 | 主要解决的失效场景 | 额外开销 | 工业界代表实现 |
| --- | --- | --- | --- | --- |
| **多列联合统计信息** | 离线 `ANALYZE` 阶段 | 单表强相关多列过滤与组合 `GROUP BY` | 极低（仅增加少量 `ANALYZE` 耗时与元数据） | PostgreSQL 10–18、MySQL、SQL Server |
| **运行时动态采样** | 查询编译期（毫秒级） | 未 `ANALYZE` 新表、复杂表达式与 UDF 过滤 | 低（每次编译多花 5–20 ms 抽样 I/O） | Oracle、StarRocks、Apache Doris |
| **自适应查询执行（AQE）** | 执行期 Shuffle 边界 | 多表级联估算偏差、运行期数据倾斜、小分区 | 极低（复用已有物化点统计，无额外扫描） | Apache Spark SQL 3.x、Trino、现代 MPP |
| **执行反馈 / 学习型估计** | 跨查询历史闭环 | 重复高频报表模板的持续误差校准 | 中（需防数据漂移导致的计划震荡） | IBM DB2 LEO、SQL Server Feedback |

在日常线上 SQL 慢查询排障时，可按以下 **4 步工程核查清单** 快速定位并修复基数估计问题：

1. **先看 `EXPLAIN ANALYZE` 的行估偏差**：逐层对比每个算子的 `Estimated Rows` 与 `Actual Rows`。只要某层出现 $>10\times$ 偏差且紧跟着 Join 类型切换或 OOM，根因基本就是基数估计失效。
2. **核查统计信息新鲜度与自动 `ANALYZE`**：确认大批量导入（Bulk Load / ETL）后是否及时触发了表统计刷新，排查递增时间列是否发生直方图越界。
3. **用多列统计信息治本**：对于频繁共同出现在 `WHERE` 或 `GROUP BY` 中的强相关业务列（如省市、品牌型号、状态与时间），优先通过 `CREATE STATISTICS` 补齐联合统计，让优化器自主恢复正确决策。
4. **审慎使用 Optimizer Hint 兜底**：仅在统计手段暂时无法覆盖的紧急故障或极端复杂关联下，才临时使用优化器提示锁定分布式连接策略，并务必建立跟踪清理机制：

```sql
-- 应急兜底示例（StarRocks / Apache Doris 语法）：强制双表按连接键 Hash Shuffle，避免误选 Broadcast OOM
SELECT /*+ SHUFFLE */ i.part_category, SUM(i.price)
FROM car_orders o
JOIN [shuffle] order_items i ON o.order_id = i.order_id
WHERE o.brand = 'BMW' AND o.model = 'X5'
GROUP BY i.part_category;
```

必须牢记：**Hint 是止血绷带而非长期架构**。随着业务数据量持续膨胀，今天救命的 `BROADCAST` Hint 半年后很可能反过来成为引爆全集群 OOM 的定时炸弹；唯有持续完善的统计信息收集与自适应执行引擎，才是查询优化长期稳定的护城河。

---

## 参考资料

1. Viktor Leis, Andrey Gubichev, Atanas Mirchev, Peter Boncz, Alfons Kemper, Thomas Neumann. *How Good Are Query Optimizers, Really?* VLDB 2015 (Join Order Benchmark / JOB).
2. Yannis E. Ioannidis. *The History of Histograms (abridged)*. VLDB 2003.
3. Philippe Flajolet, Éric Fusy, Olivier Gandouet, Frédéric Meunier. *HyperLogLog: the analysis of a near-optimal cardinality estimation algorithm*. AofA 2007.
4. CMU 15-721 (Spring 2024), *Advanced Database Systems — Lecture #16: Cost Models & Cardinality Estimation*. https://15721.courses.cs.cmu.edu/spring2024/
5. PostgreSQL Official Documentation, *Multivariate Statistics Examples (`CREATE STATISTICS`)*. https://www.postgresql.org/docs/current/multivariate-statistics-examples.html
6. Apache Spark Documentation, *Adaptive Query Execution (AQE)*; StarRocks & Apache Doris Statistics Collection Guides.

---

> [返回模块总览](./README.md) · [上一篇](./06-查询优化器内核：逻辑重写、RBO与Cascades-CBO.md) · [下一部分：现代 OLAP 与 ClickHouse](../04-OLAP现代架构与ClickHouse/01-OLTP与OLAP架构取舍.md)
