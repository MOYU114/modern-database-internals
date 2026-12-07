# 04. SQL 与事务事实源

> [返回全链路概览](../00-全链路概览.md) · [上一篇：微服务配置与服务发现](./03-微服务配置与服务发现.md) · [下一篇：NoSQL 与缓存型数据服务](./05-NoSQL与缓存型数据服务.md)

关系数据库适合担任业务事实源，不是因为 SQL “更高级”，而是它把 Schema、约束、事务、索引、恢复和审计整合为一个可验证的状态边界。订单、账户、授权和库存等需要强不变量的数据，通常应首先在此处完成提交。

## 4.1 事务承诺、MVCC 与隔离边界

ACID 中，原子性（Atomicity）保证一组修改要么全部提交要么全部回滚；一致性（Consistency）要求提交后满足业务与约束不变量；隔离性（Isolation）处理并发事务的可见性；持久性（Durability）保证成功提交在崩溃后可恢复。需要注意，数据库事务**不会**自动覆盖跨系统副作用：本地事务提交并不能原子地发送通知或更新外部搜索引擎。

现代关系型数据库（MySQL InnoDB、PostgreSQL）普遍采用 **MVCC（多版本并发控制）** 让读者看到特定版本快照、写者创建新版本，减少读写互相阻塞（内核机制详见 [事务与并发控制](../../02-分布式系统与控制面/01-事务与并发控制（MVCC与分布式提交）.md)）。但切忌把“使用了 MVCC”等同于“已可串行化”：

- **Read Committed（RC）**：每次语句读取最新已提交快照，锁粒度更小、间隙锁冲突更低，但同一事务内两次查询可能出现不可重复读。
- **Repeatable Read（RR）**：MySQL InnoDB 借由 Next-Key Lock 抑制大部分当前读幻读；PostgreSQL 的 RR 实质为快照隔离（Snapshot Isolation），仍可能出现并发互检引发的**写偏差（Write Skew）**，强不变量场景需显式 `SELECT ... FOR UPDATE` 或使用 `SERIALIZABLE`。

| 隔离级别 | 脏读 | 不可重复读 | 幻读 / 写偏差 | MySQL / PostgreSQL 工程实践建议 |
| --- | --- | --- | --- | --- |
| **Read Committed** | 不可能 | 可能 | 可能 | PostgreSQL 默认级别；高并发热点更新下可显著降低死锁率 |
| **Repeatable Read** | 不可能 | 不可能 | PG 存在写偏差；MySQL 快照读无幻读 | MySQL InnoDB 默认级别；强不变量扣减配合 `FOR UPDATE` 或乐观锁版本列 |
| **Serializable** | 不可能 | 不可能 | 不可能 | 冲突回滚重试成本高，仅用于对隔离语义极度严苛的账务核心路径 |

## 4.2 约束、索引与幂等防重

主键、唯一约束、外键和 `CHECK` 是将关键业务不变量下沉到事实源的最可靠手段。唯一约束尤其适合配合消息队列或接口重试实现严格幂等：例如在流水表上建立 `(event_id)` 或 `(merchant_id, out_trade_no)` 唯一索引，利用数据库原子判重拒绝重复消费，远比“先 `SELECT` 检查再 `INSERT`”更安全。

索引能显著缩短读路径，但每多建一个二级索引，都会在写入时增加 B+Tree 页分裂、WAL 日志量、内存占用以及锁维护成本。设计索引应从高频查询的过滤条件、排序方式与字段选择性出发，遵循最左前缀与覆盖索引原则，而不是盲目为每列单独建索引。

## 4.3 连接池 Sizing 经验公式与防连接风暴

应用接入 SQL 数据库时最常见的反模式是把连接池 `maximumPoolSize` 调得极大（例如每台服务配 200 条连接）。事实上，**数据库连接数并非越大越好**：

1. **服务端资源放大**：每条活跃连接在数据库侧都会分配独立线程/进程与排序、会话内存（MySQL 线程栈与临时缓冲，PostgreSQL 独立 Backend 进程）；
2. **上下文切换与内部锁争用**：当并发活跃查询远超数据库物理 CPU 核数时，操作系统频繁切换线程，且大量会话争抢 Buffer Pool 锁、行锁与 WAL 写入锁，导致整体吞吐断崖式下跌、长尾延迟飙升。

HikariCP 社区通过大量压测总结出的单数据库实例合理活跃连接数经验起点如下：

$$connections = ((core\_count \times 2) + effective\_spindle\_count)$$

在现代 NVMe SSD 环境下，磁盘随机并发能力较强但瓶颈仍高度受限于数据库 CPU 核数与锁争用，因此单库总活跃连接数通常控制在 CPU 核数的 **2～4 倍**附近即可逼近吞吐拐点。工程落地时应严格落实三项配额纪律：

