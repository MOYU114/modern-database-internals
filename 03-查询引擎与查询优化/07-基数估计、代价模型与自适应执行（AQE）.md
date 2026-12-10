# 07 基数估计、代价模型与自适应执行（AQE）

> [返回模块总览](./README.md) · [上一篇：查询优化器内核：逻辑重写、RBO 与 Cascades CBO](./06-查询优化器内核：逻辑重写、RBO与Cascades-CBO.md) · [下一部分：现代 OLAP 与 ClickHouse](../04-OLAP现代架构与ClickHouse/01-OLTP与OLAP架构取舍.md)

上一章我们见识了查询优化器的“最强大脑”——RBO 免费瘦身、Cascades 抽屉压缩加分支定界、DPhyp 超图毫秒选路。可做过线上数据库运维的人心里都会嘀咕一句：**优化器算法都这么神了，为什么线上还是隔三差五选出慢几百倍、甚至把节点直接打 OOM 的灾难计划？**

答案扎心又简单：数据库优化有三大支柱——**搜索算法（Search）**、**代价模型（Cost Model）** 与 **基数估计（Cardinality Estimation，猜每一步剩多少行）**，而工业界用无数次 P0 事故换来的共识只有一句话——**“优化器选错计划，90% 以上都死在猜错了行数。”**

这一章我们就顺着四个问题，把这件事彻底扒干净：为什么行数猜错 100 倍就会酿成大祸？数据库到底靠什么“闭着眼睛猜行数”？“宝马 X5”是怎么让优化器原地翻车的？以及猜不准时，现代数据库靠哪四大招数自救。

---

## 7.1 优化器明明很聪明，为什么线上还是隔三差五选出灾难计划？

2015 年，Viktor Leis 等人在 VLDB 经典论文 *How Good Are Query Optimizers, Really?* 里，用真实 IMDB 电影数据集（Join Order Benchmark, JOB）把 PostgreSQL、HyPer 和多家商业数据库拉上考场，测出了两个震撼业界的结果：

1. 多表关联叠加多条件过滤时，主流优化器猜出来的行数，动辄和真实值差出 **$10^2$ 到 $10^4$ 倍**，而且连的表越多、误差滚雪球越离谱；
2. 只要把每一步的**真实行数（True Cardinality）**喂给优化器，哪怕代价公式写得相当粗糙，各家数据库几乎都能稳稳挑出接近最优的执行计划！

换个生活画面立刻秒懂：优化器就像顶级导航软件，代价模型是算油费和过路费的计算器，而基数估计就是实时路况——**如果路况系统把早高峰堵死 2 万辆车的高架路，误报成只有 200 辆车的畅通空路，再聪明的导航也会一脚把你导进死胡同！**

看看 Cascades / System R 用来打分的物理代价公式就明白为什么了：

$$\text{Cost} = w_{\text{io}} \cdot N_{\text{pages}} + w_{\text{cpu}} \cdot N_{\text{tuples}} + w_{\text{net}} \cdot B_{\text{shuffle}} + w_{\text{mem}} \cdot M_{\text{build}}$$

磁盘页数 $N_{\text{pages}}$、处理行数 $N_{\text{tuples}}$、网络传输字节数 $B_{\text{shuffle}}$ 和哈希表内存 $M_{\text{build}}$，**全盘正比于估算行数**。不同架构数据库只是按硬件特性微调了这四个权重：

| 权重参数 | 单机 OLTP 典型设定（以 PostgreSQL 为例） | 分布式 MPP OLAP 典型设定（StarRocks / Doris Nereids） | 工程调优含义 |
| --- | --- | --- | --- |
| **磁盘 I/O 权重 $w_{\text{io}}$** | `seq_page_cost = 1.0`，`random_page_cost = 4.0`（NVMe SSD 生产常调低至 `1.1–1.2`） | 按列式扫描字节数与压缩率折算（列存顺序扫描权重较低） | SSD 上若不调低 `random_page_cost`，优化器会过度抗拒索引扫描 |
| **CPU 权重 $w_{\text{cpu}}$** | `cpu_tuple_cost = 0.01`，`cpu_operator_cost = 0.0025` | 结合向量化批处理、哈希计算与表达式求值成本加权 | 数据全在内存缓冲池时，CPU 权重成为连接算法胜负手 |
| **网络权重 $w_{\text{net}}$** | 单机为 $0$ | 远高于本地 CPU 权重（Broadcast 乘以节点数 $N$） | 决定倾向本地 Colocate、小表广播还是双表 Hash Shuffle |
| **内存惩罚 $w_{\text{mem}}$** | 受 `work_mem` 约束，超限时叠加外排/溢写惩罚 | 对 Build 端哈希表体积加罚，优先挑小表做 Build | 防止把大表错放右侧建巨型哈希表引发 Spill 或 OOM |

