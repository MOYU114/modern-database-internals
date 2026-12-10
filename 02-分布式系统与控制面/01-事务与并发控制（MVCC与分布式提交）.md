# 01 事务与并发控制（MVCC 与分布式提交）

事务与并发控制解决的核心问题是：当多个请求同时读写同一份逻辑数据时，数据库如何在保持结果可解释、满足一致性约束的同时，不让吞吐量和延迟崩塌。抽象背诵原子性、一致性、隔离性、持久性 (ACID) 的字面定义并不足以排查线上故障，工程实现真正依赖四个底层问题的答案：

1. **版本存在哪里**：旧数据放在回滚日志里，还是直接留在堆表页中？
2. **锁加在哪里**：只锁单条索引记录，还是锁住相邻键值之间的间隙？
3. **可见性如何判断**：读事务如何基于快照元数据决定返回哪一个历史版本？
4. **冲突如何收场**：遇到读写或写写冲突时，是阻塞等待、死锁回滚，还是在提交阶段中止重试？

本章以 MySQL InnoDB 与 PostgreSQL 为主要参照，从多版本并发控制 (MVCC)、两阶段锁 (2PL) 与锁区间、快照隔离 (Snapshot Isolation) 与写偏斜 (Write Skew) 三个维度，把底层数据结构、判断代码与并发时间线一步步走通。

## 1.1 MVCC：InnoDB 与 PostgreSQL 的底层实现

### 1.1.1 MVCC 在解决什么问题

多版本并发控制 (Multi-Version Concurrency Control, MVCC) 的核心思想是：同一条逻辑记录在一段时间内并存多个物理版本，读事务只需读取与自己快照匹配的历史版本，从而打破“读阻塞写、写阻塞读”的僵局。

它直接带来三项收益：普通 `SELECT`（快照读）不必等待行上的排他写锁，写入新版本时也不必挂起并发读事务，且长查询能观察到一个逻辑上一致的时间切片。

### 1.1.2 InnoDB 聚簇索引隐藏列与 Undo Log 版本链

在 MySQL InnoDB 中，数据按主键顺序组织在聚簇索引的 B+ 树叶子节点中。每条用户记录除了显式定义的业务列外，还包含三个隐藏列：

- `DB_TRX_ID`（6 Bytes）：最近一次插入或修改该行记录的事务 ID。
- `DB_ROLL_PTR`（7 Bytes）：回滚指针，指向回滚段（Rollback Segment）中记录上一版本差异的 Undo Log。
- `DB_ROW_ID`（6 Bytes）：当表未定义主键且无非空唯一索引时，由 InnoDB 自动生成的隐式自增主键。

当一行记录被反复更新时，InnoDB 会在聚簇索引上原地覆盖最新值，并将旧值写入 Undo Log，通过 `DB_ROLL_PTR` 串成一条单向**版本链 (Version Chain)**：

```mermaid
flowchart LR
    C["聚簇索引当前行 (balance=400, DB_TRX_ID=104)"] --> U1["Undo 版本 3 (balance=200, DB_TRX_ID=101)"]
    U1 --> U2["Undo 版本 2 (balance=300, DB_TRX_ID=103)"]
    U2 --> U3["Undo 版本 1 (balance=100, DB_TRX_ID=90, ROLL_PTR=NULL)"]
```

### 1.1.3 ReadView 字段级走查：RC 与 RR 的真实分叉

为了判断版本链上哪一个版本对自己可见，InnoDB 引入了 **ReadView** 数据结构，核心包含四个字段：

| ReadView 字段 | 源码对应名称 | 含义 |
| --- | --- | --- |
| `m_ids` | `m_ids` | 生成 ReadView 时刻，系统中所有**活跃（未提交）**事务的 ID 列表 |
| `min_trx_id` | `m_up_limit_id` | `m_ids` 中的最小事务 ID（低水位） |
| `max_trx_id` | `m_low_limit_id` | 生成 ReadView 时刻，系统**下一个将要分配**的事务 ID（高水位） |
| `creator_trx_id` | `m_creator_trx_id` | 创建该 ReadView 的事务自身 ID（只读事务未分配写 ID 时为 0） |

