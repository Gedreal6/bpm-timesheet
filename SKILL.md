---
name: bpm-timesheet-1-4-0
description: BPM 工时自动填报（北汽研究总院·国际产品协同中心口径）。从五个信息源（飞书日历、豆包工作会话、DSH 会话、workbuddy 文件变更、Coremail 邮箱）采集指定填报窗口内的工作素材，按填报规则（整车→技术→业务兜底分类；业务工时/中心运营/品牌及研发协同工作为当前主类）拆解成每天合计 8h、每条 ≤4h 的工时草稿（请假日不填，加班工时 18:00 起算），经「工时填报通知」群 webhook 确认卡推送并 @本人，本人回复「确认」才提交 BPM（回复「修改 ...」按反馈改后重发；未回复保持草稿不提交）。每周五 10:00 本地电脑（豆包工作桌面客户端）定时填报之前所有未提交的工作日（不含触发当天；正常每周一次即上周五至本周四 5 个工作日）。当用户要查工时填报状态、要汇总/填报某段时间的工时、要设置工时自动填报定时任务时使用。前提：本机数据源可达（~/.dsh/sessions、~/.workbuddy）、credentials.json 已配置、通知群 webhook 已配置（见 references/notify-channel.md）。
---

# BPM 工时自动填报

## 核心口径

**全部口径规则（填报窗口、分类判定顺序、挡位与合并颗粒度、不计工时与按意图排除、DSH 工作区映射、极薄日、加班双通道、暂存覆盖、跨天会话、概括层硬规则、流程硬约束）统一见 [references/规则卡.md](references/规则卡.md)，本文不再重复。**

- 该文档是口径唯一权威：改规则只改 规则卡.md，SKILL.md 与之冲突时以它为准。
- 其中与流程强绑定的两条在此重申，防漏读：
  - **硬约束：本人未回复「确认」，绝不调用 submit；只到 saveDraft（暂存）为止。**
  - **任务名称必须匹配 BPM 既有下拉，不新建。**

## 环境探针坑（实测结论，勿绕路重试）

1. **zstd 解压**：DSH 会话是 `.zstd` 多帧串接（magic `28 B5 2F FD`），系统默认 Node 20 没有 zstd API——**必须用 workbuddy 内置 Node 22**：`~/.workbuddy/binaries/node/versions/22.23.4-6/node.exe`（scripts 里 zlib.zstdDecompressSync 逐帧解压已实现）。
2. **workbuddy.db 直接 readOnly 读会报 disk I/O error（WAL 锁）**——先把 `db+wal+shm` 三个文件复制到临时目录再 `new DatabaseSync(copy, {readOnly:true})` 查询。
3. **路径含中文**：`D:/DSH Office Automation/…` 类路径在 path.join 里可能被截断，用手拼 `/` 分隔符路径。
4. **豆包 CLI 输出解析**：如需调豆包 CLI，`--output-format json` 输出里混有 `[cli-chat]` 日志行，按行找 `"type":"result"` 的 JSON 再取 `result.content`。

## 步骤 0：自检

1. 读 [references/notify-channel.md](references/notify-channel.md) 取 chat_id/webhook，判定通道（占位符/报错→会话兜底；实际值→群 webhook 模式）。
2. 检查 references/credentials.json 已填（userid/password 占位「填」字样则报错让用户填，不硬试）。
3. 数据源可达性：`~/.dsh/sessions`、`~/.workbuddy/changes-index`、豆包 `.sessions` 目录存在即可读（豆包 agent 实测可读本机文件；若本机数据源不可达或采集为 0 条，回报用户并停在暂存前，绝不编造素材）。
   **数据源缺失 = 预期自动降级，不是故障**：五源是同一份采集脚本按本机环境自动探测，本机有哪些目录就采哪几路。只有豆包工作+飞书环境（无 ~/.dsh/sessions、无 ~/.workbuddy）时自动降级为两源（豆包会话+飞书日历）照常跑，errors 里的 DSH/workbuddy 失败属预期，**不要人工补救、不要因此停流程**。
4. **校准（1.1.0 新增，规则卡三A节）**：login 后 queryDay 回读最近已提交的 1~2 个工作日，取其任务名称/描述风格作校准锚；窗口内日期回读状态为已提交/审批中的跳过。

## 步骤 1：采集（scripts/bpm-collect.mjs）