- **全局连接预算**：确保 `业务实例最大扩容数 × 单实例 maxPoolSize < 数据库 max_connections × 70%`（为 DBA 应急管理、主从复制与监控探针预留安全水位）。
- **引入连接代理层**：当微服务规模达数百个节点、哪怕每实例仅配 5～10 条连接也会耗尽后端连接数时，应在前端部署 **PgBouncer（事务级复用）** 或 **ProxySQL** 收敛长连接，防止发布期引发**连接风暴**。
- **快速失败超时**：设置较短的 `connectionTimeout`（如 1～3s）与连接泄漏告警阈值，池满时快速拒绝并向上游传递背压，而不是让请求无限排队拖死整机。

常用连接池核心参数工程参考（以 HikariCP 为例）：

| 参数 | 参考值 | 工程作用与避坑要点 |
| --- | --- | --- |
| `maximumPoolSize` | 10～30（视实例数按总预算反推） | 严禁盲目设成 100+；优先压低单 SQL 耗时而非堆连接数 |
| `minimumIdle` | 建议与 `maximumPoolSize` 一致 | 固定池大小避免突发流量时临时建连与 TCP/TLS 握手毛刺 |
| `connectionTimeout` | 1000～3000 ms | 池满时快速失败释放请求线程，严禁使用默认 30s 造成级联堆积 |
| `maxLifetime` | 略小于 DB `wait_timeout`（如 15～25 min） | 提前主动淘汰老连接，防止拿到已被服务端或防火墙掐断的僵尸连接 |
| `leakDetectionThreshold` | 5000～10000 ms | 捕获未归还连接的编码泄漏（如忘记关闭事务或流式游标） |

## 4.4 读写分离与“刚写完读不到”的三种工程解法

通过主从复制将只读流量导向只读副本（Read Replica）可有效扩展读吞吐，但由于主库提交与从库重放 Binlog/WAL 之间存在**复制延迟（Replication Lag）**，直接读写分离会破坏“写后读己（Read-Your-Writes）”语义——典型故障是用户刚创建完订单，跳转详情页却提示“订单不存在”。

工程上根据一致性要求与改造成本，主要有三种标准解法：

| 解法 | 实现机制 | 适用场景 | 核心权衡 |
| --- | --- | --- | --- |
| **1. 关键路径强制走主** | 在事务提交后的强一致读接口显式打标（如 `@ForceMaster` 或 SQL Hint `/*FORCE_MASTER*/`）路由至主库 | 支付结果核验、下单后立查订单、权限变更校验 | 实现最简单、零额外协调；需克制使用范围，防止主库读负载失控 |
| **2. 复制位点等待追平（GTID / LSN）** | 写提交后记录事务位点（MySQL `GTID` 或 PG `pg_current_wal_lsn()`），读从库前等待该位点重放完成，超时则降级回主库 | 读多写少、希望尽可能利用从库算力又不能读旧值 | 严格满足因果一致；延迟高时读请求会短暂阻塞等待 |
| **3. 写后短暂会话粘性路由** | 写成功后在本地/Redis 写入 `sticky:{user_id} -> master`（TTL 设为略大于 P99 复制延迟，如 2～3s），窗口内该用户读请求走主库 | 用户维度的表单提交后立即刷新页面等交互体验场景 | 对业务查询代码几乎透明；仅保障单会话/单用户视角，非全局强一致 |

以 MySQL GTID 与 PostgreSQL WAL LSN 为例，读代理或应用层在从库执行的核心追平等待逻辑如下：

```mermaid
flowchart LR
    App["应用服务"] -->|"写请求"| M["主库 (Master)"]
    M -.->|"Binlog / WAL 异步复制"| R["只读从库 (Replica)"]
    App --> Router{"读路由判定"}
    Router -->|"强一致标记 / 粘性窗口内"| M
    Router -->|"携带 GTID / LSN"| Wait["从库位点等待 (超时降级主库)"]
    Wait --> R
    Router -->|"允许最终一致普通读"| R
```

```sql
-- [MySQL] 1. 主库提交后获取当前会话产生的 GTID
SELECT @@SESSION.gtid_executed;
-- [MySQL] 2. 读从库前等待从库追平，超时 200ms（返回 0 已追平，1 超时则降级走主库）
SELECT WAIT_FOR_EXECUTED_GTID_SET('3e11fa47-71ca-11e1-9e33-c80aa9429562:1-1024', 0.2);

-- [PostgreSQL] 1. 主库提交后记录写入位点
SELECT pg_current_wal_lsn();
-- [PostgreSQL] 2. 从库校验重放位点是否已追上目标 LSN（返回 true 可安全读从库）
SELECT pg_last_wal_replay_lsn() >= '0/16B3748'::pg_lsn;
```

## 4.5 短事务拆分与批量写入优化

### 警惕“事务内嵌外部 RPC”反模式

数据库最常见的雪崩诱因之一，是在开启本地事务并持有行锁后，在事务内部同步调用外部 HTTP/RPC 接口（如调用三方风控、发短信或远程扣券）。一旦外部接口 RT 抖动至 3 秒，不仅行锁被长期占用引发并发死锁与等待队列爆满，长事务还会阻塞 MVCC Undo 清理与 PostgreSQL VACUUM，迅速耗尽整个连接池。