每当快照读沿版本链回溯，检查某版本的 `trx_id = DB_TRX_ID` 时，InnoDB 严格按以下四条规则依次判定（对应源码 `ReadView::changes_visible`）：

```text
function is_visible(trx_id, rv):
    if trx_id == rv.creator_trx_id:            // 规则 1：当前事务自己修改的版本
        return true
    if trx_id < rv.min_trx_id:                 // 规则 2：生成快照前已提交的历史事务
        return true
    if trx_id >= rv.max_trx_id:                // 规则 3：生成快照后才开启的新事务
        return false
    return (trx_id not in rv.m_ids)            // 规则 4：落在 [min, max) 区间，未在活跃列表即已提交
```

下面用一个完整数值场景走查。设表 `account(id=1, balance=100)` 初始由已提交事务 `trx_id=90` 写入，随后三个并发事务 `101, 102, 103` 先后启动（此时系统下一个待分配事务 ID 为 `104`）：

| 时刻 | 事务动作 | 聚簇索引版本链头到尾（`balance, DB_TRX_ID`） | 活跃未提交事务 |
| --- | --- | --- | --- |
| T1 | 事务 `103` 执行 `UPDATE account SET balance=300 WHERE id=1;` 并 **COMMIT** | `(300, 103) -> (100, 90)` | `[101, 102]` |
| T2 | 事务 `101` 执行 `UPDATE account SET balance=200 WHERE id=1;`（**未提交**） | `(200, 101) -> (300, 103) -> (100, 90)` | `[101, 102]` |
| T3 | 事务 `102` 执行**第一次** `SELECT balance FROM account WHERE id=1;` | 同上 | `[101, 102]` |
| T4 | 事务 `101` **COMMIT**；新事务 `104` 启动并更新 `balance=400` 后 **COMMIT** | `(400, 104) -> (200, 101) -> (300, 103) -> (100, 90)` | `[102]` |
| T5 | 事务 `102` 执行**第二次** `SELECT balance FROM account WHERE id=1;` | 同上 | `[102]` |

**T3 时刻（第一次 SELECT）**：此时为事务 `102` 生成 `ReadView(m_ids=[101, 102], min_trx_id=101, max_trx_id=104, creator_trx_id=102)`。

- 检查当前行 `balance=200 (DB_TRX_ID=101)`：`101` 落在 `[101, 104)` 且**在** `m_ids` 中 -> 命中规则 4 判定**不可见**，沿 `DB_ROLL_PTR` 回溯。
- 检查 Undo 版本 `balance=300 (DB_TRX_ID=103)`：`103` 落在 `[101, 104)` 且**不在** `m_ids` 中 -> 命中规则 4 判定**可见**，返回 **`balance = 300`**。

**T5 时刻（第二次 SELECT）**：RC 与 RR 在这里产生根本分叉——差异不在于判断代码，而在于**是否重建 ReadView**：

| 隔离级别 | T5 使用的 ReadView 参数 | 沿版本链逐节点判定过程 | 最终返回值 |
| --- | --- | --- | --- |
| **RR（可重复读）** | 复用 T3 旧视图：`m_ids=[101, 102]`, `min=101`, `max=104`, `creator=102` | `104 >= 104` (规则 3 不可见) -> `101 in m_ids` (规则 4 不可见) -> `103 not in m_ids` (规则 4 可见) | **`300`**（可重复读） |
| **RC（读已提交）** | T5 重建新视图：`m_ids=[102]`, `min=102`, `max=105`, `creator=102` | `102 <= 104 < 105` 且 `104 not in [102]` (规则 4 可见) | **`400`**（读到新提交） |

把 T5 时刻的版本链、ReadView 事务 ID 坐标轴分区以及 RR 与 RC 的分叉画在一张图上，四条可见性规则一目了然：

![InnoDB MVCC 可视化：Undo Log 版本链与 ReadView 事务 ID 数轴裁决](../assets/diagrams/mvcc-undo-chain-readview.svg)