```bash
# 用 Node ≥22 跑（zstd 依赖）；优先 workbuddy 内置 Node 22，本机没有该路径就用 node -v 确认 ≥22 的本机 node
"$HOME/.workbuddy/binaries/node/versions/22.23.4-6/node.exe" "<scripts目录>/bpm-collect.mjs" <from> <to> [out.json]
```

- 直接输出 `{materials, errors}` JSON；指定第三个参数则写文件（stderr 打进度）。
五源（feishu 日历 / doubao trajectory+assignment.md / dsh zstd 会话+工作区名 / workbuddy changes-index+db 标题 / mail 邮箱），单源失败不阻断，errors 如实回报。素材行形状 `{date, source, text}`；豆包行带「主题」（首条 user）与「任务:」（assignment.md 首条需求），DSH 行带「工作区:」——这些是判断会话项目归属的关键线索，整个会话归属某工具/自动化项目时其下素材整体按工具调试处理。
- **邮箱源**=本机 Coremail 客户端 SDK（`http://127.0.0.1:11328`，需客户端常驻）；只取发件人/标题/摘要，敏感邮件按敏感词整封跳过；客户端未开时该源降级失败（拼一行 `[采集失败] 邮箱: ...`）不阻断其它源。
注意：bpm-collect.mjs 是纯模块（无 CLI 入口），需经 runner import 调用 `collectAll(from, to)`；1.1.0 升版时收编 CLI 入口。

## 步骤 2：规则拆解（scripts/bpm-rules.mjs）

`loadRules → groupByDate（清洗+聚类）→ detectLeaveDays（识别请假日）→ buildDraft`（每天按「大类+任务类型」分组合并；v4 颗粒度：同大类同任务类型合并后**每条记录标准工时 ≤4h，超出自动拆行**（如 8h → 4h+4h），各行合计仍 8h；**请假日当天直接跳过不生成草稿**）。产出与 `bpm-write.saveDraft` 对接的行结构（`categoryName` 由 `row()` 生成）。

- **请假日（规则卡第八节，v4）**：`detectLeaveDays` 以飞书日历日程为主识别请假日；bpm-summarize 会跳过该日（不暂存、不占位、不套用零素材日补齐），并在确认卡注明「请假跳过」。拿不准是否请假的模糊日程（如只有「调休」）先跟本人确认。
- **会议归类（规则卡第一节第 0 位，v5/v6）**：凡会议内容（飞书日程块、素材含会议/开会/参会/周会/例会/评审会等关键词）一律归会议类、单独成行并排在工作行之后，再分两类：① **项目会议**——内容出现项目代号（B31/R90/BX1/B21 等字母+数字，`extractProjectCode` 自动提取）→ **整车项目 / 项目代号（`projecCode`）/ 任务类型「项目会议管理」/ 任务名称「待定」**（确认卡会提示任务名称待定请本人确认，不擅自新建名称）；② **部门会议**——其余会议 → **业务工时 / 部门运营管理 / 会议管理**。会议工时按日程时长估算（无依据默认 0.5h，整天只有会议按 8h），其余工时归工作行。
- **加班工时（规则卡第四节，v4）**：识别到当天有加班（加班自动补提项目统计的有效加班）→ 行内 `overtimeHour` 用 `calcOvertimeHour(补提分钟数)` 计算：**18:00 起算 = 补提时长 + 30 分钟后按 0.5h 挡位向上取整**（如补提 70 分钟 → 2h）；无加班不填。

## 步骤 3：LLM 概括（agent 自己做，不调外部 CLI）

对每个工作日，把该日素材清单（清洗后）按「工作大类」概括 1~2 条 15~40 字复合描述，写回该日 rows 的 taskDescription。**v4 拆行后每行 ≤4h、各有自己的描述**（bpm-summarize 的 distributeDesc 负责把描述分配到各行；事项少时可各行复用同一复合描述，工时数字仍按行拆）。要点见 scripts/bpm-llm.mjs 的 PROMPT_HINTS。概括失败（素材全为噪音）→ 保留规则式描述并在草稿标注「待人工补充」。请假日不参与概括。

## 步骤 4：草稿确认（scripts/bpm-confirm.mjs requestConfirmation）

1. `login()`（scripts/bpm-login.mjs，RSA 加密登录拿 sid）→ `requestConfirmation({sid, dates: draft, pollIntervalSec:30, timeoutMin:60})`。
2. 该函数依次：逐日 saveDraft 暂存（幂等）→ webhook 推确认卡并 @本人 → 取阈值 → 轮询本人回复。**「确认」→ 返回 confirmed:true；「修改 ...」→ feedback；超时 → 保持草稿绝不提交，并推超时告知。**
3. 会话兜底模式（webhook 不可用）时：把草稿摘要直接发在当前会话，本人回「确认」才继续步骤 5。

