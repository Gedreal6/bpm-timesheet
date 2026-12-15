---
name: bpm-timesheet-1-1-0
description: BPM 工时自动填报（北汽研究总院·国际产品协同中心口径）。从五个信息源（飞书日历、豆包工作会话、DSH 会话、workbuddy 文件变更、Coremail 邮箱）采集指定填报窗口内的工作素材，按填报规则（整车→技术→业务兜底分类；业务工时/中心运营/品牌及研发协同工作为当前主类）拆解成每天 8h 的工时草稿，经「工时填报通知」群 webhook 确认卡推送并 @本人，本人回复「确认」才提交 BPM（回复「修改 ...」按反馈改后重发；未回复保持草稿不提交）。每周五 10:00 云端定时填报之前所有未提交的工作日（正常每周一次即上周五至本周四 5 个工作日）。当用户要查工时填报状态、要汇总/填报某段时间的工时、要设置工时自动填报定时任务时使用。前提：本机数据源可达（~/.dsh/sessions、~/.workbuddy）、credentials.json 已配置、通知群 webhook 已配置（见 references/notify-channel.md）。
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
3. 数据源可达性：`~/.dsh/sessions`、`~/.workbuddy/changes-index`、豆包 `.sessions` 目录存在即可读（豆包 agent 实测可读本机文件；云端 cron 环境首跑时若采集为 0 条，回报用户并停在暂存前，绝不编造素材）。
   **数据源缺失 = 预期自动降级，不是故障**：五源是同一份采集脚本按本机环境自动探测，本机有哪些目录就采哪几路。只有豆包工作+飞书环境（无 ~/.dsh/sessions、无 ~/.workbuddy）时自动降级为两源（豆包会话+飞书日历）照常跑，errors 里的 DSH/workbuddy 失败属预期，**不要人工补救、不要因此停流程**。
4. **校准（1.1.0 新增，规则卡三A节）**：login 后 queryDay 回读最近已提交的 1~2 个工作日，取其任务名称/描述风格作校准锚；窗口内日期回读状态为已提交/审批中的跳过。

## 步骤 1：采集（scripts/bpm-collect.mjs）

```bash
# 用 workbuddy Node 22 跑（zstd 依赖）；1.1.0 起自带 CLI 入口
"$HOME/.workbuddy/binaries/node/versions/22.23.4-6/node.exe" "<scripts目录>/bpm-collect.mjs" <from> <to> [out.json]
```

- 直接输出 `{materials, errors}` JSON；指定第三个参数则写文件（stderr 打进度）。
五源（feishu 日历 / doubao trajectory+assignment.md / dsh zstd 会话+工作区名 / workbuddy changes-index+db 标题 / mail 邮箱），单源失败不阻断，errors 如实回报。素材行形状 `{date, source, text}`；豆包行带「主题」（首条 user）与「任务:」（assignment.md 首条需求），DSH 行带「工作区:」——这些是判断会话项目归属的关键线索，整个会话归属某工具/自动化项目时其下素材整体按工具调试处理。
- **邮箱源**=本机 Coremail 客户端 SDK（`http://127.0.0.1:11328`，需客户端常驻）；只取发件人/标题/摘要，敏感邮件按敏感词整封跳过；客户端未开时该源降级失败（拼一行 `[采集失败] 邮箱: ...`）不阻断其它源。
注意：bpm-collect.mjs 是纯模块（无 CLI 入口），需经 runner import 调用 `collectAll(from, to)`；1.1.0 升版时收编 CLI 入口。

## 步骤 2：规则拆解（scripts/bpm-rules.mjs）

`loadRules → groupByDate（清洗+聚类）→ buildDraft`（每天按「大类+任务类型」分组，同组合并；v2 颗粒度：同大类合并成一条 8h，多组才拆）。产出与 `bpm-write.saveDraft` 对接的行结构（`categoryName` 由 `row()` 生成）。

## 步骤 3：LLM 概括（agent 自己做，不调外部 CLI）

对每个工作日，把该日素材清单（清洗后）按「工作大类」合并成 1~2 条 15~40 字复合描述，写回该日 rows 的 taskDescription（每天一条 8h 时只有 rows[0]）。要点见 scripts/bpm-llm.mjs 的 PROMPT_HINTS。概括失败（素材全为噪音）→ 保留规则式描述并在草稿标注「待人工补充」。