若事务 `102` 自己在 T5 后执行 `UPDATE`（写入 `DB_TRX_ID=102`），再次读取时直接命中规则 1 看到自己的修改；若版本链回溯到初始记录 `DB_TRX_ID=90`，则命中规则 2 (`90 < 101`) 直接可见。四条规则共同构成了完整的快照边界。

### 1.1.4 PostgreSQL 堆表元组头与 `VACUUM` 差异

与 InnoDB“原地更新 + 独立 Undo Log”不同，PostgreSQL 采用**追加写风格的多版本堆表 (Heap Table)**：每次 `UPDATE` 不会覆写旧行，而是把旧行标记失效，并在堆页写入一条包含 23 Bytes 元组头 (`HeapTupleHeaderData`) 的新物理元组。核心字段包括：

- `xmin`：创建该物理元组的事务 ID。
- `xmax`：删除或更新（使其失效）该元组的事务 ID；若未被删除或锁定则为 `0`。
- `t_ctid`：物理位置指针 `(block_no, offset)`，指向更新后生成的新版本元组（未更新时指向自身）。
- `t_infomask`：提示位 (Hint Bits)，缓存 `xmin/xmax` 的提交或回滚状态，避免每次读都去查事务提交日志 `pg_xact`。

以 `account(id=1, balance=100)`（由事务 `90` 插入）被事务 `101` 更新为 `balance=200` 为例，堆页内的物理布局变为两条并存元组：

| 物理位置 `(block, offset)` | `xmin` | `xmax` | `t_ctid` | `balance` | 语义状态 |
| --- | --- | --- | --- | --- | --- |
| `(0, 1)` | `90` | `101` | `(0, 2)` | `100` | 旧版本，对 `101` 提交前的快照可见 |
| `(0, 2)` | `101` | `0` | `(0, 2)` | `200` | 新版本，对 `101` 提交后的快照可见 |

读事务结合快照 `SnapshotData(xmin, xmax, xip[])` 校验两个条件：`xmin` 已提交且对快照可见，同时 `xmax` 为 `0`、尚未提交、已回滚或在快照之后才提交。值得注意的是，如果更新未修改任何索引列且新元组能放进同一数据页，PostgreSQL 会触发 **HOT (Heap-Only Tuple)** 优化，免去更新二级索引，仅靠页内 `t_ctid` 链转发查找。

两类 MVCC 实现的工程权衡对比如下：

| 对比维度 | MySQL InnoDB | PostgreSQL |
| --- | --- | --- |
| 历史版本存储位置 | 独立回滚段 (Undo Tablespace) | 与当前版本共存于堆表数据页 (Heap Page) |
| 回滚开销 | 需沿 Undo Log 反向恢复聚簇索引，大事务回滚慢 | 仅在 `pg_xact` 标记事务中止，回滚近乎 $O(1)$ |
| 二级索引更新代价 | 聚簇索引原地更新，未变更的二级索引无需重写 | 新元组物理位置变化，非 HOT 更新需同步改所有二级索引 |
| 历史版本清理机制 | 后台 Purge 线程回收无人引用的 Undo 页 | 后台 `autovacuum` 扫描堆页清理死元组 (Dead Tuples) |
| 典型工程隐患 | 长事务导致版本链过长、Undo 表空间暴涨 | 死元组引发严重表膨胀，且需防 32 位 XID 回卷 (`VACUUM FREEZE`) |

### 1.1.5 MVCC 的工程代价

MVCC 并非免费的并发红利，本质是用**空间维护与后台回收复杂度**换取读并发。一旦业务中出现长时间未提交的事务（如耗时数小时的报表查询或忘记提交的空闲连接），该事务持有的老快照会像“锚点”一样钉住低水位：InnoDB 的 Purge 线程无法回收其后的全部 Undo 日志，PostgreSQL 的 `VACUUM` 也无法清理其后产生的死元组，最终导致读路径被迫遍历数千层版本链，同时磁盘空间急剧膨胀。

## 1.2 锁机制（2PL 与 InnoDB 锁区间）

### 1.2.1 严格两阶段锁与锁分层