微调这些权重最多省 10%–30%，真正致命的是放上天平的“砝码”错了几个数量级，而且每过一层 `JOIN` 都在链式放大：

| 查询连接规模 | 典型单列估算误差 | 多表级联后的中位 / 长尾误差 | 对执行计划的实际冲击 |
| --- | --- | --- | --- |
| **单表多条件过滤** | $1.5\times \sim 10\times$ | 相关列触发 $10^2\times$ 低估 | 索引扫描与顺序全表扫决策反转 |
| **2–3 表连接** | 单表误差相乘 | 常出现 $10^2\times \sim 10^3\times$ 偏移 | Build/Probe 左右颠倒、Broadcast 误选 |
| **5–10 表星型/雪花连接** | 缺乏多表联合统计 | 长尾误差可达 $10^4\times \sim 10^6\times$ | 连接顺序完全崩坏，炸出巨型中间结果 |

一旦上游低估 100 倍，天平瞬间翻车：
- **分布式 MPP 惨案（Broadcast 变 OOM 杀手）**：优化器以为维表过滤后只有 5,000 行（约 2 MB），自信选了 **Broadcast Join** 广播给 32 个节点；真实却有 50 万行（约 200 MB），叠加关联放大到 2 GB——全网瞬间砸下 $32 \times 2\text{ GB} = 64\text{ GB}$ 广播流量，32 台机器同时建 2 GB 哈希表，直接击穿内存触发 **Worker OOM**！
- **单机 OLTP 惨案（索引扫描变随机回表地狱）**：PostgreSQL / MySQL 误以为 `WHERE` 只命中 200 行，于是放弃顺序扫、选了二级索引加 **Nested Loop Join**；实际跑出 20 万行，触发 20 万次随机回表 I/O 和 20 万次内表探测，耗时从 50 毫秒暴涨到几十分钟。

---

## 7.2 数据库靠什么“闭着眼睛猜行数”？直方图、MCV 与 HyperLogLog

编译一条 SQL 只有几毫秒，肯定不能把几十亿行表先扫一遍再定计划。因此数据库会提前给每张表维护三份总共只有几十 KB 的轻量级“数据小抄”（Catalog Statistics）。在直接看优化对比之前，先用三句话认清它们各自是谁、专门解决什么问题：

### 7.2.1 先认识三份“数据小抄”：各自解决哪类猜测难题？

| 统计结构 | 一句话本质 | 专门回答什么问题 | 典型内存体积 |
| --- | --- | --- | --- |
| **直方图（Histogram）** | 把整列值域切成 $B$ 个区间桶，记录每桶的数据占比 | 范围条件（如 `amount BETWEEN 0 AND 25`、`age > 30`）会命中多少行？ | 几 KB（通常 100～256 桶） |
| **高频值列表（MCV）** | 单独拎出出现频率最高的 Top-$K$ 个“大户”精确记账 `(值, 占比)` | 严重倾斜的热点等值条件（如 `status = 'PAID'` 占 82%）到底有多少行？ | 几 KB（通常 Top 100 项） |
| **HyperLogLog（HLL）** | 一种极省内存的概率去重计数器（Sketch） | 整列共有多少个不同值（**NDV**，估算 `JOIN` 放大率与 `GROUP BY` 桶数的核心）？ | **恒定 12 KB**（可估百亿级 UV） |

下面我们把这三件工具的底层原理逐一拆开，再看它们如何支撑现代引擎的**实时分析**。

### 7.2.2 直方图：为什么等宽全是空格子，等深准得多？

直方图用来给连续数值或有序分布画速写。假设 `orders.amount` 有 **100,000 行**订单，像真实电商一样严重左偏：**80%（80,000 行）都是 `[0, 100]` 元的小额单**，剩下 20% 零零散散拖到 `[100, 10000]` 元。现在要拆成 4 个桶，对比两种分法：

| 直方图类型 | 分桶直觉 | 4 个桶的边界与桶内行数 | 估算 `amount BETWEEN 0 AND 25` 的精度 |
| --- | --- | --- | --- |
| **等宽直方图（Equi-Width）** | 按**金额长度**均分（每桶宽 2,500 元） | `[0, 2500]`: 91,000 行；`[2500, 5000]`: 4,000 行；`[5000, 7500]`: 3,000 行；`[7500, 10000]`: 2,000 行 | 桶 1 太宽太粗，线性插值算出 $\frac{25}{2500} \times 91000 \approx 910\text{ 行}$（真实约 20,000 行，**错 20 多倍！**） |
| **等深直方图（Equi-Depth）** | 按**订单行数**均分（每桶装 25,000 行） | `[0, 30]`: 25,000 行；`[30, 62]`: 25,000 行；`[62, 95]`: 25,000 行；`[95, 10000]`: 25,000 行 | 精准落在极细的桶 1 `[0, 30]` 内，插值算出 $\frac{25}{30} \times 25000 \approx 20{,}833\text{ 行}$（**误差不到 5%！**） |

