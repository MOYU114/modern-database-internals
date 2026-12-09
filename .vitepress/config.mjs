import { withMermaid } from 'vitepress-plugin-mermaid'
import markdownItCjkFriendly from 'markdown-it-cjk-friendly'

// 默认根路径 '/' 适配 Vercel / Cloudflare Pages 与自定义域名；
// GitHub Pages 工作流通过环境变量 VITEPRESS_BASE=/modern-database-internals/ 自动注入子路径。
const base = process.env.VITEPRESS_BASE || '/'

export default withMermaid({
  lang: 'zh-CN',
  title: '现代数据库与分布式存储实现',
  description: '从单机内核、分布式共识、查询优化到 OLAP 与向量多模架构的开源技术书籍',
  base,
  cleanUrls: true,
  lastUpdated: true,

  markdown: {
    math: true,
    lineNumbers: false,
    config(md) {
      md.use(markdownItCjkFriendly)
    }
  },

  mermaid: {},

  themeConfig: {
    siteTitle: '现代数据库与分布式存储实现',

    nav: [
      { text: '目录总览', link: '/README' },
      { text: '存储与分布式', link: '/01-存储内核与物理布局/01-存储系统全景与设计权衡' },
      { text: '查询引擎与优化', link: '/03-查询引擎与查询优化/README' },
      { text: 'OLAP 与 ClickHouse', link: '/04-OLAP现代架构与ClickHouse/02-ClickHouse架构概览' },
      { text: '向量数据库', link: '/05-向量与多模数据库实现/README' },
      { text: '产品架构对比', link: '/07-主流产品架构与横向对比/README' }
    ],

    sidebar: [
      {
        text: '导读',
        items: [
          { text: '全书目录与阅读路线', link: '/README' }
        ]
      },
      {
        text: '第一部分：存储内核与物理布局',
        collapsed: false,
        items: [
          { text: '01 存储系统全景与设计权衡', link: '/01-存储内核与物理布局/01-存储系统全景与设计权衡' },
          { text: '02 存储引擎内核（B+Tree 与 LSM）', link: '/01-存储内核与物理布局/02-存储引擎内核（行存列存、B+Tree与LSM-Tree）' },
          { text: '03 索引设计与裁剪机制', link: '/01-存储内核与物理布局/03-索引设计与裁剪机制' },
          { text: '04 写入路径、WAL、崩溃恢复与 Compaction', link: '/01-存储内核与物理布局/04-写入路径、WAL、崩溃恢复与Compaction' },
          { text: '05 读取路径、缓存与 IO 优化', link: '/01-存储内核与物理布局/05-读取路径、缓存与IO优化' },
          { text: '06 实战专题：MySQL InnoDB 索引优化', link: '/01-存储内核与物理布局/06-实战专题：MySQL InnoDB索引与查询优化' }
        ]
      },
      {
        text: '第二部分：分布式系统与控制面',
        collapsed: false,
        items: [
          { text: '01 事务与并发控制（MVCC 与锁）', link: '/02-分布式系统与控制面/01-事务与并发控制（MVCC与分布式提交）' },
          { text: '02 分布式架构（分片、Raft 与 Percolator）', link: '/02-分布式系统与控制面/02-分布式数据库架构设计（分片、复制与一致性）' }
        ]
      },
      {
        text: '第三部分：查询引擎与查询优化',
        collapsed: false,
        items: [
          { text: '模块总览：SQL 全生命周期', link: '/03-查询引擎与查询优化/README' },
          { text: '01 列式格式、编码与 Arrow 内存标准', link: '/03-查询引擎与查询优化/01-列式文件格式、编码与内存标准（Parquet、ORC与Arrow）' },
          { text: '02 执行模型、物化、推拉与并行基础', link: '/03-查询引擎与查询优化/02-查询执行模型、物化、推拉架构与并行基础' },
          { text: '03 单核加速：SIMD 与查询编译（JIT）', link: '/03-查询引擎与查询优化/03-单核硬件加速：SIMD向量化与查询编译（LLVM-JIT）' },
          { text: '04 多核调度：Morsel-Driven 与 NUMA', link: '/03-查询引擎与查询优化/04-多核并行调度与资源协调（Morsel-Driven与NUMA）' },
          { text: '05 核心算子：Hash Join、聚合与 Shuffle', link: '/03-查询引擎与查询优化/05-核心物理算子与通信：Hash-Join、聚合与Shuffle' },
          { text: '06 优化器内核：RBO 与 Cascades CBO', link: '/03-查询引擎与查询优化/06-查询优化器内核：逻辑重写、RBO与Cascades-CBO' },
          { text: '07 基数估计、代价模型与 AQE', link: '/03-查询引擎与查询优化/07-基数估计、代价模型与自适应执行（AQE）' }
        ]
      },
      {
        text: '第四部分：现代 OLAP 与 ClickHouse',
        collapsed: false,
        items: [
          { text: '01 OLTP 与 OLAP 架构取舍', link: '/04-OLAP现代架构与ClickHouse/01-OLTP与OLAP架构取舍' },
          { text: '02 ClickHouse 架构概览', link: '/04-OLAP现代架构与ClickHouse/02-ClickHouse架构概览' },
          { text: '03 ClickHouse MergeTree 存储与表引擎', link: '/04-OLAP现代架构与ClickHouse/03-MergeTree存储与表引擎' },
          { text: '04 ClickHouse 写入路径、Part 合并与生命周期', link: '/04-OLAP现代架构与ClickHouse/04-写入路径、Part合并与生命周期' },
          { text: '05 ClickHouse 查询加速、索引与向量化执行', link: '/04-OLAP现代架构与ClickHouse/05-查询加速、索引与向量化执行' }
        ]
      },
      {
        text: '第五部分：向量与多模数据库实现',
        collapsed: true,
        items: [
          { text: '专题总览与学习路线', link: '/05-向量与多模数据库实现/README' },
          { text: '01 向量数据库底层实现', link: '/05-向量与多模数据库实现/01-向量数据库底层实现' },
          { text: '02 索引加速与混合检索执行', link: '/05-向量与多模数据库实现/02-索引加速与混合检索执行' },
          { text: '03 向量数据库产品架构与选型', link: '/05-向量与多模数据库实现/03-向量数据库产品架构与选型' },
          { text: '04 LanceDB 与 Lance 格式初探', link: '/05-向量与多模数据库实现/04-LanceDB与Lance列式格式初探' },
          {
            text: 'Milvus 深度解析',
            collapsed: true,
            items: [
              { text: '01 系统架构与存算分离', link: '/05-向量与多模数据库实现/Milvus深度解析/01-Milvus系统架构与存算分离' },
              { text: '02 写入链路、WAL 与 Segment', link: '/05-向量与多模数据库实现/Milvus深度解析/02-写入链路、WAL与Segment生命周期' },
              { text: '03 Knowhere 引擎与过滤检索', link: '/05-向量与多模数据库实现/Milvus深度解析/03-Knowhere引擎、索引构建与过滤检索' },
              { text: '04 分布式查询与多租户治理', link: '/05-向量与多模数据库实现/Milvus深度解析/04-分布式查询执行、一致性与多租户治理' }
            ]
          },
          {
            text: 'LanceDB 与 Lance 深度解析',
            collapsed: true,
            items: [
              { text: '01 无 RowGroup 物理布局', link: '/05-向量与多模数据库实现/LanceDB深度解析/01-Lance文件格式与无RowGroup物理布局' },
              { text: '02 Fragment、Manifest 与动态更新', link: '/05-向量与多模数据库实现/LanceDB深度解析/02-表层机制：Fragment、Manifest与动态更新' },
              { text: '03 磁盘向量索引流水线', link: '/05-向量与多模数据库实现/LanceDB深度解析/03-磁盘向量索引流水线：IVF-PQ、IVF-RQ与HNSW' },
              { text: '04 多模态执行与 AI 生态集成', link: '/05-向量与多模数据库实现/LanceDB深度解析/04-多模态查询执行、混合检索与AI生态集成' }
            ]
          },
          {
            text: 'Qdrant 与融合引擎补充',
            collapsed: true,
            items: [
              { text: '01 Qdrant：Filterable HNSW', link: '/05-向量与多模数据库实现/Qdrant与融合引擎补充/01-Qdrant内核：Filterable-HNSW与基数估计选路' },
              { text: '02 关系与 OLAP 原生向量实现', link: '/05-向量与多模数据库实现/Qdrant与融合引擎补充/02-关系与OLAP引擎原生向量实现（pgvector与Doris・StarRocks・ClickHouse）' }
            ]
          }
        ]
      },
      {
        text: '第六部分：治理、可观测与性能调优',
        collapsed: true,
        items: [
          { text: '01 可靠性、可观测性与性能诊断', link: '/06-治理安全与可观测性/01-可靠性可观测性与性能诊断' },
          { text: '02 系统可靠性与运行实践', link: '/06-治理安全与可观测性/02-系统可靠性与运行实践' },
          { text: '03 数据库性能分析与调优方法论', link: '/06-治理安全与可观测性/03-数据库性能分析与调优方法论' }
        ]
      },
      {
        text: '第七部分：主流产品架构与横向对比',
        collapsed: true,
        items: [
          { text: '模块总览', link: '/07-主流产品架构与横向对比/README' },
          { text: '横向对比：关系型与 OLAP 架构', link: '/07-主流产品架构与横向对比/横向对比/01-关系型与OLAP数据库架构横向对比' },
          { text: '横向对比：主流向量数据库架构', link: '/07-主流产品架构与横向对比/横向对比/02-主流向量数据库架构横向对比' },
          { text: 'MySQL 8.4 LTS 架构解析', link: '/07-主流产品架构与横向对比/产品架构/MySQL/架构解析' },
          { text: 'PostgreSQL 18 架构解析', link: '/07-主流产品架构与横向对比/产品架构/PostgreSQL/架构解析' },
          { text: 'ClickHouse 25.8+ 架构解析', link: '/07-主流产品架构与横向对比/产品架构/ClickHouse/架构解析' },
          { text: 'Apache Doris 3.x 架构解析', link: '/07-主流产品架构与横向对比/产品架构/Apache-Doris/架构解析' },
          { text: 'StarRocks 架构解析', link: '/07-主流产品架构与横向对比/产品架构/StarRocks/架构解析' },
          { text: 'Apache HugeGraph 架构解析', link: '/07-主流产品架构与横向对比/产品架构/Apache-HugeGraph/架构解析' }
        ]
      },
      {
        text: '第八部分：外围数据管道与读模型',
        collapsed: true,
        items: [
          { text: '00 全链路概览', link: '/08-外围数据管道与读模型/00-全链路概览' },
          { text: '01 消息系统与事件驱动', link: '/08-外围数据管道与读模型/01-消息系统与事件驱动' },
          { text: '02 对象存储与存储桶', link: '/08-外围数据管道与读模型/02-对象存储与存储桶' },
          { text: '03 搜索引擎与读模型', link: '/08-外围数据管道与读模型/03-搜索引擎与读模型' },
          { text: '04 异步一致性与数据同步', link: '/08-外围数据管道与读模型/04-异步一致性与数据同步' },
          {
            text: '应用接入参考',
            collapsed: true,
            items: [
              { text: '01 网关与流量治理', link: '/08-外围数据管道与读模型/应用接入参考/01-网关与流量治理' },
              { text: '02 缓存与一致性', link: '/08-外围数据管道与读模型/应用接入参考/02-缓存与一致性' },
              { text: '03 微服务配置与服务发现', link: '/08-外围数据管道与读模型/应用接入参考/03-微服务配置与服务发现' },
              { text: '04 SQL 与事务事实源', link: '/08-外围数据管道与读模型/应用接入参考/04-SQL与事务事实源' },
              { text: '05 NoSQL 与缓存型数据服务', link: '/08-外围数据管道与读模型/应用接入参考/05-NoSQL与缓存型数据服务' }
            ]
          }
        ]
      },
      {
        text: '附录',
        collapsed: true,
        items: [
          { text: '数据库核心术语表', link: '/appendices/数据库术语表' }
        ]
      }
    ],

    socialLinks: [
      { icon: 'github', link: 'https://github.com/MOYU114/modern-database-internals' }
    ],

    search: {
      provider: 'local',
      options: {
        translations: {
          button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
          modal: {
            noResultsText: '未找到相关内容',
            resetButtonTitle: '清除查询',
            footer: { selectText: '选择', navigateText: '切换', closeText: '关闭' }
          }
        }
      }
    },

    outline: {
      level: [2, 3],
      label: '本页目录'
    },

    docFooter: {
      prev: '上一章',
      next: '下一章'
    },

    lastUpdated: {
      text: '最后更新于'
    },

    returnToTopLabel: '回到顶部',
    sidebarMenuLabel: '目录',
    darkModeSwitchLabel: '主题切换',

    footer: {
      message: '基于公开论文与开源数据库实现整理的开放学习书籍',
      copyright: 'Modern Database Internals'
    }
  }
})