MVCC 解决了读写互斥，但写写冲突以及带修改意图的当前读（Current Read，如 `UPDATE`、`DELETE`、`SELECT ... FOR UPDATE`）依然必须依靠锁机制。**两阶段锁 (Two-Phase Locking, 2PL)** 要求事务分为两个阶段：生长阶段只加锁不放锁，收缩阶段只放锁不加锁。工程实现普遍采用**严格两阶段锁 (Strict 2PL)**——将所有排他锁保留至事务 `COMMIT` 或 `ROLLBACK` 时统一释放，从而杜绝脏读与级联回滚。

为了协调表级操作（如 DDL）与行级操作的互斥，数据库将锁按粒度分层：

1. **共享锁 (S) / 排他锁 (X)**：行级或记录级读写互斥。
2. **意向锁 (IS / IX)**：表级声明锁。事务对某行加 X 锁前，先在表上加 IX 锁；这样需要加表锁的语句只需检查表级意向锁，而不必逐行扫描整张表。
3. **间隙锁 (Gap Lock) / 临键锁 (Next-Key Lock)**：锁住索引键值之间的逻辑区间，防止并发插入引发幻读。

### 1.2.2 InnoDB 锁区间具体图示与阻塞案例

设表 `t(id INT PRIMARY KEY, val INT)` 中当前存在三条主键记录：`id = 10, 20, 30`。InnoDB 在 B+ 树叶子节点上将整个键空间划分为四个左开右闭的连续区间：

```text
  (-∞, 10]      (10, 20]      (20, 30]      (30, +∞)
------------[10]----------[20]----------[30]------------>
              ^   (10, 20)  ^
              |   Gap Lock  |
              |<----------->|
                  Next-Key Lock = (10, 20]
                            ^ Record Lock = {20}
```

围绕键值 `id = 20`，三种行级索引锁的精确语义与范围如下：

| 锁类型 | 锁住的精确数学区间 | 阻塞什么操作 | 典型触发场景 |
| --- | --- | --- | --- |
| **Record Lock（记录锁）** | 单点 `{20}` | 对 `id = 20` 的更新、删除、加锁读 | 唯一索引等值精准命中（`WHERE id = 20 FOR UPDATE`） |
| **Gap Lock（间隙锁）** | 开区间 `(10, 20)` | 往 `10` 与 `20` 之间插入新记录（阻塞 Insert Intention Lock） | 唯一索引查询不存在的记录（`WHERE id = 15 FOR UPDATE`） |
| **Next-Key Lock（临键锁）** | 左开右闭区间 `(10, 20]` | 既阻塞对 `id = 20` 的修改，又阻塞往 `(10, 20)` 插入新记录 | RR 隔离级别下当前读的默认加锁单位 |

> 注意：Gap Lock 之间**互不冲突**（事务 A 和事务 B 可以同时持有 `(10, 20)` 的 Gap Lock），它的唯一职责是阻止其他事务获取该间隙上的**插入意向锁 (Insert Intention Lock)**。

**走查案例 1：为什么范围加锁读会阻塞中间值的插入？**

在 RR 隔离级别下，事务 A 执行：

```sql
SELECT * FROM t WHERE id >= 15 AND id <= 20 FOR UPDATE;
```

1. InnoDB 在主键 B+ 树中定位到第一条满足 `id >= 15` 的记录 `id = 20`，按默认规则对其施加 **Next-Key Lock `(10, 20]`**。
2. 由于 `id` 是主键（唯一索引）且条件右边界 `id <= 20` 恰好命中唯一键值 `20`，扫描在此终止，不再向后延伸到 `(20, 30)`。如果换成**非唯一二级索引**，即使命中了 `20`，因为后续可能仍存在相同的 `20`，扫描还必须继续向右检查第一条不满足条件的记录 `30`，并对间隙 `(20, 30)` 额外加上 Gap Lock。
3. 此时事务 B 执行 `INSERT INTO t VALUES (18, 100);`。插入前 InnoDB 需要在 `(10, 20)` 间隙申请 **Insert Intention Lock**，发现该区间已被事务 A 的 `(10, 20]` 锁定，事务 B 立即陷入锁等待，直到事务 A 提交或超时。这就从物理上阻止了“事务 A 再次范围查询时凭空冒出 `id = 18` 的幻影行”。