画面感一下就出来了：**等宽直方图**把 3 个宝贵桶位浪费在了冷清的高额区间，8 万行小额单全挤在第一个大桶里糊成一团；而 **等深直方图（PostgreSQL、MySQL 8、StarRocks、Apache Doris 默认标配）** 自动把分辨率全倾注在人最挤的热点区，把单桶最大误差死死压低：

![可视化对比：等宽直方图 vs 等深直方图真实数据分布](../assets/diagrams/histogram-equiwidth-vs-equidepth.svg)

### 7.2.3 MCV 热点小本本与 HyperLogLog 的“抛硬币魔法”

光有等深直方图还挡不住两个现实难题：
1. **超级热点值会霸占好几个等深桶**：如果 `status = 'PAID'` 这一项就占了全表 **82%**，它会把直方图撑得面目全非。解法就是 **MCV（Most Common Values）**——先把最热门的 Top-$K$（如 $K = 100$）个值单独抽进“VIP 小本本”精确记录 `(value, frequency)`；剔除这些大户后，剩下的长尾数据再建等深直方图。热点等值查询直接查小本本，准度几乎 100%。
2. **百亿行大表怎么在不爆内存的情况下数清去重值（NDV）？** 如果用传统 `HashSet` 精确去重 1 亿个 8 字节 `user_id`，光存集合就要吃掉约 **1 GB 内存**；而 **HyperLogLog（HLL，Flajolet et al., 2007）** 只需要 **12 KB**，背后的直觉像极了**抛硬币**：
   - **抛硬币直觉**：如果一个朋友说他刚刚连续抛出了 **10 次正面（对应哈希值二进制里连续 10 个前导 0）**，因为单次概率只有 $\frac{1}{2^{10}} = \frac{1}{1024}$，你可以反推他大概尝试了 **$2^{10} \approx 1{,}024$ 次**！把每个不同的 `user_id` 做 64-bit 哈希，就相当于一次独立的随机抛硬币（相同 `user_id` 哈希结果完全一样，天然去重），因此“**遇到过的最大前导零位数 $\rho_{\max}$**”直接暴露了大约见过 $2^{\rho_{\max}}$ 个不同元素！
   - **分桶 + 调和平均消除运气波动**：只看 1 组实验方差太大（万一第一次就撞大运抛了 10 个正面呢？）。于是 HLL 用哈希值的**低 14 位**把数据分进 $m = 2^{14} = 16{,}384$ 个独立小桶（每桶只用 **6 bit** 记最大前导零，总内存仅 $16{,}384 \times 6\text{ bit} = \mathbf{12\text{ KB}}$！），最后对 16,384 个桶的估值求**调和平均数**（自动压平个别撞大运的离群桶），标准误差直接压到不到 1%：
     $$\sigma \approx \frac{1.04}{\sqrt{m}} = \frac{1.04}{128} \approx 0.81\%$$
   - **天生支持分布式零损合并**：每个节点或数据分片各维护一份 12 KB 寄存器数组；算全局去重时，只需把各分片同号桶**逐位取 `max()`**（两个集合并集的最大前导零，天然等于各自最大前导零的较大值！），无锁瞬时合并且不增加任何额外误差。

![基数估计与实时分析三件套：MCV、等深直方图与 HyperLogLog 原理图解](../assets/diagrams/stats-histogram-mcv-hll.svg)

在 PostgreSQL 里查一下 `pg_stats`（StarRocks / Doris 对应 `SHOW COLUMN STATS table_name`），就能亲眼看到优化器攥在手里的整套小抄：

```sql
-- 查看 car_orders 表 brand 与 amount 列的元数据统计快照
SELECT attname, null_frac, avg_width, n_distinct,
       most_common_vals, most_common_freqs, histogram_bounds
FROM pg_stats
WHERE tablename = 'car_orders' AND attname IN ('brand', 'amount');
```

| 关键字段 | 含义与编码约定 | 优化器拿它干什么 |
| --- | --- | --- |
| `null_frac` | 列中 `NULL` 值占比（0.0–1.0） | 估算 `IS NULL`、`IS NOT NULL` 与连接空值过滤率 |
| `avg_width` | 列平均物理字节宽度 | 算哈希表 Build 内存占用与 Exchange Shuffle 网络流量 |
| `n_distinct` | 正数代表绝对 NDV；负数（如 `-0.8`）代表占总行数的比例 | 等值过滤与 Equi-Join 基数估算的核心分母 |
| `most_common_vals / freqs` | Top-$K$ 高频值列表及其精确频率 | 优先命中热点等值条件，避开直方图倾斜误差 |
| `histogram_bounds` | 剔除 MCV 后的等深直方图分桶边界数组 | 范围条件（`<`、`>`、`BETWEEN`）桶内线性插值的依据 |