正确做法是**将外部 I/O 彻底移出事务边界**，拆分为“无锁预校验 → 外部 RPC → 短事务条件更新（CAS）”：

```python
# 错误模式：事务内发起网络 RPC，长时间占锁与占连接
# with db.transaction():
#     order = db.query_for_update(order_id)
#     pay_resp = payment_rpc.charge(order)        # 危险：慢 RPC 拖垮数据库
#     db.execute("UPDATE orders SET status='PAID' WHERE id=%s", order_id)

# 正确模式：外部 RPC 在事务外执行，落库使用极短事务 + 状态机 CAS + 本地事件表
order = db.query("SELECT id, amount, status FROM orders WHERE id=%s", order_id)
pay_resp = payment_rpc.charge(order, idempotency_key=f"pay:{order_id}")

with db.transaction():
    rows = db.execute(
        "UPDATE orders SET status='PAID', pay_no=%s WHERE id=%s AND status='PENDING'",
        (pay_resp.trade_no, order_id),
    )
    if rows == 1:
        db.execute("INSERT INTO outbox_events(event_id, payload) VALUES (%s, %s)", ...)
```

### 批量写入与事务提交合并

循环逐条执行单行 `INSERT`（且开启 autocommit）会导致每行都经历一次网络 RTT、SQL 解析以及 WAL `fsync` 刷盘，写入吞吐极低。工程上应合并为多值批写语句（或开启驱动 `rewriteBatchedStatements=true`、PostgreSQL 大批量导入优先使用 `COPY`）：

```sql
INSERT INTO audit_logs (tenant_id, action, created_at)
VALUES
  (101, 'LOGIN',  '2026-01-10 10:00:01'),
  (101, 'EXPORT', '2026-01-10 10:00:02'),
  (102, 'UPDATE', '2026-01-10 10:00:03');
```

单批规模通常控制在 **200～1000 行**之间：既能把吞吐提升一个数量级，又能避免单条语句过长触发 `max_allowed_packet` 限制，或因单个超大事务导致主从复制延迟陡增。

### 生产 SQL 接入高频避坑清单

- **深分页改游标 Seek 分页**：`LIMIT 100000, 20` 会让存储引擎扫描并丢弃前十万行再回表，耗时随页码线性恶化；翻页列表应改为基于主键或有序键的连续游标查询 `WHERE id > :last_seen_id ORDER BY id ASC LIMIT 20`。
- **杜绝隐式类型转换与索引列函数计算**：例如对 `varchar` 索引列传入整数（`WHERE phone = 13800138000`）或写 `WHERE DATE(created_at) = '2026-05-01'` 会直接令 B+Tree 索引失效退化为全表扫描，应改写为范围条件 `created_at >= '2026-05-01 00:00:00' AND created_at < '2026-05-02 00:00:00'`。
- **监控长事务与未提交空闲会话**：超过数分钟未提交的 `idle in transaction` 会钉住 MVCC 最早活跃读视图，导致 MySQL Undo History List 暴涨或 PostgreSQL Autovacuum 无法回收死元组引发严重表膨胀。
- **扩展边界与按聚合根分片**：当单机写吞吐逼近物理上限、不得不考虑分库分片时，切忌直接引入昂贵的跨分片 XA 两阶段提交；应优先按业务聚合根选定分片键（例如订单表、订单明细表与支付流水表统一按 `user_id` 或 `order_id` 同键路由），让核心交易事务继续闭环在单分片本地 ACID 事务内，跨维度的运营查询则交由下游 CDC 同步至 OLAP 引擎承接。

有关 MySQL/PostgreSQL 存储内核与分布式事务演进，可延伸阅读 [MySQL 架构解析](../../06-主流产品架构与横向对比/产品架构/MySQL/架构解析.md) 与 [PostgreSQL 架构解析](../../06-主流产品架构与横向对比/产品架构/PostgreSQL/架构解析.md)。

## 4.6 本章关键 takeaway

1. SQL 数据库的核心价值在于以事务、约束与恢复机制提供可验证的业务事实提交边界，唯一约束是幂等防重的可靠基石。
2. 连接池绝非越大越好，需按 CPU 核数控制单库总并发水位，必要时以 PgBouncer/ProxySQL 收敛连接风暴。
3. 读写分离必须显式治理复制延迟，按业务一致性等级选用强制走主、GTID/LSN 等待或写后短暂粘性路由。
4. 严禁在数据库事务内调用外部网络 RPC，高吞吐写入应采用受控批量的多值 `INSERT` 或 `COPY` 合并刷盘开销。

## 参考资料

- [HikariCP Wiki: About Pool Sizing](https://github.com/brettwooldridge/HikariCP/wiki/About-Pool-Sizing)
- [MySQL 8.4 Reference Manual: Replication with GTIDs](https://dev.mysql.com/doc/refman/8.4/en/replication-gtids.html)
- [PostgreSQL Documentation: Concurrency Control](https://www.postgresql.org/docs/current/mvcc.html)