**走查案例 2：双事务交叉加锁导致死锁的时序**

当两个事务以相反顺序申请同一组资源锁时，就会形成循环等待：

| 时刻 | 事务 A | 事务 B | 锁持有与等待图状态 |
| --- | --- | --- | --- |
| T1 | `BEGIN;` `UPDATE t SET val=1 WHERE id=10;` | — | A 持有 `{10}` 的 X 锁 |
| T2 | — | `BEGIN;` `UPDATE t SET val=2 WHERE id=20;` | B 持有 `{20}` 的 X 锁 |
| T3 | `UPDATE t SET val=1 WHERE id=20;` | — | A 等待 B 释放 `{20}`（等待边 `A -> B`） |
| T4 | — | `UPDATE t SET val=2 WHERE id=10;` | B 等待 A 释放 `{10}`（等待边 `B -> A`，成环！） |
| T5 | 获得 `{20}` 的 X 锁并继续执行 | 收到 `ERROR 1213 (40001): Deadlock` 被回滚 | InnoDB 死锁检测器发现环路，回滚 Undo 量较小的 B |

实际生产中，还有一类隐蔽的**间隙锁死锁**：两个事务先分别查询不存在的记录，同时获得互不冲突的 `(10, 20)` Gap Lock，随后双方又试图向该间隙插入记录，彼此阻塞等待对方释放 Gap Lock：

| 时刻 | 事务 A | 事务 B | 锁状态与等待关系 |
| --- | --- | --- | --- |
| T1 | `SELECT * FROM t WHERE id=15 FOR UPDATE;` | — | A 获得 `(10, 20)` Gap Lock |
| T2 | — | `SELECT * FROM t WHERE id=18 FOR UPDATE;` | B 也获得 `(10, 20)` Gap Lock（互不冲突） |
| T3 | `INSERT INTO t VALUES (15, 1);` | — | A 申请插入意向锁，被 B 的 Gap Lock 阻塞 |
| T4 | — | `INSERT INTO t VALUES (18, 2);` | B 申请插入意向锁，被 A 的 Gap Lock 阻塞，立即成环死锁 |

治理死锁最有效的工程手段包括：固定多行更新的访问顺序（如按主键升序更新）、缩小事务持锁粒度，以及在不需要防幻读的场景评估降级为 RC（关闭 Gap Lock）。

### 1.2.3 2PL 的工程代价

2PL 语义直接、串行化能力强，但在高并发场景下代价显著：锁等待会拉长尾延迟，热点行（例如库存扣减、账户总账）会把并发请求完全退化为串行队列，且高并发下的等待图死锁检测本身也会消耗可观的 CPU。

## 1.3 快照隔离（Snapshot Isolation）与写偏斜

### 1.3.1 快照隔离与 First-Committer-Wins

快照隔离 (Snapshot Isolation, SI) 建立在 MVCC 之上，核心语义可概括为两条：

1. **一致性快照读**：事务中的所有读操作均看到事务启动时刻（或首次读时刻）已提交的数据快照。
2. **先提交者胜 (First-Committer-Wins)**：若两个并发事务修改了**同一条记录**，先提交的事务胜出，后提交的事务必须中止回滚（在悲观写锁实现中表现为后写者等待前者提交后触发冲突检测）。

快照隔离彻底消除了脏读、不可重复读与丢失更新，但它**并不等价于可串行化 (Serializability)**。

### 1.3.2 写偏斜（Write Skew）完整演练：医院排班表

当两个并发事务基于各自的快照读到相同的业务前提，随后**修改彼此不相交的不同记录**时，First-Committer-Wins 规则不会触发任何写写冲突，但合并后的结果却破坏了跨行业务不变式——这就是**写偏斜 (Write Skew)**。

考虑经典的医院值班排班表 `on_call(doctor, shift_id, on_call)`，业务规则要求：**同一班次 (`shift_id = 1234`) 至少保留 1 名值班医生**。初始状态下 Alice 与 Bob 均在岗 (`on_call = true`，共 2 人)。两人同时感到身体不适，几乎在同一时刻点击请假：