### 7.2.4 它们具体怎么做实时分析？后台轻量采集与实时报表双角色

学到这里，很多工程同学会自然追问一个非常接地气的问题：**“数据每秒都在疯狂写入，直方图、MCV 和 HyperLogLog 难道是每次查 SQL 时现扫全表算出来的吗？它们到底怎么支撑实时分析？”**

答案要拆成**两个完全不同、却共用同一套数据结构的工程角色**来看：

1. **角色一：作为“优化器统计信息”——绝不在查 SQL 时现算，而是靠“异步抽样 + 分片写入顺手维护”保持近实时**
   - **块级随机抽样（几十毫秒搞定亿表）**：PostgreSQL `autovacuum` 后台自动 `ANALYZE` 与 Apache Doris / StarRocks 自动统计任务，面对 10 亿行大表绝不会全表扫描，而是随机抽几百个数据块/Page（如 PostgreSQL 默认抽 **30,000 行**），几十毫秒就能拼出足够准确的等深直方图与 MCV，完全不抢占前台查询资源。
   - **增量阈值自动触发**：引擎后台持续记账每张表自上次统计以来的新增/更新行数，一旦变更比例跨过水位线（如 10%～20%）就自动在后台异步重采样刷新。
   - **写入与合并期零扫描维护**：在列存 / LSM 架构下，每个新落盘的 Segment / DataPart 本身就能在写盘瞬间顺手带上 Min/Max ZoneMap 与 12 KB HLL 摘要；优化器读取全局 NDV 时，直接把热分片的 12 KB 寄存器逐位 `max()` 归并即可，无需等待耗时的全表重扫。

2. **角色二：直接作为“亚秒级实时分析报表”的计算底座（流式聚合 / 增量物化视图）**
   直方图、MCV 和 HyperLogLog 不仅服务于优化器，更是 ClickHouse、Apache Doris、StarRocks、Flink 等实时分析系统**直接对外算业务指标**的看家神器——核心套路全部是**“写时/按分钟流式压缩成定长状态 → 查时毫秒级自由上卷（Merge）”**：

| 实时分析场景 | 底层核心数据结构 | 具体怎么做实时计算（写时 + 查时） | 典型引擎语法 / 落点 |
| --- | --- | --- | --- |
| **亿级 UV 实时去重看板**（任意选 1 天 / 7 天 / 30 天去重） | **HyperLogLog**（或精确场景用 RoaringBitmap） | 写入或增量物化视图按“分钟 + 维度”预聚合，每组只存 **12 KB HLL 状态**；实时查询任意时间跨度时，直接对状态做 `max()` 合并，秒出亿级 UV | ClickHouse `uniqHLL12` / `AggregatingMergeTree`；Doris/StarRocks `HLL_UNION` |
| **实时 P95 / P99 延迟监控**（亿级请求实时算分位数） | **动态等深桶变体（T-Digest / DDSketch）** | 无法把 10 亿个延迟值存内存排序；流式写入时动态维护几百个质心桶（首尾分位极细、中间较粗），查询跨节点归并桶后直接插值出精准 P99 | ClickHouse `quantileTDigest(0.99)`；Prometheus / Datadog DDSketch |
| **实时热搜榜 / 爆款 Top-K 商品** | **MCV 思想 + Space-Saving / Count-Min Sketch** | 仅用几十 KB 固定内存流式追踪出现频率最高的 Top-$K$ 项，新元素到来时替换最小计数槽位，毫秒级响应高频热点查询 | ClickHouse `topK(10)`；Flink 流式 Top-N；Redis Top-K |

### 7.2.5 拿着小抄怎么算最终行数？5 条经典估算公式

记表 $T$ 总行数为 $|T|$，谓词 $P$ 的选择率（Selectivity）为 $S(P) \in [0, 1]$，估算行数就是 $|T| \cdot S(P)$。优化器默认按这 5 条公式掐指一算：

