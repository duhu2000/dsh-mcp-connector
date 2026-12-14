# 用企查查核对企业数据、法律条文、标讯和文档

在 DeepSeek Harness 打开 **MCP 连接器 → 市场**，搜索「工商变更」「认缴出资」或「曾用名」等问题关键词。点击匹配卡片上的「查看 N 个使用场景」，或从「已安装」中对应连接器的使用场景入口进入。市场卡片显示该连接器的全部场景。「已安装」只列出当前工作区中所选服务的场景。两处均可按关键词筛选。选题进入详情后也可切换使用场景。若当前版本没有该入口，可直接使用下方模板。

- [工商变更与报道日期](#changes) · [直接持股和认缴出资](#shares) · [同名与曾用名](#identity)
- [企业工商（27）](#qcc-company) · [法律数据（4）](#qcc-legal) · [招投标（3）](#qcc-tender) · [智能文档解析（3）](#qcc-document)

## 从原问题继续

1. 已有充分依据时可以结束。有缺项时，选对工作区和数据源，核对费用、账号权限及数据去向。已有有效连接可复用，尚未连接时按需授权，完成后回到所选使用场景。历史信息和文档解析还需核对开通条件。
2. 在「工具」中确认工具名和来源。只看到缓存、授权成功或工具清单时，还没有获得业务结果。发现异常时参照[查找与恢复](TOOL-SEARCH-RECOVERY.md)。
3. 填写主体或关键词，可附上允许共享的原问题和已核实的必要片段。插件不会自动读取上一段对话。预览后带入会话草稿，由你核对并发送。不要粘贴密码、凭据、未获许可的个人信息、客户名单或内部文件。
4. 对照下方核验要点，按返回范围逐项区分已核实、未取得、时点不符和来源冲突。页面未展示、无权限和查询无结果要分别说明。查询时间、数据覆盖截止时间和事件日期各自记录。

下列三个问题用于演示核验方法。示例企业的具体登记事实均未在本页作出认定。可先用合成材料复核判断规则，无须连接服务。

<a id="changes"></a>
## 如何核对最近一次工商变更，并把最近的新闻报道分开列？

> 追觅创新科技（苏州）有限公司最近一次工商变更是什么？请列出日期、变更前后内容，并把最近的新闻报道分开列。

选择 **P01** 核对主体和变更事项，按登记日期排列，同日多项并列。先复用已有报道。缺报道且确需另查时，核对费用及范围后单独使用 **P18**。工商变更工具自身不提供新闻列表。品牌新闻不能直接归到某家登记公司。

| 合成材料（虚构主体甲） | 可复核的输出 |
| --- | --- |
| 4 月 8 日报道，正文只提到地址发生变化 | 报道表列 4 月 8 日。登记日期和前后值待核。 |
| 登记记录为 4 月 3 日，地址从甲地变为乙地，另有同日名称变更但缺旧名 | 登记表分两行。地址可对照，名称旧值待核。 |
| 5 月 1 日查询，无法确认返回范围覆盖至当日 | 仅称「所见记录中最近日期为 4 月 3 日」。 |

交付时，登记表列主体、日期、事项、变更前、变更后及依据。报道表列媒体、发布日期、标题、涉及主体和原始链接。另列缺项、查询时间和覆盖范围。

<a id="shares"></a>
## 怎样核对直接股东、持股比例和认缴出资额？

> 杭州复盘会智能科技有限公司有哪些直接股东？各自的直接持股比例和认缴出资额是多少？

选择 **P02**。按股东逐行列示名称、直接持股比例、认缴出资额、单位、来源和日期。若返回下一页游标，说明尚未覆盖的范围，按用户许可继续。切勿用受益所有人份额、实缴额或注册资本倒推缺失值。

合成核对题：股东甲仅有「认缴 20 万元」，股东乙仅有「持股 15%」。应保留甲的比例、乙的认缴额两处缺项，不能推出其他股东持有 85%。

<a id="identity"></a>
## 同名企业和曾用名怎样区分？

> 2019 年的苏州朗动网络科技有限公司，现在叫什么？今天的同名公司是哪年成立的？

选择 **X01**。优先用旧材料上的统一社会信用代码核对当前登记主体，再对照今天同名公司的代码、成立日期和名称沿革。每个主体单独记录证据，需追加查询时先确认。已有代码不足、存在多名候选或缺少沿革证明时，列出待取得的材料，避免代替合同审查。

合成核对题：2019 年材料的主体代码为甲，今天的同名企业代码为乙且成立于 2022 年。不能把乙当作 2019 年的主体。甲的现名仍需由甲的登记记录证明。

## 按任务选择工具

替换模板里的双花括号字段后再使用。工具名和字段以当前账号发现的定义与真实返回为准。每条链接只包含固定渠道和场景编号，查询参数无需写在链接里。

<!-- qcc-cases:start -->

<a id="qcc-company"></a>
## 企查查·企业工商

<a id="p01"></a>
### P01 · 企业最新工商变更

这家公司最近一次工商变更是什么？请列出日期和变更前后内容，新闻报道另列。

> 请使用企查查，核对「{{company}}」最近一次工商变更，列登记日期、事项、变更前、变更后和来源，同日多项并列。已有新闻按报道日期另列，无材料标待补。注明查询时间、覆盖范围及缺项，范围不足只报已见记录。

- **工具** `qcc-company` / `get_change_records` · [查看企查查说明](https://agent.qcc.com/data/qcc-company/get_change_records?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P01)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。按返回记录筛选日期，无日期及翻页参数。
- **核验** 主体、日期、事项及前后值可核对，同日变更齐列，新闻与登记分开。覆盖不明时只报告可见范围内最近记录。

<a id="p02"></a>
### P02 · 股东结构

这家公司有哪些直接股东？他们各持股多少、认缴多少钱？

> 请使用企查查，核对{{company}}的直接股东，逐人或逐家列持股比例、认缴出资额及单位。实缴和持股数单列，缺项不反推，注明来源和返回范围。

- **工具** `qcc-company` / `get_shareholder_info` · [查看企查查说明](https://agent.qcc.com/data/qcc-company/get_shareholder_info?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P02)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。可选 cursor（后续页游标）。
- **核验** 每位直接股东的持股比例与认缴金额都有依据。股东未列全或仅有持股数时，标出尚未核实的部分。

<a id="p03"></a>
### P03 · 实际控制人

谁实际控制这家公司？直接持股比例与表决权比例各是多少？

> 请使用企查查，查询{{company}}的实际控制人，分列姓名或名称、直接持股、总持股和表决权比例。注明范围和缺项，不以第一大股东推定实际控制人。

- **工具** `qcc-company` / `get_actual_controller` · [查看企查查说明](https://agent.qcc.com/data/qcc-company/get_actual_controller?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P03)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。可选 cursor（后续页游标）。
- **核验** 能区分控制人、直接持股、总持股及表决权，缺少控制依据时明确无法确认。

<a id="p04"></a>
### P04 · 主要人员（高管团队）

这家公司的董事、监事和高管分别是谁，担任什么职务？

> 请使用企查查，列出{{company}}主要人员姓名和职务，按返回记录标明任期。注明名单范围和缺项，不把任期缺失解释为仍在任。

- **工具** `qcc-company` / `get_key_personnel` · [查看企查查说明](https://agent.qcc.com/data/qcc-company/get_key_personnel?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P04)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。可选 cursor（后续页游标）。
- **核验** 人员与职务能逐一对应。任期或名单范围不明时注明，避免推断任职状态。

<a id="p05"></a>
### P05 · 对外投资

这家公司直接投资了哪些企业？分别持股多少？

> 请使用企查查，查询{{company}}对外投资，列被投企业、状态及持股比例，按原单位区分认缴额与持股数。注明缺项和范围，不把参股企业都称为子公司。

- **工具** `qcc-company` / `get_external_investments` · [查看企查查说明](https://agent.qcc.com/data/qcc-company/get_external_investments?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P05)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。可选 cursor（后续页游标）。
- **核验** 投资方向、被投企业及比例可核对，参股和控制关系分开。未返回的比例保留为空。

<a id="p06"></a>
### P06 · 受益所有人识别

这家公司的受益所有人有哪些，依据是什么？

> 请使用企查查，查询{{company}}的受益所有人，按返回结果列受益类型、最终受益股份及表决权比例，另列日常经营管理人员。标注缺项和范围。

- **工具** `qcc-company` / `get_beneficial_owners` · [查看企查查说明](https://agent.qcc.com/data/qcc-company/get_beneficial_owners?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P06)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。
- **核验** 受益所有人和人员类别有明确依据，受益份额与直接持股分开，未列受益类型时标为待核。

<a id="p07"></a>
### P07 · 企业风险因子概览

这家公司在哪些风险类别下有记录？每类有几条？

> 请使用企查查，汇总{{company}}企业风险扫描返回的因子、条数和可核对明细的工具，不追加查询。注明覆盖范围和缺项，零条仅表示该项本次未见记录。

- **工具** `qcc-risk` / `get_company_risk_scan` · [查看企查查说明](https://agent.qcc.com/data/qcc-risk/get_company_risk_scan?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P07)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。
- **核验** 每类数量与返回结果一致，明确哪些类别没有覆盖。扫描摘要不能代替单项明细。

<a id="p08"></a>
### P08 · 失信信息

这家公司有失信被执行人记录吗？分别何时立案和发布？

> 请使用企查查，查询{{company}}作为失信被执行人的记录，列案号、执行法院、涉案金额、立案日期和发布日期。注明查询范围和缺项，勿与普通被执行记录混列。

- **工具** `qcc-risk` / `get_dishonest_info` · [查看企查查说明](https://agent.qcc.com/data/qcc-risk/get_dishonest_info?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P08)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。可选 cursor（后续页游标）。
- **核验** 企业角色和案号可核对，立案日期与发布日期分开。空结果仅描述本次查询范围。

<a id="p09"></a>
### P09 · 被执行人信息

这家公司作为被执行人有哪些案件？各案执行标的是多少？

> 请使用企查查，查询{{company}}作为被执行人的记录，列案号、执行法院、立案日期和执行标的，保留金额单位。注明范围与缺项，不据此推断失信。

- **工具** `qcc-risk` / `get_judgment_debtor_info` · [查看企查查说明](https://agent.qcc.com/data/qcc-risk/get_judgment_debtor_info?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P09)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。可选 cursor（后续页游标）。
- **核验** 企业在案中的角色、案号和执行标的对应，未把被执行记录归为失信记录。

<a id="p10"></a>
### P10 · 经营异常

这家公司为什么被列入经营异常名录，何时列入？

> 请使用企查查，核对{{company}}经营异常记录，列出列入日期、列入原因和决定机关。标明范围与缺项，查不到记录时不推断企业从未被列入。

- **工具** `qcc-risk` / `get_business_exception` · [查看企查查说明](https://agent.qcc.com/data/qcc-risk/get_business_exception?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P10)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。
- **核验** 有记录时列入日期、原因和机关对应。未给出移出材料时不判断移出日期。

<a id="p11"></a>
### P11 · 商标信息

这家公司申请过哪些商标？哪些已注册，哪些仍在申请？

> 请使用企查查，查询{{company}}的商标，逐项列名称、申请号或注册号、国际分类、状态、申请日和注册公告日。注明返回范围与缺项，区分申请与注册。

- **工具** `qcc-ipr` / `get_trademark_info` · [查看企查查说明](https://agent.qcc.com/data/qcc-ipr/get_trademark_info?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P11)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。可选 status（商标状态数组）、cursor（后续页游标）。
- **核验** 可以按记录区分申请与注册状态，申请日期和注册公告日期不混用。

<a id="p12"></a>
### P12 · 专利信息

这家公司有哪些专利？能区分发明公布、发明授权和法律状态吗？

> 请使用企查查，查询{{company}}的专利，列发明名称、申请号、申请日、专利类型及法律状态。注明范围和缺项，分别呈现发明公布与发明授权。

- **工具** `qcc-ipr` / `get_patent_info` · [查看企查查说明](https://agent.qcc.com/data/qcc-ipr/get_patent_info?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P12)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。可选 patent_type（类型）、status（法律状态）、cursor（后续页游标）。
- **核验** 专利类型、申请号与法律状态能逐项核对，不用申请数量代替授权数量。

<a id="p13"></a>
### P13 · 软件著作权

这家公司登记了哪些软件著作权？登记号和版本分别是什么？

> 请使用企查查，列出{{company}}已返回的软件著作权，按软件全称、版本、登记号和登记日期整理。注明年份范围和缺项，保留同名软件的不同登记记录。

- **工具** `qcc-ipr` / `get_software_copyright_info` · [查看企查查说明](https://agent.qcc.com/data/qcc-ipr/get_software_copyright_info?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P13)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。可选 year（登记年份）、cursor（后续页游标）。
- **核验** 软件名称、版本与登记号相互对应。登记年份或结果范围不全时说明。

<a id="p14"></a>
### P14 · 作品著作权

这家公司登记了哪些作品著作权？作品类别和登记号是什么？

> 请使用企查查，查询{{company}}的作品著作权，列作品名称、类别、登记号和登记日期。注明范围与缺项，软件著作权不混入作品登记清单。

- **工具** `qcc-ipr` / `get_copyright_work_info` · [查看企查查说明](https://agent.qcc.com/data/qcc-ipr/get_copyright_work_info?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P14)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。可选 year（登记年份）、cursor（后续页游标）。
- **核验** 每件作品的名称、类别及登记号可核对，无法归类的记录注明待核。

<a id="p15"></a>
### P15 · 招投标信息

这家公司参与了哪些招投标项目？哪些由它中标？

> 请使用企查查，查询{{company}}招投标记录，列项目、公告日期、招采单位、中标单位和中标金额。注明范围和缺项，仅将明确列明该企业中标的记录计为中标。

- **工具** `qcc-operation` / `get_bidding_info` · [查看企查查说明](https://agent.qcc.com/data/qcc-operation/get_bidding_info?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P15)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。可选 role（参与角色）、date_from（公告起始日 YYYY-MM-DD）、cursor（后续页游标）。
- **核验** 能核对目标企业在项目中的角色，招采、投标、被提及与已中标分开。

<a id="p16"></a>
### P16 · 资质证书

这家公司有哪些资质证书？分别是什么等级、到哪天有效？

> 请使用企查查，核对{{company}}的资质证书，列资质名称、编号、类别与等级、发证日、有效期至和证书状态。注明范围及缺项，状态未知时不判断有效。

- **工具** `qcc-operation` / `get_qualifications` · [查看企查查说明](https://agent.qcc.com/data/qcc-operation/get_qualifications?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P16)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。可选 status（证书状态）、year（发证年份）、cursor（后续页游标）。
- **核验** 证书编号、等级、有效期和状态相互对应。日期与状态冲突时明确列出冲突。

<a id="p17"></a>
### P17 · 行政许可

这家公司有哪些行政许可？发证机关和有效期分别是什么？

> 请使用企查查，查询{{company}}的行政许可，列许可证或决定文书名称、编号、许可机关、有效期和状态。注明范围和缺项，普通资质证书另行区分。

- **工具** `qcc-operation` / `get_administrative_license` · [查看企查查说明](https://agent.qcc.com/data/qcc-operation/get_administrative_license?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P17)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。可选 cursor（后续页游标）。
- **核验** 许可名称、编号、许可机关和起止日期能核对。无状态依据时不判断许可仍有效。

<a id="p18"></a>
### P18 · 新闻舆情

近期有哪些新闻报道提到了这家公司？各自何时发布、来源是什么？

> 请使用企查查，整理{{company}}的新闻舆情，列标题、来源、发布时间和链接。注明检索时段、返回范围和缺项。报道日期与登记日期分开，不额外查询工商数据。

- **工具** `qcc-operation` / `get_news_sentiment` · [查看企查查说明](https://agent.qcc.com/data/qcc-operation/get_news_sentiment?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P18)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。可选 sentiment（情感倾向）、date_from（发布起始日 YYYY-MM-DD）、cursor（后续页游标）。
- **核验** 报道的标题、来源、日期和链接可追溯。报道与登记事件分开，缺少原文时仅列可核实的线索。

<a id="p19"></a>
### P19 · 历史股东

这家公司有哪些历史股东？何时退出，退出时的持股比例是多少？

> 请使用企查查历史信息（先核实企业认证权限），查询{{company}}的历史股东，列首次持股日期、退出日期和退出时持股比例，认缴与实缴分列。注明范围和缺项，不能由退出记录推断完整股权沿革。

- **工具** `qcc-history` / `get_historical_shareholders` · [查看企查查说明](https://agent.qcc.com/data/qcc-history/get_historical_shareholders?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P19)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。历史存档需企业认证并核对权限。
- **核验** 能逐一对应股东、退出时间与退出时比例。未给出持股期间或缺少历史记录时保留缺口。

<a id="p20"></a>
### P20 · 历史法定代表人

这家公司历任法定代表人是谁？分别何时任职、何时卸任？

> 请使用企查查历史信息（先核实企业认证权限），按返回记录整理{{company}}历史法定代表人的姓名、任职和卸任日期。标注时段缺口与查询范围，不用报道日期补全任期。

- **工具** `qcc-history` / `get_historical_legal_rep` · [查看企查查说明](https://agent.qcc.com/data/qcc-history/get_historical_legal_rep?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P20)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。历史存档需企业认证并核对权限。
- **核验** 每段任期的人员和日期可核对，任期缺失、重叠或断档处单列。

<a id="p21"></a>
### P21 · 历史失信

这家公司有哪些历史失信被执行人记录？相应案号和发布日期是什么？

> 请使用企查查历史信息（先核实企业认证权限），查询{{company}}历史失信被执行人记录，列案号、执行法院、涉案金额、立案和发布日期。注明范围与缺项，不由历史记录推断是否移出名单。

- **工具** `qcc-history` / `get_historical_dishonest` · [查看企查查说明](https://agent.qcc.com/data/qcc-history/get_historical_dishonest?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P21)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。历史存档需企业认证并核对权限。
- **核验** 历史案件与发布日期逐条对应。移出状态和当前状态没有明确依据时保留为未知。

<a id="p22"></a>
### P22 · 历史行政处罚

这家公司曾收到哪些行政处罚决定？处罚结果与金额分别是什么？

> 请使用企查查历史信息（先核实企业认证权限），核对{{company}}历史行政处罚，列决定文书号、处罚单位、日期、结果及金额。注明缺项与范围，未披露金额不作零处理，不推断当前效力。

- **工具** `qcc-history` / `get_historical_admin_penalty` · [查看企查查说明](https://agent.qcc.com/data/qcc-history/get_historical_admin_penalty?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P22)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）。历史存档需企业认证并核对权限。
- **核验** 处罚单位、日期、结果能按文书号核对。缺少处罚金额时不计为零。

<a id="p23"></a>
### P23 · 董监高风险因子概览

如何核对这家公司某位高管名下有哪些风险记录？

> 请使用企查查，用{{company}}和董监高姓名{{person}}核对本人，重名未消除则暂停。按风险因子列条数及覆盖范围，标出缺项，不追加明细查询。

- **工具** `qcc-executive` / `get_executive_risk_scan` · [查看企查查说明](https://agent.qcc.com/data/qcc-executive/get_executive_risk_scan?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P23)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）和 personName（董监高姓名）。
- **核验** 人员与任职企业可对应，风险因子与数量可核对。身份有歧义时不归因给具体个人。

<a id="p24"></a>
### P24 · 担任法定代表人

这家公司的一名高管还在哪些企业担任法定代表人？

> 请使用企查查，用{{company}}与董监高姓名{{person}}确认身份，身份存疑则暂停。列其担任法定代表人的企业、企业状态及任职起止时间，注明范围和缺项。

- **工具** `qcc-executive` / `get_executive_legal_rep_roles` · [查看企查查说明](https://agent.qcc.com/data/qcc-executive/get_executive_legal_rep_roles?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P24)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）和 personName（董监高姓名）。可选 cursor（后续页游标）。
- **核验** 目标人员身份明确，企业与法定代表人角色对应，不能仅凭同名或企业状态推断任期。

<a id="p25"></a>
### P25 · 在外任职

这家公司的一名高管还在哪些企业任职，分别是什么职位？

> 请使用企查查，用{{company}}和董监高姓名{{person}}核对身份，歧义未解则暂停。整理其在外任职的企业、职位及起止时间，注明范围和缺项。

- **工具** `qcc-executive` / `get_executive_positions` · [查看企查查说明](https://agent.qcc.com/data/qcc-executive/get_executive_positions?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P25)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）和 personName（董监高姓名）。可选 cursor（后续页游标）。
- **核验** 每家企业的职位和任职时间可核对，任期缺失时不自行判断在任或离任。

<a id="p26"></a>
### P26 · 关联企业与角色

这家公司的一名高管关联了哪些企业？与每家企业是什么关系？

> 请使用企查查，用{{company}}和董监高姓名{{person}}核对身份，身份存疑则暂停。按企业列关联角色、状态及持股比例，注明范围和缺项，勿推定控制关系。

- **工具** `qcc-executive` / `get_executive_related_companies` · [查看企查查说明](https://agent.qcc.com/data/qcc-executive/get_executive_related_companies?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P26)
- **输入** 必填 searchKey（企业全称或统一社会信用代码）和 personName（董监高姓名）。可选 cursor（后续页游标）。
- **核验** 目标人员身份、关联企业和角色有依据。仅返回部分记录时明确标注，关联关系不能直接认定为控制关系。

<a id="x01"></a>
### X01 · 同名与曾用名核验

以前的企业和今天的同名公司，怎样核对是否为同一主体？

> 请使用企查查，核对「{{company}}」的登记全称、统一社会信用代码、成立日期及返回的曾用名。结合原材料日期判断能否对应，名称相同不能证明主体相同。缺少标识或更名依据时请暂停，说明还缺什么。

- **工具** `qcc-company` / `get_company_registration_info` · [查看企查查说明](https://agent.qcc.com/data/qcc-company/get_company_registration_info?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=X01)
- **输入** searchKey 填企业全称或统一社会信用代码。一次只核一个确定主体，优先使用原材料中的代码。
- **核验** 用双方可核的主体代码、登记时间和名称沿革比对。只出现一个曾用名时不能推断完整历史。


<a id="qcc-legal"></a>
## 企查查·法律数据

<a id="p27"></a>
### P27 · 法规检索

和这个主题有关的法规有哪些，哪些还有效？

> 用企查查检索与「{{topic}}」相关的法规，列出名称、发文机关、发布日期、施行日期和效力状态，附可核对的出处。未返回的字段请标明，不能据发布日期推断效力。

- **工具** `qcc-regulation` / `get_legal_regulation_search` · [查看企查查说明](https://agent.qcc.com/legal/qcc-legal-regulation/get_legal_regulation_search?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P27)
- **输入** keyword 填法律主题或法规名。若要限定时点，分别指定发布日期或施行日期范围。
- **核验** 能逐项核对法规名称、时间及效力出处。缺少效力依据的法规保留待核。

<a id="p28"></a>
### P28 · 法条检索

这个规定出自哪部法律的哪一条，能查到条文原文吗？

> 用企查查检索「{{topic}}」对应的法条，列明法规名、条号、版本和出处，将原文与解释分开。若只取得摘要，标明原文待核，不补写原文。

- **工具** `qcc-regulation` / `get_legal_article_search` · [查看企查查说明](https://agent.qcc.com/legal/qcc-legal-regulation/get_legal_article_search?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P28)
- **输入** keyword 填条文关键词，可用 regulationName 指定法规名。需要核对特定版本时另查详情。
- **核验** 条文原文可对应至法规及条号，并注明版本依据。仅有摘要或条号时未完成原文核对。

<a id="p29"></a>
### P29 · 司法案例检索

类似纠纷有哪些公开裁判案例，案号和裁判法院是什么？

> 用企查查按「{{topic}}」检索普通司法案例，列出案号、法院、裁判日期、案由及出处，说明检索范围。未返回的字段逐项注明，不将检索未命中写成没有相关案件。

- **工具** `qcc-case` / `get_judicial_case_search` · [查看企查查说明](https://agent.qcc.com/legal/qcc-legal-case/get_judicial_case_search?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P29)
- **输入** keyword 填争议主题。精确定位可用 caseNo 指定案号，party 指定当事人。
- **核验** 能按案号和法院核对案例与主题的关联。缺少出处、主体不明或无匹配时说明限制。

<a id="p30"></a>
### P30 · 权威案例检索

这个争议有没有指导性案例、公报案例或典型案例可供参考？

> 用企查查检索「{{topic}}」的权威司法案例，按返回的案例类型列出案号、发布来源及裁判要旨。缺少分类依据时不自行评定权威等级，不用普通案例替代。

- **工具** `qcc-case` / `get_judicial_authoritative_case_search` · [查看企查查说明](https://agent.qcc.com/legal/qcc-legal-case/get_judicial_authoritative_case_search?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P30)
- **输入** keyword 填争议主题。需限定案例类型时用 referenceLevel 数组，按返回分类核对。
- **核验** 每条案例的分类、出处与裁判要旨有依据。检索无结果或权威类型无法确认时单列。


<a id="qcc-tender"></a>
## 企查查·招投标

<a id="p31"></a>
### P31 · 招投标检索

有哪些相关采购、招标和中标公告，分别是什么时候发布的？

> 用企查查检索「{{keyword}}」相关标讯，区分采购、招标、候选公示和中标结果，列出项目、公告日期、金额口径及来源。注明返回范围，不能将预算当作中标额。

- **工具** `qcc-tender` / `search_tenders` · [查看企查查说明](https://agent.qcc.com/tender/qcc-tender/search_tenders?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P31)
- **输入** keywords 填项目关键词数组，多个词按或匹配。beginDate 和 endDate 限定公告发布时间。
- **核验** 项目、公告类型和发布日期可追溯，预算与中标金额分列。只有候选公示时中标结果待核。

<a id="p32"></a>
### P32 · 拟建项目检索

哪些拟建项目和这个方向有关，审批到了哪一步？

> 用企查查检索「{{keyword}}」相关拟建项目，列出项目名称、地区、建设单位、阶段、审批进度及来源日期。缺失项标明未取得，不从立项推断已招标或已开工。

- **工具** `qcc-tender` / `search_proposed_projects` · [查看企查查说明](https://agent.qcc.com/tender/qcc-tender/search_proposed_projects?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P32)
- **输入** keywords 填拟建项目关键词数组。需要时限定地区或信息发布时间范围。
- **核验** 能依据来源和日期核对项目阶段，未披露的进度保持未知。仅有招标公告不算完成拟建项目核验。

<a id="p33"></a>
### P33 · 企业招投标检索

这家公司参与过哪些招投标项目，哪些项目实际中标了？

> 用企查查定位「{{company}}」的标讯企业，重名先确认。用返回的企业ID查相关公告，分列招采、投标、候选和中标，附公告日期、金额及出处。仅有投标记录不能认定中标。

- **工具** `qcc-tender` / `search_companies` → `search_company_tenders` · [查看企查查说明](https://agent.qcc.com/tender/qcc-tender/search_company_tenders?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P33)
- **输入** 先用 keywords 数组查企业全称，核准唯一主体。再将标讯返回的企业 ID 填入 id，不直接传名称或信用代码。
- **核验** 主体、项目和企业角色一致，实际中标有结果公告支持。主体歧义或只有候选信息时保留待核。


<a id="qcc-document"></a>
## 企查查·智能文档解析

<a id="p34"></a>
### P34 · 解析在线文档

如何从一个公开的 PDF 或图片链接提取正文、表格和关键字段？

> 确认解析权限和费用后，用企查查远程文档服务解析公网直链「{{url}}」。处理中按原任务编号查结果，勿重复提交。完成后输出 Markdown 及关键字段，标注无法辨认处。

- **工具** `qcc-document` / `parse_document` → `get_parse_result` · [查看企查查说明](https://agent.qcc.com/doc/examples/parse_document?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P34)
- **输入** file_url 填单个可直接读取的公网 HTTP(S) 文档链接。不要提交登录页、内网链接或本机路径。处理中用原 task_id 查询。
- **核验** 解析完成且正文、表格和字段可与原件核对。只返回任务编号或仍在处理中时不算完成。

<a id="p35"></a>
### P35 · 解析上传文件

怎样提取我在会话里上传的 PDF 或图片里的文字和表格？

> 请确认附件「{{file}}」可读取，说明将上传至企查查。获得上传同意并确认权限和费用后，用本地文档服务提交。处理中凭原任务编号查询，完成后提取正文和表格，标明不清晰处。

- **工具** `qcc-document-mcp` / `parse_document` → `get_parse_result` · [查看企查查说明](https://agent.qcc.com/doc?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P35#doc-local)
- **输入** 原会话附件不会随草稿带入。请在目标会话重新附上文件或提供宿主可读的路径。本地 Agent 需 Node.js 20+。file_path 取宿主可读的本机附件路径，无法取得时先停止。异步查询用原 task_id。
- **核验** 确认上传许可及目标附件后，正文和表格可按原件校对。仅收到附件或任务编号时不算解析成功。

<a id="p36"></a>
### P36 · 解析本机文件

我电脑上的 PDF 或扫描图片怎样转成 Markdown 和结构化摘要？

> 核对本机文件「{{path}}」，说明将上传至企查查。获同意并确认权限和费用后，用本地文档服务提交。处理中按原任务编号查询，完成后输出 Markdown 和摘要，标注缺项。

- **工具** `qcc-document-mcp` / `parse_document` → `get_parse_result` · [查看企查查说明](https://agent.qcc.com/doc?utm_source=github&utm_medium=referral&utm_campaign=qcc_scenarios&utm_content=P36#doc-local)
- **输入** 本地 Agent 需 Node.js 20+。file_path 填用户指定且可读取的单个文件路径，不传给远程链接入口。异步查询用原 task_id。
- **核验** 经同意上传的文件与指定路径一致，Markdown 和摘要可回查原件。路径不可用或解析失败时明确说明。

<!-- qcc-cases:end -->