```mermaid
sequenceDiagram
    participant A as 事务 A - Alice 请假
    participant DB as 数据库 Snapshot Isolation
    participant B as 事务 B - Bob 请假

    A->>DB: BEGIN 获取快照 T0
    B->>DB: BEGIN 获取快照 T0
    A->>DB: SELECT COUNT(*) WHERE shift_id=1234 AND on_call=true
    DB-->>A: 返回 2 人在岗，校验通过
    B->>DB: SELECT COUNT(*) WHERE shift_id=1234 AND on_call=true
    DB-->>B: 返回 2 人在岗，校验通过
    A->>DB: UPDATE on_call SET on_call=false WHERE doctor='Alice'
    B->>DB: UPDATE on_call SET on_call=false WHERE doctor='Bob'
    A->>DB: COMMIT
    DB-->>A: 提交成功 (修改了 Alice 行)
    B->>DB: COMMIT
    DB-->>B: 提交成功 (修改了 Bob 行，无写写冲突)
```

拆解每一步的并发时间线：

| 时刻 | Tx A（Alice 请假） | Tx B（Bob 请假） | 数据库中实际可见状态 |
| --- | --- | --- | --- |
| T1 | `BEGIN;`（快照看到 Alice=true, Bob=true） | `BEGIN;`（快照看到 Alice=true, Bob=true） | 在岗 2 人 |
| T2 | `SELECT COUNT(*) ...` -> 返回 `2` | — | A 校验通过 |
| T3 | — | `SELECT COUNT(*) ...` -> 返回 `2` | B 校验通过 |
| T4 | `UPDATE ... SET on_call=false WHERE doctor='Alice'` | — | 写 Alice 行，未提交 |
| T5 | — | `UPDATE ... SET on_call=false WHERE doctor='Bob'` | 写 Bob 行，与 A 无行锁冲突 |
| T6 | `COMMIT;` -> **成功** | — | Alice 离岗，Bob 在岗 |
| T7 | — | `COMMIT;` -> **成功** | **Alice 与 Bob 均离岗，在岗 0 人！** |

无论现实中按 `A -> B` 还是 `B -> A` 串行执行，后一个事务都必然看到只剩 1 人在岗而拒绝请假；然而快照隔离下两者双双提交，导致医院出现无人值班的严重异常。

### 1.3.3 两种化解方案深度对比：`SELECT ... FOR UPDATE` vs PostgreSQL SSI

针对写偏斜，工业界主要有两种解法：

**方案一：显式悲观锁 (`SELECT ... FOR UPDATE`)**

将前置校验改为当前读并显式加排他锁：

```sql
SELECT * FROM on_call
WHERE shift_id = 1234 AND on_call = true
FOR UPDATE;
```

- **执行机制**：Tx A 会对 Alice 与 Bob 两行记录同时加上排他锁；Tx B 执行同一条语句时会被阻塞，直到 Tx A 提交。Tx A 提交后，Tx B 拿到排他锁并执行**当前读**，看到最新已提交结果中仅剩 Bob 1 人在岗，业务层随即拒绝 Bob 的请假请求。
- **代价与局限**：把高并发的快照读降级为了互斥的悲观锁读；且当业务约束检查的是“不存在的记录”（例如防止重复预订同一时段会议室）时，由于没有现存行可锁，必须依赖 Gap Lock 或额外引入“物化冲突行（如按会议室加时间槽建立父表锁行）”。

**方案二：PostgreSQL SSI（可串行化快照隔离，Serializable Snapshot Isolation）**

PostgreSQL 从 9.1 起在 `SERIALIZABLE` 隔离级别实现了 SSI（基于 Cahill et al., SIGMOD 2008）。它保留了 MVCC 的非阻塞并发读，转而在后台追踪事务间的**读写反依赖 (rw-antidependency)**：