| 谓词或操作类型 | 经典选择率 / 基数估算公式 | 背后隐藏的数学假设（伏笔！） |
| --- | --- | --- |
| **等值过滤 `col = c`** | 命中 MCV 取精确 $f(c)$；未命中取 $\frac{1 - \sum f_{\text{MCV}}}{\text{NDV} - K}$（简化为 $\frac{1}{\text{NDV}}$） | 非 MCV 值在剩余域内**均匀分布** |
| **范围过滤 `a <= col <= b`** | 全覆盖等深桶占比之和 + 边界桶内线性插值 $\frac{x - \text{low}}{\text{high} - \text{low}} \cdot \frac{1}{B}$ | 单个直方图桶内部**均匀分布** |
| **合取 `P1 AND P2`** | $S(P_1 \land P_2) = S(P_1) \cdot S(P_2)$ | **列间相互独立假设**（头号杀手！） |
| **析取 `P1 OR P2`** | $S(P_1 \lor P_2) = S(P_1) + S(P_2) - S(P_1) \cdot S(P_2)$ | 列间相互独立假设 |
| **等值连接 `A ⋈ B`（`A.k = B.k`）** | $\text{Card}(A \bowtie B) \approx \frac{\lvert A \rvert \cdot \lvert B \rvert}{\max(\text{NDV}(A.k), \text{NDV}(B.k))}$ | **值域包含假设**（小 NDV 键全落在大 NDV 键内）与键均匀分布 |

> **小直觉**：为什么等值连接的分母是 $\max(\text{NDV}(A.k), \text{NDV}(B.k))$？拿订单表 $A$（外键 $\text{NDV}=100$ 万）关联用户表 $B$（主键 $\text{NDV}=100$ 万，每用户 1 行）试一下：每条订单在 $B$ 里命中 1 行的概率是 $\frac{1}{100\text{ 万}}$，套进公式算出 $|A| \cdot |B| / 10^6 = |A|$，刚好严丝合缝。

公式看着都很优雅——**可仔细盯紧上面表格最右一列**：现实业务数据几乎每天都在公然违背这些假设。

---

## 7.3 最经典的线上翻车现场：当“宝马 X5”碰上独立性假设

下面用一次教科书级的真实事故剧本，亲眼看看“统计信息明明刚刷新完、单列准得要命”，优化器是怎么一头栽进 100 倍低估大坑的。

### 7.3.1 100 倍低估事故走查：从 0.19 秒崩到 31.4 秒

假设有 **1,000 万行**汽车订单表 `car_orders`，关联 **5,000 万行**配件明细表 `order_items`：

```sql
SELECT i.part_category, SUM(i.price)
FROM car_orders o
JOIN order_items i ON o.order_id = i.order_id
WHERE o.brand = 'BMW' AND o.model = 'X5'
GROUP BY i.part_category;
```

刚刚跑完 `ANALYZE`，单列统计信息精准无误：
- `brand = 'BMW'` 占比 $1\%$ $\Rightarrow$ 单独命中 **100,000 行**；
- `model = 'X5'` 占比 $0.2\%$ $\Rightarrow$ 单独命中 **20,000 行**。

**真实世界里**：只要稍微懂点车都知道，`X5` 肯定是宝马（函数依赖 `model = 'X5' ⇒ brand = 'BMW'`），同时满足两个条件的真实行数是：

$$\text{Actual Card} = \min(100{,}000,\ 20{,}000) = \mathbf{20{,}000\text{ 行}}$$

**可优化器不懂车！** 它手里只有 `brand` 和 `model` 两张彼此独立的单列小抄，套用独立性假设直接相乘：

$$\text{Estimated Card} = 10^7 \times 0.01 \times 0.002 = \mathbf{200\text{ 行}}$$

**整整低估了 100 倍！** 要是条件里再顺手多加一列相关的 `engine_series = 'B58'`，低估倍数瞬间滚雪球到 **10,000 倍**！接着，这 100 倍偏差像多米诺骨牌一样推倒了下游执行计划：

| 对比维度 | 优化器以为的世界（200 行） | 线上真实的世界（20,000 行 + 宽表载荷） | 线上故障现象 |
| --- | --- | --- | --- |
| **MPP 分布式选型** | 误判左侧仅 ~40 KB，强选 **Broadcast Join** 广播给 32 个节点 | 真实体积大 100 倍，叠加关联放大后各节点重复建巨型哈希表 | 集群网络瞬间打满、Worker 内存爆表 **OOM Kill** |
| **单机 OLTP 选型** | 误判外层仅 200 行，选 **Nested Loop Join** 做 200 次索引探查 | 实际疯狂驱动 **20,000 次**内表随机索引探查（每单 10 条明细即 20 万次随机读） | 本该 0.19 秒的 Hash Join 退化成 **31.4 秒**慢查询 |

在生产排障现场跑一把 `EXPLAIN ANALYZE`，那行触目惊心的 **`rows=200` vs `actual rows=20000`** 就是铁证：

```text
-- 事故现场（独立性假设触发 100x 低估 -> 误选 Nested Loop Join，耗时 31.4 秒）
Nested Loop  (cost=14.50..1820.30 rows=2000 width=32) (actual time=0.45..31420.18 rows=200000 loops=1)
  -> Index Scan on car_orders o  (cost=0.43..310.20 rows=200 width=8) (actual time=0.12..145.60 rows=20000 loops=1)
       Filter: ((brand = 'BMW') AND (model = 'X5'))
  -> Index Scan on order_items i (cost=0.56..7.45 rows=10 width=24) (actual time=1.54..1.56 rows=10 loops=20000)
       Index Cond: (order_id = o.order_id)

-- 修复统计信息后（准确估算 20,000 行 -> 自动切换并行 Hash Join，耗时 0.19 秒，快了 165 倍！）
Hash Join  (cost=8420.00..42150.00 rows=200000 width=32) (actual time=42.10..191.40 rows=200000 loops=1)
  Hash Cond: (i.order_id = o.order_id)
```

