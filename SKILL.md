---
name: facebook-lead-workflow
description: Facebook 招聘群每日获客工作流。用于执行当前项目 agent 的固定流程：打开已登录 Chrome，扫描配置中的 Facebook 招聘/求职群，识别招聘方或雇主发布的招聘帖，生成或发布引导到 myjob.com 的简短回复，并执行限频、去重和每日报告。
---

# Facebook 招聘群每日获客工作流

## 边界

根目录 `AGENTS.md` 定义 agent 身份和业务目标。本技能只定义每日执行流程：复用专用 Chrome 登录态扫描配置群组，生成候选帖，读取决策文件，按限频发布评论并写日报。不要绕过登录、验证码、Facebook 风控、群组权限或可见性限制；当前账号能正常看到和评论的页面就是访问边界。

## 工作流

本地项目运行：

```bash
npm run login
npm run dry-run
npm run dry-run -- --decisions state/tmp/decisions-YYYY-MM-DD.json
npm run daily -- --decisions state/tmp/decisions-YYYY-MM-DD.json
```

larkbot 云端运行时没有根目录 `package.json`，直接调用 skill 内脚本：

```bash
node .agents/skills/facebook-lead-workflow/scripts/facebook-lead-agent.mjs --dry-run
node .agents/skills/facebook-lead-workflow/scripts/facebook-lead-agent.mjs --dry-run --decisions state/tmp/decisions-YYYY-MM-DD.json
node .agents/skills/facebook-lead-workflow/scripts/facebook-lead-agent.mjs --post --decisions state/tmp/decisions-YYYY-MM-DD.json
```

先确认 skill 内的 `references/agent.config.json` 已存在并填入真实群组。未登录时运行 `login`。每日先跑 `dry-run` 采集候选帖并生成 `reports/YYYY-MM-DD.md` 和 `state/tmp/decision-request-*.json`；按请求里的 `schema` 生成 `state/tmp/decisions-YYYY-MM-DD.json`；再带决策文件复跑预览。只有用户明确要真实评论时，才运行真实发布命令。不带 `--decisions` 只会生成新的决策请求，不会发布评论。

配置中的 `posting.targetCommentsPerDay` 是每日尽量达成的评论目标；`posting.maxCommentsPerDay` 仍是不能突破的硬安全上限，目标必须小于等于上限。目标驱动只会加深候选采集和决策覆盖，不会降低 `minConfidence`、接受中高风险或评论不支持的页面类型。

## 规则

- 以 skill 内的 `references/agent.config.json` 作为群组链接、目标链接、语言行为和限频的唯一配置来源。
- 保持 `state/` 私密；里面包含浏览器 profile、已见帖子状态、评论历史和运行日志。
- larkbot 只上传 `AGENTS.md` 和 skill；不要依赖根目录 `package.json`、`config/` 或本地 `node_modules`。
- 默认只回复招聘方/雇主发的招聘帖，不回复求职者找工作帖，除非配置和需求明确调整。
- 真实评论前必须先执行每日目标、全局硬上限和单群每日限频。
- `scan.candidatesPerTargetComment` 控制目标模式下的候选倍率；扫描仍受 `scan.maxPostsPerGroup`、`scan.scrollPasses`、账号权限和页面可见性限制。
- 每条候选帖会标记 `postType`；默认只评论 `group_post`、`photo`、`permalink`、`inline_post`，跳过 `story`、`comment_thread`、`unknown`。
- 跳过已经评论过、低置信度、疑似诈骗、不支持页面类型、找不到评论框或决策输出异常的帖子。
- 在 `reports/` 和 `state/runs/` 保留完整审计记录。

## 决策契约

`decision-request` 包含 `posts`、`instructions`、`schema`；进入请求的 `posts` 会包含 `postType`。生成的决策文件必须是：

```json
{
  "decisions": [
    {
      "postKey": "string",
      "isRecruiterPost": true,
      "shouldReply": true,
      "confidence": 0.86,
      "reason": "Employer is advertising open roles.",
      "risk": "low",
      "language": "en",
      "reply": "You may get more candidates by posting it on https://myjob.com/ too."
    }
  ]
}
```

脚本会拒绝缺字段、格式错误、低置信度、非 `low` 风险、缺目标链接、回复过长或不支持页面类型的项。

## 调试

本地优先使用 npm scripts；larkbot 云端使用 skill 内脚本。需要复测时追加 `--date YYYY-MM-DD` 固定日期，`--max-posts N` 临时降低全局评论上限，或 `--skip-lark-upload` 跳过飞书上传。

## 维护

- Facebook 页面结构变化时，优先修改 `scripts/facebook-lead-agent.mjs` 里的 `collectPostsFromPage()` 和 `postComment()`。
- 决策质量下降时，收紧 `buildDecisionPrompt()`，或调整 `decisionSchema()` / `writeDecisionSchema()`。
- 修改技能说明后运行：

```bash
python3 /Users/luzhen/.codex/skills/.system/skill-creator/scripts/quick_validate.py /Users/luzhen/facebookagent/skills/facebook-lead-workflow
```

- 保持技能说明聚焦工作流；agent 定义放在根目录 `AGENTS.md`，确定性流程放进脚本。