1. **轻量级 `SIREAD` 谓词锁**：当事务读取行、索引页或表时，PostgreSQL 挂上一种**不阻塞任何读写**的 `SIREAD` 锁，仅用于登记“某事务读过该集合”（且在事务提交后仍保留，直到所有与其时间重叠的并发事务全部结束）。
2. **检测 rw-反依赖边**：当事务 $T_1$ 读了某数据对象（持有 `SIREAD` 锁），而并发事务 $T_2$ 随后修改了该对象并产生对 $T_1$ 不可见的新版本时，记为一条反依赖边 $T_1 \xrightarrow{rw} T_2$。
3. **识别危险结构 (Dangerous Structure) 并中止**：在医院排班案例中，Tx A 读了 Bob 行而 Tx B 改了 Bob 行，同时 Tx B 读了 Alice 行而 Tx A 改了 Alice 行，形成连续两条 rw-反依赖边：

```mermaid
flowchart LR
    TA["Tx A (持有 Alice、Bob 的 SIREAD 锁)"] -->|"rw-反依赖: B 修改了 A 读过的 Bob"| TB["Tx B (持有 Alice、Bob 的 SIREAD 锁)"]
    TB -->|"rw-反依赖: A 修改了 B 读过的 Alice"| TA
```

在依赖图中，只要检测到连续两条 rw-反依赖边（一般形式为 $T_1 \xrightarrow{rw} T_2 \xrightarrow{rw} T_3$，此处环路为其特例），PostgreSQL SSI 就会判定出现**危险结构**。当 Tx A 率先提交后，Tx B 尝试 `COMMIT` 时被立即中止并抛出 `SQLSTATE 40001: could not serialize access due to read/write dependencies`，应用层捕获 `40001` 重试即可。需要注意的是，因为只检测两步相邻反依赖而不维护全图，SSI 可能产生少量**假阳性 (False Positive)** 误杀（未真正成环却触发回滚），这是用低检测开销换取强隔离保证的工程折中。

| 对比维度 | `SELECT ... FOR UPDATE` | PostgreSQL SSI (`SERIALIZABLE`) |
| --- | --- | --- |
| 冲突控制策略 | 悲观阻塞（提前加排他锁） | 乐观检测（非阻塞读 + 提交前/冲突时中止） |
| 读多写少并发度 | 较差（读写互相阻塞） | 极佳（读完全不阻塞写，仅维护 `SIREAD` 元数据） |
| 写冲突频繁时的代价 | 等待队列拉长，可能死锁 | 回滚重试率升高，且存在少量假阳性误杀 |
| 业务代码入侵 | 需开发显式识别并发不变式并加锁 | 数据库全局兜底，应用只需统一捕获 `40001` 重试 |

## 1.4 常见隔离级别与内部路径对照

理解了版本链、ReadView、锁区间与 SSI 之后，就能透过 ANSI SQL 术语看到各隔离级别的真实行为：

| 隔离级别 | 典型实现机制（InnoDB / PostgreSQL） | 脏读 | 不可重复读 | 幻读 | 写偏斜 |
| --- | --- | --- | --- | --- | --- |
| Read Committed (RC) | 每条语句重建 ReadView / Snapshot；InnoDB 关闭 Gap Lock | 否 | 允许 | 允许 | 允许 |
| Repeatable Read (RR) | 事务首次读复用 ReadView；InnoDB 配合 Next-Key Lock 抑制当前读幻读；PG 实际提供 SI | 否 | 否 | InnoDB 快照读无 / 当前读靠临键锁；PG 无 | 允许 |
| Serializable | InnoDB 将普通 `SELECT` 隐式转为共享锁读 (纯 2PL)；PG 使用 SSI | 否 | 否 | 否 | 否 |

归根结底，一条**只读快照查询**的内部路径是：`定位索引记录 -> 检查版本元数据 (DB_TRX_ID 或 xmin/xmax) -> 不可见则沿版本链回溯 -> 返回首个可见版本`；而一条**更新语句**的内部路径是：`当前读定位最新记录 -> 按隔离级别加 Record / Next-Key Lock（阻塞或死锁检测）-> 写入新版本与 Undo 或堆表新元组 -> 提交时持久化 WAL 并释放排他锁`。

工程上排查并发异常与锁等待，可以按四步自顶向下定位：