最讽刺的细节藏在 `cost` 里：在优化器眼里，翻车的 `Nested Loop` 预估代价只有 **1,820**（远便宜于 `Hash Join` 的 **42,150**），实跑耗时却是后者的 **165 倍**——代价公式一点没错，全怪源头把 20,000 行猜成了 200 行！

### 7.3.2 另外两个高频暗坑：均匀性失效 & 刚导完大表忘了 `ANALYZE`

除了“宝马 X5”这种列间相关，线上还有两大高频翻车源：

1. **均匀性与值域包含假设失效**：
   - **时间与状态偷偷绑定**：3 年历史订单表里，`status = 'PENDING'`（待支付）占 0.5%，`created_at >= NOW() - INTERVAL 1 DAY` 占 0.1%。优化器相乘估出 $0.0005\%$，可现实中待支付订单 **100% 集中在最近 24 小时**，真实行数比估算大上千倍！
   - **两个集合根本没交集**：2024 年归档订单表 JOIN 2026 年新注册用户表，两列 NDV 都很高，公式估出上百万行，实际交集几乎为 **0 行**，导致本来该放最底层秒过滤的连接被推到了树顶。
2. **统计信息陈旧或干脆没建（最常见也最冤）**：
   - **刚导完大表忘了 `ANALYZE`**：`CREATE TABLE` 后直接批量 `COPY` / `Stream Load` 灌进 **5,000 万行**却没刷新统计，元数据里还记着它是 **0 行**（或默认 10 行兜底），优化器直接把 5,000 万行事实表当迷你维表全网广播，一秒拖垮集群！
   - **递增时间列越界（Ascending Key Problem）**：凌晨 2 点跑完的 `ANALYZE` 记着 `created_at` 最大值是 `02:00:00`，下午业务查 `created_at >= '12:00:00'`——彻底跑出了直方图 `[min, max]` 范围，老版本优化器直接按近 0 行估算，导致查“今天最新热数据”的报表反而选错索引。

> **千万级大表的自动 `ANALYZE` 盲区**：PostgreSQL 默认 `autovacuum_analyze_scale_factor = 0.1`（变更满 10% 才自动刷新统计）。对一张 1 亿行流水表，这意味着要硬生生新增或改动 **1,000 万行**才会更新一次小抄！高写入大表务必单独调低该阈值（如 `ALTER TABLE car_orders SET (autovacuum_analyze_scale_factor = 0.01)`），而在 StarRocks / Apache Doris 里，批量 ETL 导入结束时最好顺手补一次轻量级分区统计收集。

---

## 7.4 猜不准怎么办？现代数据库的四大自救招数

静态单列小抄注定有盲区。过去十年，数据库界从“离线补课”一路演化到“边跑边改道”，攒出了四层层层递进的自救体系。

### 7.4.1 第一招：教优化器认识“宝马和 X5 是一伙的”——多列联合统计

既然单列统计不懂业务关联，PostgreSQL（10+ 持续增强至 18）干脆让 DBA 显式建 **多列联合统计（Extended Statistics）**，把列间关系直接写进小抄：

```sql
-- 在 PostgreSQL 中为强相关列创建联合统计信息
CREATE STATISTICS stat_car_brand_model (dependencies, ndistinct, mcv)
ON brand, model FROM car_orders;

ANALYZE car_orders;
```

- `dependencies`：记录列间函数依赖强度 $d \in [0, 1]$（`model => brand` 测得 $d \approx 1.0$）。再遇到 `brand = 'BMW' AND model = 'X5'` 时，优化器不再直接相乘，而是套用依赖修正公式：
  $$S(\text{brand} \land \text{model}) = S(\text{model}) \cdot \Big[d + (1 - d) \cdot S(\text{brand})\Big]$$
  代入 $d = 1.0$、$S(\text{model}) = 0.002$、$S(\text{brand}) = 0.01$，瞬间算出联合选择率 $0.002 \times [1.0 + 0] = 0.002$——估算行数从 **200 行精准拉回 20,000 行**！
- `ndistinct`：记下 `(brand, model)` 组合去重数，修复 `GROUP BY brand, model` 的分组数高估（免得聚合算子虚张声势要走过多内存）；
- `mcv`：记下高频多列搭配的真实联合频率，哪怕两列不是严格函数依赖，只要某组热门搭配明显偏离独立乘积也能精准拿捏。