## 步骤 4：草稿确认（scripts/bpm-confirm.mjs requestConfirmation）

1. `login()`（scripts/bpm-login.mjs，RSA 加密登录拿 sid）→ `requestConfirmation({sid, dates: draft, pollIntervalSec:30, timeoutMin:60})`。
2. 该函数依次：逐日 saveDraft 暂存（幂等）→ webhook 推确认卡并 @本人 → 取阈值 → 轮询本人回复。**「确认」→ 返回 confirmed:true；「修改 ...」→ feedback；超时 → 保持草稿绝不提交，并推超时告知。**
3. 会话兜底模式（webhook 不可用）时：把草稿摘要直接发在当前会话，本人回「确认」才继续步骤 5。

## 步骤 5：提交（仅确认通过后）

```bash
node "<scripts目录>/bpm-write.mjs" submit <date> <rows.json> --confirmed
```
逐日提交后 `queryDay` 回读校验（approvalStatus + workingHours），结果回报当前会话/通知群。报错如实原文，同一错误最多重试 1 次。

## 定时任务（云端 cron，豆包工作创建）

- title=`工时自动填报`、schedule_type=cron、schedule=`0 10 * * 5`（每周五 10:00）、runtime_type=1（云端）、enable=true。
- **建前实测**：云端环境对 `~/.dsh/sessions`、`~/.workbuddy` 的可达性（探针验证过的是豆包 CLI agent，云端 runtime 未验证）。不可达 → 停建 cron 并回报用户选替代方案。
- query 模板（固化进 cron，不随技能升级自动生效）：按本 SKILL.md 步骤 0→5 原文内联（口径部分以 规则卡.md 为准一并内联），窗口=上周五~本周四，通道判定、硬约束、探针坑全部保留。

## 初始化（每人首次安装后必做一次）

本技能账号体系是每人一套的：BPM 账号、通知群、定时任务均不共用。安装后由 agent 引导用户完成：

1. **填 BPM 账号**（必做）：编辑 `references/credentials.json`，填入本人 BPM 工号/密码。值为占位「填」时步骤 0 自检会报错拦截，不会误提交。
2. **通知群**（可选）：按 references/notify-channel.md 模板自建一个"工时填报通知"群 + 自定义机器人，填入 webhook/chat_id。不建则运行时自动走会话兜底模式（草稿确认、超时告知、结果回报都在当前豆包会话内完成），不影响功能。
3. **定时任务**：统一按「定时任务」章节创建周五 10:00 云端 cron（title=工时自动填报；建前实测云环境对本地目录可达性，不可达则停建回报）。人工只参与草稿确认环节，不做手动触发；云端读不到本地数据源时素材为 0 会停在暂存前并如实回报，绝不编造。

## 版本记录

- 1.0.0（2026-12-10）：初版。四源采集+规则拆解+LLM 概括+确认卡+提交全链路；DSH 本机 Node 版验证通过（12-07~09 dry 与 --push 各一轮，用户反馈合并颗粒度后 v2 规则已并入 buildDraft）；豆包迁移探针通过（Node22 zstd、workbuddy.db 复制读、lark-cli whoami ready）。
- 1.0.0 文档重构（2026-12-10）：「核心口径」整体迁至 references/规则卡.md（其 v3.1），本文只留指针与两条流程强绑定重申；待自动化试跑通过后升 1.1.0。
- 1.1.0（2026-12-10）：①全流程验收通过（12-02/03/04 三天真实提交+回读审批中，确认卡群 webhook 链路完整）；②bpm-rules.mjs excludedPatterns 补个人生活类；③bpm-collect.mjs 新增 CLI 入口（修文档与实现不一致）；④步骤 0 新增 queryDay 回读校准（规则卡三A落地）；含规则卡 v3.2（历史对齐学习五条）+ v3.3（humanizer-zh 润色）+ v3.4（描述排序：干活在前、会议培训在后）。**升版必做：按本文步骤 0→5 重新生成 cron query 并覆盖定时任务，否则云端跑旧协议。**