1. **查事务与快照**：先检查是否存在长时间未提交的活跃事务（InnoDB 查 `information_schema.innodb_trx`，PostgreSQL 查 `pg_stat_activity` 中 `idle in transaction`），确认是否由长事务钉死低水位。
2. **查锁等待链**：查看当前持锁与等待关系（InnoDB 查 `performance_schema.data_lock_waits` 及 `SHOW ENGINE INNODB STATUS`，PostgreSQL 查 `pg_locks`），分清是行锁热点还是间隙锁扩大范围。
3. **核对索引命中**：确认 `UPDATE / SELECT ... FOR UPDATE` 是否走到了预期索引——一旦退化为全表扫描，InnoDB 在 RR 下会对整张聚簇索引所有记录与间隙加锁。
4. **审视跨行不变式**：若业务存在“先读聚合/集合，再改其中某几行”的逻辑，切勿依赖默认 RR/SI，需显式加锁、建立唯一约束或启用 SSI 并实现 `40001` 自动重试。

## 1.5 常见误区

1. **“MVCC 就是完全无锁。”**  
   错。MVCC 只让普通快照读避开了写锁，但更新同一行时的写写互斥、当前读的范围防幻读，依然强依赖行锁、间隙锁与死锁检测。
2. **“MySQL 的 RR 永远不会读到其他事务新提交的数据。”**  
   错。在 RR 事务中，如果先执行一次快照读，随后执行了当前读或 `UPDATE` 命中其他事务新提交的行，当前事务改写该行后将 `DB_TRX_ID` 变为自身 ID，随后的快照读命中 ReadView 规则 1 就会读到新值。
3. **“快照隔离 (SI) 已经足够强，不需要关心业务不变式。”**  
   错。凡是“先查集合条件、再修改其中某几行”的跨行约束，在 SI 下都可能触发写偏斜，必须按并发模型选用 `FOR UPDATE`、唯一约束或 SSI。

## 本章关键 takeaway

1. MVCC 的本质是用历史版本存储与快照可见性判断换取读并发，而非消灭并发冲突。
2. InnoDB 通过聚簇索引隐藏列 (`DB_TRX_ID / DB_ROLL_PTR`) + Undo Log 版本链 + ReadView 四条规则实现 MVCC，RC 与 RR 的分叉核心在于是否每条语句重建 ReadView。
3. PostgreSQL 把多版本元组直接放在堆表页中 (`xmin / xmax / t_ctid`)，带来快速回滚的同时也引入了死元组膨胀与 `VACUUM` 运维成本。
4. InnoDB 在 RR 下靠 Record Lock、Gap Lock 与 Next-Key Lock 锁住键值及区间防止幻读，但也增大了间隙锁交叉引发死锁的概率。
5. 快照隔离无法阻止修改不同行的写偏斜，必须借助悲观锁 (`FOR UPDATE`) 或基于 `SIREAD` 反依赖检测的 SSI 才能达到真正的可串行化。

## 参考资料

1. Martin Kleppmann, *Designing Data-Intensive Applications*, Chapter 7: Transactions  
   https://ddia.vonng.com/ch7/
2. MySQL 8.4 Reference Manual, *InnoDB Multi-Versioning*  
   https://dev.mysql.com/doc/refman/8.4/en/innodb-multi-versioning.html
3. MySQL 8.4 Reference Manual, *InnoDB Locking*  
   https://dev.mysql.com/doc/refman/8.4/en/innodb-locking.html
4. PostgreSQL Documentation, *Concurrency Control & MVCC*  
   https://www.postgresql.org/docs/current/mvcc.html
5. PostgreSQL Documentation, *Transaction Isolation (SSI)*  
   https://www.postgresql.org/docs/current/transaction-iso.html
6. Hal Berenson et al., *A Critique of ANSI SQL Isolation Levels* (SIGMOD 1995)  
   https://www.microsoft.com/en-us/research/wp-content/uploads/2016/02/tr-95-51.pdf
7. Michael J. Cahill, Uwe Röhm, Alan D. Fekete, *Serializable Isolation for Snapshot Databases* (SIGMOD 2008)  
   https://dl.acm.org/doi/10.1145/1376616.1376690