## 步骤 5：提交（仅确认通过后）

```bash
node "<scripts目录>/bpm-write.mjs" submit <date> <rows.json> --confirmed
```
逐日提交后 `queryDay` 回读校验（approvalStatus + workingHours），结果回报当前会话/通知群。报错如实原文，同一错误最多重试 1 次。

## 定时任务（本地电脑 cron，豆包工作桌面客户端）

- title=`工时自动填报`、schedule_type=cron、schedule=`0 10 * * 5`（每周五 10:00）、运行环境=本地电脑（绑定本机豆包工作桌面客户端）、enable=true。
- **必须绑定本机桌面客户端**：创建/修改后回读 `list_cron_jobs`，确认任务带「本地执行设备名称: <本机设备名>」且与本机一致。该字段为空 = 没绑上，调度器可能派给不在线或别的客户端实例（2026-12-11 本机旧任务 18753340914946 四次触发全失败即此因）。字段为空时删除任务、在**当前桌面客户端实例**里重建，不要另建云电脑任务绕过。
- 运行环境选本地电脑，不要选云电脑：云电脑 runtime 读不到本机 `~/.dsh/sessions`、`~/.workbuddy` 等本地数据源（2026-12-15 已删云电脑别名任务 18896333255682）。
- **建后实弹验证**：用一次性 rrule（`DTSTART:... RRULE:FREQ=DAILY;COUNT=1`）或临时表达式测试一次，看到「最近运行状态: 执行成功」且有新执行会话/收到确认卡，再把 schedule 改回 `0 10 * * 5`。调度有排队延迟（10:00 高峰曾延迟约 11 分钟），状态接口也滞后，多等几分钟再查。
- **窗口不含触发当天**：只报触发日之前未提交的工作日（正常上周五~本周四）；触发当天无论 BPM 是否未提交，一律不纳入本次窗口。
- query 模板（固化进 cron，不随技能升级自动生效）：按本 SKILL.md 步骤 0→5 原文内联（口径部分以 规则卡.md 为准一并内联），窗口=上周五~本周四（不含触发当天），通道判定、硬约束、探针坑全部保留。升版或改口径后必须 update_cron_job 覆盖 query。

## 初始化（每人首次安装后必做一次）

本技能账号体系是每人一套的：BPM 账号、通知群、定时任务均不共用。**首次安装只需用户做两件事：① 把 zip 发给自己的豆包工作并说「安装」；② 在会话里回复一次 BPM 工号+密码。其余（解压、放目录、凭据写入与登录验证、定时任务创建）全部由 agent 自动完成，不要让用户手动改文件或手动建任务。**

1. **填 BPM 账号**（必做）：由 agent 主动向用户索取一次「BPM 工号 + 密码」（一条消息即可），拿到后直接写入 `references/credentials.json`（只写文件，不在回复里回显密码），立即 `node scripts/bpm-login.mjs` 验证登录成功；验证失败才回报「工号或密码不对，请再发一次」。值为占位「填」时步骤 0 自检会报错拦截，不会误提交。
2. **通知群**（可选，默认不建）：不建则运行时自动走会话兜底模式（草稿确认、超时告知、结果回报都在当前豆包会话内完成，**不会报错**），不影响功能。用户主动想用群推送时，再按 references/notify-channel.md 自建「工时填报通知」群 + 自定义机器人并填 webhook/chat_id。
3. **定时任务**（agent 自动做）：按「定时任务」章节创建周五 10:00 本地电脑 cron（title=工时自动填报；绑定本机桌面客户端，回读确认「本地执行设备名称」为本机；不要建云电脑任务）；用户只需在创建完成后听到一句结果，不做任何手动操作。人工只参与草稿确认环节，不做手动触发；本机数据源不可达或素材为 0 时停在暂存前并如实回报，绝不编造。

## 版本记录