### 7.4.2 第二招：查前先抓一把样本看一眼——编译期动态采样

碰到刚导入还没 `ANALYZE` 的新表、复杂函数表达式（如 `WHERE LOWER(email) LIKE '%@example.com'`）或没建联合统计的多列组合，Oracle、StarRocks 和 Apache Doris 会在**编译期花 5–20 毫秒做动态采样（Dynamic Sampling）**：随机抽几十个数据页（32–128 块或少量 Tablet 样本），直接把真实 `WHERE` 条件跑在样本上测命中率。多花十几毫秒编译，换来把 100 倍离谱误差压进 2 倍以内，对耗时数秒的分析查询稳赚不赔。

不过动态采样也有清晰边界：
- **中低选择率（$> 0.5\%$）极准**：抽样 10,000 行就能拿到稳定命中数，一把捕获单表任意多列之间的隐式关联；
- **极低选择率点查防“0 命中”陷阱**：10 亿行表里只命中 50 行（选择率 $5 \times 10^{-8}$），抽 1 万行大概率 0 命中。引擎绝不会傻信“0 行”，而是平滑回退到单列直方图/NDV 或设最小安全下界（如总行数的 $1 / N_{\text{sample}}$）；
- **跨表多跳 Join 很难直接采样**：两张表各自随机抽的样本几乎撞不上相同连接键，跨表误差还得靠下一招兜底。

### 7.4.3 第三招：上路看清前面真堵车立刻临时改道——自适应执行（AQE）

前面两招还在绞尽脑汁“出发前猜得更准”，而 **自适应查询执行（AQE, Adaptive Query Execution）**（由 Apache Spark SQL 3.x 发扬光大，并被 Trino、StarRocks 等现代 MPP 吸收）直接换了套活法：**别死磕出发前一次猜对了！上路跑完一段、看清前面真堵车就当场改道！**

具体怎么落地的？分布式查询在每个 Stage 跑完、把中间结果写到 **Shuffle 边界（Materialization Point）** 时，引擎手里已经攥着**100% 精确的真实行数、字节数和每个分区的大小**——顺手把这份真实路况喂回优化器，原地改写剩下的未执行 Stage 即可：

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

AQE 精准专治分布式执行最痛的三大顽疾：
1. **动态降级 Broadcast Join**：出发前保守选了 Sort-Merge / Hash Shuffle Join，跑完上游过滤一看左侧真实输出才 8 MB，立刻原地改写成 Broadcast Join，省掉大表的全网 Shuffle；
2. **动态合并过小分区（Coalesce Partitions）**：避免默认 200 或 1,000 个 Shuffle 分区在过滤后变成上千个几 KB 的空任务，干掉调度风暴和海量小文件；
3. **动态拆分倾斜分区（Skew Join Optimization）**：一旦发现某个热点分区胖到 4 GB（其他分区平均才 50 MB），自动把它劈成 20 份并行消化，彻底消灭“99% 跑完、卡在最后 1 个任务”的长尾折磨。

![自适应查询执行（AQE）：在 Shuffle 边界拿到真实路况后实时改道](../assets/diagrams/aqe-runtime-reoptimization.svg)

### 7.4.4 第四招：记住上次踩过的坑（执行反馈）+ 4 步线上排障速查清单

从早期 IBM DB2 的 **LEO（LEarning Optimizer）**，到 SQL Server 的 **Memory Grant & Cardinality Feedback**，再到近年的 **Learned Cardinality Estimation（学习型基数估计）**，数据库也在尝试把上一次实际跑出来的“估算 vs 真实偏差”回写进缓存，帮下一次同类查询纠偏。但深度模型在生产中仍要面对数据更新漂移（Drift）与高尾延迟挑战，目前工业界主力仍是 **等深直方图 + MCV + HLL + 联合统计 + AQE** 的稳健组合：

| 自救手段 | 核心作用时机 | 主要解决的翻车场景 | 额外开销 | 工业界代表实现 |
| --- | --- | --- | --- | --- |
| **多列联合统计信息** | 离线 `ANALYZE` 阶段 | 单表强相关多列过滤与组合 `GROUP BY` | 极低（少量 `ANALYZE` 耗时与元数据） | PostgreSQL 10–18、MySQL、SQL Server |
| **运行时动态采样** | 查询编译期（毫秒级） | 未 `ANALYZE` 新表、复杂表达式与 UDF 过滤 | 低（每次编译多花 5–20 ms 抽样 I/O） | Oracle、StarRocks、Apache Doris |
| **自适应查询执行（AQE）** | 执行期 Shuffle 边界 | 多表级联估算偏差、运行期数据倾斜、小分区 | 极低（复用已有物化点统计，零额外扫描） | Apache Spark SQL 3.x、Trino、现代 MPP |
| **执行反馈 / 学习型估计** | 跨查询历史闭环 | 重复高频报表模板的持续误差校准 | 中（需防数据漂移导致的计划震荡） | IBM DB2 LEO、SQL Server Feedback |