- 1.0.0（2026-12-10）：初版。四源采集+规则拆解+LLM 概括+确认卡+提交全链路；DSH 本机 Node 版验证通过（12-07~09 dry 与 --push 各一轮，用户反馈合并颗粒度后 v2 规则已并入 buildDraft）；豆包迁移探针通过（Node22 zstd、workbuddy.db 复制读、lark-cli whoami ready）。
- 1.0.0 文档重构（2026-12-10）：「核心口径」整体迁至 references/规则卡.md（其 v3.1），本文只留指针与两条流程强绑定重申；待自动化试跑通过后升 1.1.0。
- 1.1.0（2026-12-10）：①全流程验收通过（12-02/03/04 三天真实提交+回读审批中，确认卡群 webhook 链路完整）；②bpm-rules.mjs excludedPatterns 补个人生活类；③bpm-collect.mjs 新增 CLI 入口（修文档与实现不一致）；④步骤 0 新增 queryDay 回读校准（规则卡三A落地）；含规则卡 v3.2（历史对齐学习五条）+ v3.3（humanizer-zh 润色）+ v3.4（描述排序：干活在前、会议培训在后）。**升版必做：按本文步骤 0→5 重新生成 cron query 并覆盖定时任务，否则任务仍跑旧协议。**
- 1.1.1（2026-12-16）：定时任务通道文档纠偏——从「云端 cron」改为「本地电脑 cron + 绑定本机桌面客户端」（周五 10:00 不变；本机任务 18986061040386，12-15 17:03、12-16 09:25 两次实弹触发成功）；明确填报窗口不含触发当天、当天未提交也不纳入；query 同步移除「当天也纳入窗口」条款。脚本与填报口径无实质变更，其余使用者现有任务无需改动。
- 1.2.0（2026-12-16）：规则卡升 v4，落地用户补充的三条规则——①加班工时从 18:00 起算（比自动补提加班项目早 30 分钟）：识别到加班则加班时长 = 补提统计时长 + 0.5h，再按 0.5h 挡位向上取整（bpm-rules.calcOvertimeHour），无加班不填；②每日每条记录标准工时 ≤4h，buildDraft 自动拆行（8h → 4h+4h），LLM 描述按行分配（bpm-summarize.distributeDesc），确认卡逐行展示；③请假日不填工时：detectLeaveDays 识别日历/素材中的请假日，bpm-summarize 跳过该日（不暂存、不占位、不套用零素材日），确认卡注明「请假跳过」，留待工时系统自动处理。顺带修复 loadRules 误命中「流程制度管理」导致 taskType/taskName 取错的 bug。**升版已同步覆盖 cron 18986061040386 的 query。**
- 1.3.0（2026-12-16）：规则卡升 v5——会议内容统一归类到 **业务工时 / 部门运营管理 / 会议管理**（分类判定顺序第 0 位最高优先）：飞书日程块与素材中的会议关键词均识别为会议（bpm-rules.isMeetingBlock），buildDraft 会议单独分组、单独成行排在工作行之后，会议工时按日程时长估算（无依据默认 0.5h，整天只有会议按 8h），任务名称「会议管理」；bpm-llm 提示词同步。**升版已同步覆盖 cron 18986061040386 的 query。**
- 1.4.0（2026-12-16）：规则卡升 v6——会议再分两类：①明显项目相关的会议（内容含项目代号如 B31/R90/BX1，bpm-rules.extractProjectCode）→ **整车项目（zcxm）/ 项目代号（projecCode）/ 任务类型「项目会议管理」/ 任务名称「待定」**，确认卡加「任务名称待定」提示（bpm-confirm）；②其余部门会议仍按 业务工时/部门运营管理/会议管理。buildDraft 支持多个会议组分别成行与工时分摊；bpm-llm/SKILL/README 同步。**升版已同步覆盖 cron 18986061040386 的 query。**
- 1.4.0 版本号对齐（2026-12-16）：目录名与 frontmatter `name` 由历史沿用的 `bpm-timesheet-1-1-0` 改为 `bpm-timesheet-1-4-0`，与文档版本号 1.4.0 一致；旧目录 `bpm-timesheet-1-1-0` 原地改为弃用占位。脚本、规则卡内容无改动。
- 1.4.0 安装体验修正（2026-12-16，同版并入，不升版号）：①未建通知群（默认占位）时 bpm-confirm 不再抛 `chat_id 缺失或格式不对`，改为暂存后返回 fallback+完整确认文本，bpm-summarize 打印出来供 agent 直接发当前会话，会话兜底模式真正可用；②lark-cli 路径在固定 workbuddy 路径不存在时回退环境变量 `LARK_CLI` / PATH `lark-cli`；③SKILL 初始化改为 agent 主动索取一次 BPM 工号+密码并写入验证，用户不做手动文件编辑；④Node 22 路径缺失时可用本机 node ≥22。