遇到线上慢 SQL 时，直接按这份 **4 步排障速查清单** 对症下药：

1. **先盯 `EXPLAIN ANALYZE` 找行估断层**：逐层对比 `Estimated Rows` 与 `Actual Rows`，只要哪一层差出 **10 倍以上**且紧跟着 Join 算法切换或 OOM，真凶基本就是基数估计翻车。
2. **查统计新鲜度与自动 `ANALYZE`**：确认批量导数（Bulk Load / ETL）后有没有刷新统计，以及递增时间列是不是已经越过直方图最大值。
3. **补多列联合统计治本**：对经常成对出现在 `WHERE` 或 `GROUP BY` 里的强相关列（省市、品牌型号、状态与时间），优先用 `CREATE STATISTICS` 教会优化器，让它自己选回好计划。
4. **应急用 Optimizer Hint 止血（记得后续摘掉）**：只有统计手段暂时兜不住的紧急线上故障，才临时加 Hint 锁死策略，并建工单追踪清理：

```sql
-- 应急兜底示例（StarRocks / Apache Doris 语法）：强制按连接键 Hash Shuffle，避免误选 Broadcast 打爆内存
SELECT /*+ SHUFFLE */ i.part_category, SUM(i.price)
FROM car_orders o
JOIN [shuffle] order_items i ON o.order_id = i.order_id
WHERE o.brand = 'BMW' AND o.model = 'X5'
GROUP BY i.part_category;
```

记住一条铁律：**Hint 是止血绷带，绝不是长期架构**。业务数据一直在涨，今天救命的 `BROADCAST` Hint，半年后维表胖了 100 倍反而会变成引爆集群 OOM 的定时炸弹；持续健康的统计体系 + 自适应执行，才是优化器长治久安的护城河。

---

## 本章关键 Takeaway

1. **90% 的计划翻车怪基数估计**：Leis（VLDB 2015 JOB）证明，相比微调代价权重，多表关联中动辄 $10^2 \sim 10^4\times$ 的行数估错才是导致 Broadcast 变 OOM、SeqScan 错退化为随机回表的头号元凶。
2. **三份核心统计小抄**：**等深直方图**把桶位倾注在密集热点区（远比等宽抗倾斜），**MCV** 单拎 Top-$K$ VIP 记精确频率，**HyperLogLog** 仅凭 **12 KB** 就以 **0.81%** 误差算出亿级 NDV 且支持分布式 `max()` 无损合并。
3. **三大经典翻车陷阱**：**独立性假设**（`BMW` + `X5` 低估 100 倍，耗时从 0.19 s 崩到 31.4 s）、**均匀性/值域包含失效**，以及**导完大表忘了 `ANALYZE` / 递增时间列越界**。
4. **四大自救招数**：离线靠 **多列联合统计** 教会优化器列间关联，编译期靠 **动态采样** 现抓样本，执行期靠 **AQE** 在 Shuffle 边界拿到 100% 真实路况临时改道（降 Broadcast / 并小分区 / 拆倾斜），配合 **执行反馈** 与 4 步排障清单形成闭环。

---

## 参考资料

1. Viktor Leis, Andrey Gubichev, Atanas Mirchev, Peter Boncz, Alfons Kemper, Thomas Neumann. *How Good Are Query Optimizers, Really?* VLDB 2015 (Join Order Benchmark / JOB).
2. Yannis E. Ioannidis. *The History of Histograms (abridged)*. VLDB 2003.
3. Philippe Flajolet, Éric Fusy, Olivier Gandouet, Frédéric Meunier. *HyperLogLog: the analysis of a near-optimal cardinality estimation algorithm*. AofA 2007.
4. CMU 15-721 (Spring 2024), *Advanced Database Systems — Lecture #16: Cost Models & Cardinality Estimation*. https://15721.courses.cs.cmu.edu/spring2024/
5. PostgreSQL Official Documentation, *Multivariate Statistics Examples (`CREATE STATISTICS`)*. https://www.postgresql.org/docs/current/multivariate-statistics-examples.html
6. Apache Spark Documentation, *Adaptive Query Execution (AQE)*; StarRocks & Apache Doris Statistics Collection Guides.

---

> [返回模块总览](./README.md) · [上一篇：查询优化器内核：逻辑重写、RBO 与 Cascades CBO](./06-查询优化器内核：逻辑重写、RBO与Cascades-CBO.md) · [下一部分：现代 OLAP 与 ClickHouse](../04-OLAP现代架构与ClickHouse/01-OLTP与OLAP架构取舍.md)
