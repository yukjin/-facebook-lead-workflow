#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = resolve(SCRIPT_DIR, '..');
const ROOT = findWorkspaceRoot(SCRIPT_DIR);
const DEFAULT_CONFIG = 'references/agent.config.json';
const FALLBACK_CONFIG = 'references/agent.config.example.json';
const POST_TYPES = new Set(['group_post', 'photo', 'permalink', 'inline_post', 'story', 'comment_thread', 'unknown']);
const DEFAULT_ALLOWED_POST_TYPES = ['group_post', 'photo', 'permalink', 'inline_post'];
const DEFAULT_CANDIDATES_PER_TARGET_COMMENT = 6;

function parseArgs(argv) {
  const args = {
    config: DEFAULT_CONFIG,
    login: false,
    dryRun: false,
    post: false,
    date: todayInTimezone('Asia/Shanghai'),
    maxPosts: null,
    decisions: '',
    skipLarkUpload: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--login') args.login = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--post') args.post = true;
    else if (arg === '--config') args.config = argv[++i];
    else if (arg === '--date') args.date = argv[++i];
    else if (arg === '--max-posts') args.maxPosts = Number(argv[++i]);
    else if (arg === '--decisions') args.decisions = argv[++i];
    else if (arg === '--skip-lark-upload') args.skipLarkUpload = true;
    else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!args.login && !args.post) args.dryRun = true;
  return args;
}

function printHelp() {
  console.log(`Facebook 获客 Agent

用法：
  node skills/facebook-lead-workflow/scripts/facebook-lead-agent.mjs --login
  node skills/facebook-lead-workflow/scripts/facebook-lead-agent.mjs --dry-run --config skills/facebook-lead-workflow/references/agent.config.json
  node skills/facebook-lead-workflow/scripts/facebook-lead-agent.mjs --post --config skills/facebook-lead-workflow/references/agent.config.json --decisions state/tmp/decisions.json

云端 larkbot:
  node .agents/skills/facebook-lead-workflow/scripts/facebook-lead-agent.mjs --dry-run
  node .agents/skills/facebook-lead-workflow/scripts/facebook-lead-agent.mjs --post --decisions state/tmp/decisions.json

选项：
  --date YYYY-MM-DD   覆盖本次运行用于报告和状态记录的日期。
  --max-posts N       临时降低本次运行的全局评论上限。
  --decisions PATH    读取决策 JSON；未提供时只生成 decision-request 文件。
  --skip-lark-upload  本次运行不上传飞书表格。
`);
}

function findWorkspaceRoot(startDir) {
  let current = startDir;
  while (true) {
    if (existsSync(resolve(current, 'AGENTS.md'))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (existsSync(resolve(process.cwd(), 'AGENTS.md'))) return process.cwd();
  return resolve(SKILL_DIR, '../..');
}

function resolveWorkspacePath(path) {
  return isAbsolute(path) ? path : resolve(ROOT, path);
}

function resolveSkillPath(path) {
  return isAbsolute(path) ? path : resolve(SKILL_DIR, path);
}

function resolveConfigPath(path) {
  if (isAbsolute(path)) return path;
  const workspacePath = resolveWorkspacePath(path);
  if (existsSync(workspacePath)) return workspacePath;
  return resolveSkillPath(path);
}

function readJsonFile(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function loadConfig(configPath) {
  const absolute = resolveConfigPath(configPath);
  if (!existsSync(absolute)) {
    const fallback = resolveConfigPath(FALLBACK_CONFIG);
    if (!existsSync(fallback)) {
      throw new Error(`Missing config: ${configPath}`);
    }
    console.warn(`Config ${configPath} not found; using ${FALLBACK_CONFIG}. Copy it before a live run.`);
    return readJsonFile(fallback);
  }
  return readJsonFile(absolute);
}

function ensureDir(path) {
  mkdirSync(resolveWorkspacePath(path), { recursive: true });
}

function writeJson(path, data) {
  const absolute = resolveWorkspacePath(path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, `${JSON.stringify(data, null, 2)}\n`);
}

function readState(path, fallback) {
  const absolute = resolveWorkspacePath(path);
  if (!existsSync(absolute)) return fallback;
  return JSON.parse(readFileSync(absolute, 'utf8'));
}

function todayInTimezone(timezone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  return formatter.format(new Date());
}

function validateConfig(config) {
  const errors = [];
  if (!config.targetUrl?.startsWith('https://')) errors.push('targetUrl must be an https URL');
  if (!config.chrome?.executablePath) errors.push('chrome.executablePath is required');
  if (!config.chrome?.profileDir) errors.push('chrome.profileDir is required');
  if (!Array.isArray(config.groups)) errors.push('groups must be an array');
  for (const [index, group] of (config.groups ?? []).entries()) {
    if (!group.name) errors.push(`groups[${index}].name is required`);
    if (!group.url?.startsWith('https://www.facebook.com/')) {
      errors.push(`groups[${index}].url must be a facebook group URL`);
    }
  }
  if (config.lark?.enabled) {
    if (!config.lark.spreadsheetUrl && !config.lark.spreadsheetToken) {
      errors.push('lark.spreadsheetUrl or lark.spreadsheetToken is required when lark.enabled is true');
    }
    if (config.lark.spreadsheetUrl && config.lark.spreadsheetToken) {
      errors.push('Only one of lark.spreadsheetUrl or lark.spreadsheetToken can be set');
    }
    if (config.lark.as && !['user', 'bot'].includes(config.lark.as)) {
      errors.push('lark.as must be "user" or "bot"');
    }
  }
  if (config.posting?.allowedPostTypes !== undefined) {
    if (!Array.isArray(config.posting.allowedPostTypes)) {
      errors.push('posting.allowedPostTypes must be an array when provided');
    } else {
      for (const postType of config.posting.allowedPostTypes) {
        if (!POST_TYPES.has(postType)) {
          errors.push(`posting.allowedPostTypes contains unsupported post type: ${postType}`);
        }
      }
    }
  }
  validateOptionalNonNegativeInteger(errors, 'posting.maxCommentsPerDay', config.posting?.maxCommentsPerDay);
  validateOptionalNonNegativeInteger(errors, 'posting.maxCommentsPerGroupPerDay', config.posting?.maxCommentsPerGroupPerDay);
  validateOptionalNonNegativeInteger(errors, 'posting.targetCommentsPerDay', config.posting?.targetCommentsPerDay);
  validateOptionalNonNegativeInteger(errors, 'scan.maxPostsPerGroup', config.scan?.maxPostsPerGroup);
  validateOptionalNonNegativeInteger(errors, 'scan.scrollPasses', config.scan?.scrollPasses);
  validateOptionalPositiveInteger(errors, 'scan.candidatesPerTargetComment', config.scan?.candidatesPerTargetComment);

  const target = targetCommentsPerDay(config);
  const maxGlobal = globalMaxCommentsPerDay(config);
  if (target !== null && Number.isFinite(maxGlobal) && target > maxGlobal) {
    errors.push('posting.targetCommentsPerDay must be less than or equal to posting.maxCommentsPerDay');
  }
  if (errors.length) throw new Error(`Invalid config:\n- ${errors.join('\n- ')}`);
}

function hasConfigValue(value) {
  return value !== undefined && value !== null;
}

function validateOptionalNonNegativeInteger(errors, path, value) {
  if (!hasConfigValue(value)) return;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) {
    errors.push(`${path} must be a non-negative integer`);
  }
}

function validateOptionalPositiveInteger(errors, path, value) {
  if (!hasConfigValue(value)) return;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    errors.push(`${path} must be a positive integer`);
  }
}

function globalMaxCommentsPerDay(config) {
  return Number(config.posting?.maxCommentsPerDay ?? 5);
}

function targetCommentsPerDay(config) {
  if (!hasConfigValue(config.posting?.targetCommentsPerDay)) return null;
  return Number(config.posting.targetCommentsPerDay);
}

function candidatesPerTargetComment(config) {
  return Number(config.scan?.candidatesPerTargetComment ?? DEFAULT_CANDIDATES_PER_TARGET_COMMENT);
}

function commentsCompletedToday(dailyState) {
  const keys = Array.isArray(dailyState?.commentedPostKeys) ? dailyState.commentedPostKeys : [];
  return new Set(keys).size;
}

function remainingTargetComments(config, dailyState) {
  const target = targetCommentsPerDay(config);
  if (target === null) return null;
  return Math.max(0, target - commentsCompletedToday(dailyState));
}

function targetContext(config, dailyState) {
  const target = targetCommentsPerDay(config);
  if (target === null) {
    return {
      targetCommentsPerDay: null,
      commentsCompletedToday: commentsCompletedToday(dailyState),
      remainingTarget: null,
      candidatesPerTargetComment: null,
      targetMode: 'not_configured'
    };
  }
  const completedToday = commentsCompletedToday(dailyState);
  const remainingTarget = Math.max(0, target - completedToday);
  return {
    targetCommentsPerDay: target,
    commentsCompletedToday: completedToday,
    remainingTarget,
    candidatesPerTargetComment: candidatesPerTargetComment(config),
    targetMode: 'try_to_reach_without_quality_compromise'
  };
}

function scanBudgetForGroup({ config, dailyState }) {
  const hardCap = Number(config.scan?.maxPostsPerGroup ?? 20);
  const target = targetCommentsPerDay(config);
  if (target === null) {
    return {
      targetDriven: false,
      limit: hardCap,
      hardCap,
      remainingTarget: null,
      candidatesPerTargetComment: null,
      desiredCandidates: hardCap
    };
  }

  const remainingTarget = remainingTargetComments(config, dailyState);
  const multiplier = candidatesPerTargetComment(config);
  const desiredCandidates = remainingTarget * multiplier;
  return {
    targetDriven: true,
    limit: Math.min(hardCap, desiredCandidates),
    hardCap,
    remainingTarget,
    candidatesPerTargetComment: multiplier,
    desiredCandidates
  };
}

async function launchContext(config) {
  ensureDir(config.chrome.profileDir);
  const chromium = await loadChromium();
  return chromium.launchPersistentContext(resolveWorkspacePath(config.chrome.profileDir), {
    executablePath: config.chrome.executablePath,
    headless: Boolean(config.chrome.headless),
    slowMo: Number(config.chrome.slowMoMs ?? 0),
    viewport: { width: 1440, height: 1100 },
    args: ['--disable-blink-features=AutomationControlled']
  });
}

async function loadChromium() {
  try {
    return (await import('playwright-core')).chromium;
  } catch (error) {
    const message = String(error?.message ?? error);
    throw new Error(
      [
        'Missing dependency: playwright-core.',
        'Local project: run npm install before using login/dry-run/daily.',
        'larkbot cloud: this agent can only upload AGENTS.md and skill files, so the larkbot runtime image must provide playwright-core and a Chrome/Chromium executable before Facebook browser automation can run.',
        `Original error: ${message}`
      ].join('\n')
    );
  }
}

async function runLogin(config) {
  const context = await launchContext(config);
  const page = await context.newPage();
  await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  console.log('Chrome profile opened. Log in to Facebook, then press Enter here to close.');
  await waitForEnter();
  await context.close();
}

function waitForEnter() {
  return new Promise((resolveWait) => {
    process.stdin.resume();
    process.stdin.once('data', () => resolveWait());
  });
}

async function scanGroup(context, config, group, budget = null) {
  const page = await context.newPage();
  const scanBudget = budget || scanBudgetForGroup({
    config,
    dailyState: { commentedPostKeys: [], groups: {} }
  });
  const result = { group, posts: [], errors: [], scanBudget };
  try {
    const limit = Number(scanBudget.limit);
    if (limit <= 0) return result;

    await page.goto(group.url, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForTimeout(Number(config.scan?.waitAfterNavigationMs ?? 4500));

    const collected = [];
    await expandVisiblePostText(page);
    await collectVisiblePosts(page, group, limit, collected);

    for (let i = 0; i < Number(config.scan?.scrollPasses ?? 3); i += 1) {
      await page.mouse.wheel(0, 1800);
      await page.waitForTimeout(1600);
      await expandVisiblePostText(page);
      await collectVisiblePosts(page, group, limit, collected);
      if (collected.length >= limit) break;
    }

    await page.waitForTimeout(1000);
    await collectVisiblePosts(page, group, limit, collected);
    result.posts = collected.slice(0, limit);
  } catch (error) {
    result.errors.push(String(error?.message ?? error));
  } finally {
    await page.close().catch(() => {});
  }
  return result;
}

async function collectVisiblePosts(page, group, limit, collected) {
  const existing = new Map(collected.map((post, index) => [post.postKey, index]));
  const posts = await collectPostsFromPage(page, group, limit);
  for (const post of posts) {
    if (existing.has(post.postKey)) {
      const index = existing.get(post.postKey);
      if (post.text.length > collected[index].text.length) collected[index] = post;
      continue;
    }
    existing.set(post.postKey, collected.length);
    collected.push(post);
    if (collected.length >= limit) break;
  }
}

async function expandVisiblePostText(page) {
  const moreButtons = page
    .locator('[role="button"]')
    .filter({ hasText: /^(see more|ver más|查看更多|更多)$/i });
  const count = Math.min(await moreButtons.count().catch(() => 0), 12);
  for (let i = 0; i < count; i += 1) {
    await moreButtons.nth(i).click({ timeout: 1500 }).catch(() => {});
    await page.waitForTimeout(250);
  }
}

async function collectPostsFromPage(page, group, limit) {
  const rawPosts = await page.evaluate(() => {
    const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
    const getText = (node) => normalize(node?.innerText || node?.textContent || '');
    const getLinks = (node) => [...(node?.querySelectorAll?.('a[href]') || [])].map((a) => a.href);
    const postUrlPattern = /\/groups\/[^/]+\/posts\/|\/posts\/|permalink|\/photo\/|\/stories\//;

    function bestContainer(node) {
      let current = node;
      let best = node;
      for (let depth = 0; current && depth < 14; depth += 1, current = current.parentElement) {
        const text = getText(current);
        const hasPostControls = current.querySelector?.(
          '[aria-label*="comment" i], [aria-label*="coment" i], [aria-label*="public comment" i]'
        );
        if (text.length > getText(best).length || hasPostControls) best = current;
        if (hasPostControls && text.length > 40) break;
      }
      return best;
    }

    function readPost(root, index, source) {
      const container = source === 'message' ? bestContainer(root) : root;
      const messageText = source === 'message' ? getText(root) : '';
      const text = messageText || getText(container);
      const links = getLinks(container);
      const postUrl = links.find((href) => postUrlPattern.test(href)) || '';
      const timeText = [...(container?.querySelectorAll?.('a, span, abbr') || [])]
        .map((node) => normalize(node.textContent || ''))
        .find((value) => /\b(now|h|hr|hrs|min|m|d|day|days|昨天|小时|分钟)\b/i.test(value)) || '';
      return { index, text, postUrl, timeText, source };
    }

    const nodes = [
      ...[...document.querySelectorAll('[role="article"]')].map((node, index) => ({ node, index, source: 'article' })),
      ...[...document.querySelectorAll('[data-ad-comet-preview="message"], [data-ad-preview="message"]')]
        .map((node, index) => ({ node, index, source: 'message' }))
    ];
    return nodes.map(({ node, index, source }) => readPost(node, index, source));
  });

  const seen = new Set();
  const posts = [];
  for (const raw of rawPosts) {
    const text = normalizeText(raw.text);
    if (text.length < 40) continue;
    const key = makePostKey(group.url, raw.postUrl, text);
    if (seen.has(key)) continue;
    seen.add(key);
    posts.push({
      postKey: key,
      groupName: group.name,
      groupUrl: group.url,
      postUrl: raw.postUrl,
      postType: classifyPostType(raw.postUrl),
      timeText: raw.timeText,
      text: text.slice(0, 4000)
    });
    if (posts.length >= limit) break;
  }
  return posts;
}

function normalizeText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function makePostKey(groupUrl, postUrl, text) {
  const canonicalUrl = canonicalPostUrl(postUrl);
  const source = canonicalUrl
    ? `${groupUrl}\n${canonicalUrl}`
    : `${groupUrl}\n${text.slice(0, 700)}`;
  return createHash('sha256').update(source).digest('hex').slice(0, 24);
}

function canonicalPostUrl(postUrl) {
  if (!postUrl) return '';
  try {
    const url = new URL(postUrl);
    const keep = new URL(`${url.origin}${url.pathname}`);
    for (const key of ['fbid', 'story_fbid', 'id', 'set']) {
      const value = url.searchParams.get(key);
      if (value) keep.searchParams.set(key, value);
    }
    return keep.toString();
  } catch {
    return String(postUrl).split('#')[0].split('&__')[0];
  }
}

function classifyPostType(postUrl) {
  if (!postUrl) return 'inline_post';
  try {
    const url = new URL(postUrl);
    const path = url.pathname;
    if (/\/stories\//i.test(path)) return 'story';
    if (url.searchParams.has('comment_id')) return 'comment_thread';
    if (/\/photo\//i.test(path) || url.searchParams.has('fbid')) return 'photo';
    if (/\/groups\/[^/]+\/posts\//i.test(path) || /\/posts\//i.test(path)) return 'group_post';
    if (/permalink/i.test(path)) return 'permalink';
    return 'unknown';
  } catch {
    const value = String(postUrl);
    if (/\/stories\//i.test(value)) return 'story';
    if (/[?&]comment_id=/i.test(value)) return 'comment_thread';
    if (/\/photo\//i.test(value) || /[?&]fbid=/i.test(value)) return 'photo';
    if (/\/groups\/[^/]+\/posts\//i.test(value) || /\/posts\//i.test(value)) return 'group_post';
    if (/permalink/i.test(value)) return 'permalink';
    return 'unknown';
  }
}

function allowedPostTypes(config) {
  const configured = config.posting?.allowedPostTypes;
  if (Array.isArray(configured) && configured.length) return new Set(configured);
  return new Set(DEFAULT_ALLOWED_POST_TYPES);
}

function postTypeSkipReason(config, post) {
  const postType = post.postType || classifyPostType(post.postUrl);
  if (allowedPostTypes(config).has(postType)) return '';
  if (postType === 'story') return 'unsupported_story_post';
  if (postType === 'comment_thread') return 'unsupported_comment_thread';
  return 'unsupported_post_type';
}

function compactPostsForDecision(posts) {
  return posts.map((post) => ({
    postKey: post.postKey,
    groupName: post.groupName,
    postUrl: post.postUrl,
    postType: post.postType || classifyPostType(post.postUrl),
    timeText: post.timeText,
    text: post.text.slice(0, 2400)
  }));
}

function buildDecisionPrompt({ config, posts, target = targetContext(config, {}) }) {
  const compactPosts = compactPostsForDecision(posts);
  const targetLines = target.targetCommentsPerDay === null
    ? 'Daily target: not configured; use the existing max-comment safety limits.'
    : `Daily target: try to reach ${target.targetCommentsPerDay} safe comments today.
- Comments already completed today: ${target.commentsCompletedToday}.
- Remaining target before this decision batch: ${target.remainingTarget}.
- Candidate multiplier: ${target.candidatesPerTargetComment} candidates per remaining target comment.
- Do not lower quality to hit the target: keep the same recruiter-only, low-risk, high-confidence rules.`;

  return `You are the decision brain for a Facebook recruiting-group lead agent.

Goal: identify posts from employers/recruiters who are hiring, then write a short natural comment that suggests posting the role on ${config.targetUrl}.

${targetLines}

Rules:
- Reply only to recruiter/employer/hiring posts. Do not reply to job seekers asking for work.
- Skip scams, suspicious crypto/MLM/cash-app work, adult content, illegal jobs, vague spam, duplicate-looking posts, or posts where a platform comment would be intrusive.
- Reply only to the supported postType values included in this request. Disallowed page types are filtered before decision.
- Keep replies natural, human, and short. Do not pretend to be a group admin or Facebook employee.
- Include ${config.targetUrl} exactly once in the reply when shouldReply is true.
- Match the post language when possible.
- Write the reason field in Simplified Chinese.
- Maximum reply length: ${config.posting?.maxReplyChars ?? 260} characters.
- Return JSON only. No markdown.

Posts:
${JSON.stringify(compactPosts, null, 2)}
`;
}

function decisionSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['decisions'],
    properties: {
      decisions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['postKey', 'isRecruiterPost', 'shouldReply', 'confidence', 'reason', 'risk', 'language', 'reply'],
          properties: {
            postKey: { type: 'string' },
            isRecruiterPost: { type: 'boolean' },
            shouldReply: { type: 'boolean' },
            confidence: { type: 'number', minimum: 0, maximum: 1 },
            reason: { type: 'string' },
            risk: { type: 'string', enum: ['low', 'medium', 'high'] },
            language: { type: 'string' },
            reply: { type: 'string' }
          }
        }
      }
    }
  };
}

function writeDecisionSchema() {
  const schemaPath = `state/tmp/decision.schema.json`;
  writeJson(schemaPath, decisionSchema());
  return schemaPath;
}

function writeDecisionRequest({ config, posts, runId, groupName, target }) {
  if (!posts.length) return '';
  const schemaPath = writeDecisionSchema();
  const safeGroupName = groupName.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-|-$/g, '') || 'group';
  const groupHash = createHash('sha256').update(groupName).digest('hex').slice(0, 8);
  const requestPath = `state/tmp/decision-request-${runId}-${safeGroupName}-${groupHash}.json`;
  writeJson(requestPath, {
    generatedAt: new Date().toISOString(),
    runId,
    groupName,
    targetUrl: config.targetUrl,
    targetCommentsPerDay: target?.targetCommentsPerDay ?? null,
    commentsCompletedToday: target?.commentsCompletedToday ?? 0,
    remainingTarget: target?.remainingTarget ?? null,
    candidatesPerTargetComment: target?.candidatesPerTargetComment ?? null,
    targetMode: target?.targetMode ?? 'not_configured',
    minConfidence: Number(config.posting?.minConfidence ?? 0.78),
    maxReplyChars: Number(config.posting?.maxReplyChars ?? 260),
    schemaPath,
    schema: decisionSchema(),
    instructions: [
      'Reply only to recruiter, employer, or hiring posts.',
      'Do not reply to job seekers asking for work.',
      'Skip scams, suspicious crypto/MLM/cash-app work, adult content, illegal jobs, vague spam, duplicate-looking posts, or posts where a platform comment would be intrusive.',
      'Reply only to supported postType values included in this request. Disallowed page types are filtered before decision.',
      'If a daily target is present, help reach it only by approving more genuinely safe recruiter posts; do not relax risk or confidence standards.',
      `When shouldReply is true, include ${config.targetUrl} exactly once in the reply.`,
      'Keep replies natural, human, short, and in the post language when possible.',
      'Write the reason field in Simplified Chinese.',
      'Return a JSON object with a decisions array matching the schema.'
    ],
    prompt: buildDecisionPrompt({ config, posts, target }),
    posts: compactPostsForDecision(posts)
  });
  return requestPath;
}

function loadDecisionFile(path) {
  if (!path) return null;
  const absolute = resolveWorkspacePath(path);
  if (!existsSync(absolute)) throw new Error(`Decision file not found: ${path}`);
  const parsed = JSON.parse(readFileSync(absolute, 'utf8'));
  if (!Array.isArray(parsed.decisions)) {
    throw new Error(`Decision file must contain a decisions array: ${path}`);
  }
  return parsed;
}

function sanitizeDecision(config, post, decision) {
  const maxChars = Number(config.posting?.maxReplyChars ?? 260);
  const reply = normalizeText(decision?.reply || '');
  const reasons = [];

  if (!decision) reasons.push('missing_decision');
  if (decision?.postKey !== post.postKey) reasons.push('post_key_mismatch');
  if (!decision?.isRecruiterPost) reasons.push('not_recruiter_post');
  if (!decision?.shouldReply) reasons.push('decision_should_not_reply');
  if ((decision?.confidence ?? 0) < Number(config.posting?.minConfidence ?? 0.78)) reasons.push('low_confidence');
  if (decision?.risk !== 'low') reasons.push(`risk_${decision?.risk ?? 'unknown'}`);
  if (!reply.includes(config.targetUrl)) reasons.push('missing_target_url');
  if (reply.length > maxChars) reasons.push('reply_too_long');
  if (/captcha|验证码|风控|bypass|绕过/i.test(reply)) reasons.push('unsafe_reply_text');
  const unsupportedReason = postTypeSkipReason(config, post);
  if (unsupportedReason) reasons.push(unsupportedReason);

  return {
    ...decision,
    reply,
    postType: post.postType || classifyPostType(post.postUrl),
    eligible: reasons.length === 0,
    skipReasons: reasons
  };
}

function skippedItemForPost(config, post, reason) {
  return {
    postKey: post.postKey,
    postUrl: post.postUrl,
    postType: post.postType || classifyPostType(post.postUrl),
    confidence: null,
    risk: '',
    reason: localizeSkipReason(reason),
    reply: '',
    skipReasons: [reason],
    status: `skipped:${reason}`
  };
}

function groupByPostKey(decisions) {
  return new Map((decisions ?? []).map((decision) => [decision.postKey, decision]));
}

function loadDailyState(date) {
  return readState(`state/daily/${date}.json`, {
    date,
    commentedPostKeys: [],
    seenPostKeys: [],
    groups: {}
  });
}

function saveDailyState(date, state) {
  writeJson(`state/daily/${date}.json`, state);
}

function getGroupState(dailyState, groupName) {
  if (!dailyState.groups[groupName]) {
    dailyState.groups[groupName] = { comments: 0, seen: 0 };
  }
  return dailyState.groups[groupName];
}

function canPost({ args, config, dailyState, group }) {
  if (!args.post || args.dryRun) return { ok: false, reason: 'dry_run' };
  if (!config.posting?.enabled) return { ok: false, reason: 'posting_disabled' };

  const target = targetCommentsPerDay(config);
  if (target !== null && commentsCompletedToday(dailyState) >= target) {
    return { ok: false, reason: 'target_reached' };
  }

  const maxGlobal = args.maxPosts ?? Number(config.posting?.maxCommentsPerDay ?? 5);
  if (commentsCompletedToday(dailyState) >= maxGlobal) return { ok: false, reason: 'global_rate_limit' };

  const groupState = getGroupState(dailyState, group.name);
  const groupMax = Number(group.maxCommentsPerDay ?? config.posting?.maxCommentsPerGroupPerDay ?? 2);
  if (groupState.comments >= groupMax) return { ok: false, reason: 'group_rate_limit' };

  return { ok: true, reason: '' };
}

async function postComment(context, post, reply) {
  const page = await context.newPage();
  try {
    const targetUrl = post.postUrl || post.groupUrl;
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForTimeout(3500);

    let box = null;
    if (!post.postUrl) {
      box = await findCommentBoxForPost(page, post.text);
    }
    if (!box) {
      box = await findVisibleCommentBox(page);
    }
    if (!box) throw new Error('comment box not found');

    await box.click({ timeout: 15000 });
    await page.keyboard.type(reply, { delay: 20 });
    await page.keyboard.press('Enter');
    await page.waitForTimeout(3500);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  } finally {
    await page.close().catch(() => {});
  }
}

async function findVisibleCommentBox(page) {
  const box = page
    .locator('[contenteditable="true"][role="textbox"], [role="textbox"][aria-label*="comment" i], [role="textbox"][aria-label*="coment" i]')
    .filter({ hasNot: page.locator('[role="combobox"]') })
    .last();
  return (await box.count()) > 0 ? box : null;
}

async function findCommentBoxForPost(page, postText) {
  const snippet = normalizeText(postText).slice(0, 80);
  if (snippet.length < 20) return null;
  const handle = await page.evaluateHandle((needle) => {
    const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
    const messages = [...document.querySelectorAll('[data-ad-comet-preview="message"], [data-ad-preview="message"]')];
    for (const message of messages) {
      const text = normalize(message.innerText || message.textContent || '');
      if (!text.includes(needle) && !needle.includes(text.slice(0, Math.min(needle.length, 40)))) continue;
      let current = message;
      for (let depth = 0; current && depth < 14; depth += 1, current = current.parentElement) {
        const box = current.querySelector?.(
          '[contenteditable="true"][role="textbox"][aria-label*="comment" i], [role="textbox"][aria-label*="comment" i], [role="textbox"][aria-label*="coment" i]'
        );
        if (box) return box;
      }
    }
    return null;
  }, snippet);
  const element = handle.asElement();
  if (!element) {
    await handle.dispose().catch(() => {});
    return null;
  }
  return element;
}

function randomDelay(config) {
  const min = Number(config.posting?.minDelayMs ?? 45000);
  const max = Number(config.posting?.maxDelayMs ?? min);
  return min + Math.floor(Math.random() * Math.max(1, max - min));
}

function itemConfidence(item) {
  return typeof item.confidence === 'number' ? item.confidence : 'n/a';
}

function itemRisk(item) {
  return item.risk || 'n/a';
}

function itemPostType(item) {
  return item.postType || classifyPostType(item.postUrl);
}

function formatPercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a';
  return `${Math.round(value * 100)}%`;
}

function targetStatus(run) {
  if (run.targetCommentsPerDay === null || run.targetCommentsPerDay === undefined) return 'not_configured';
  if (Number(run.targetRemaining ?? 0) <= 0) return 'reached';
  if (run.decisionRequestPaths?.length) return 'awaiting_decisions';
  if (!run.postingEnabled) return 'preview';
  return 'shortfall';
}

function localizeTargetStatus(status) {
  const labels = {
    not_configured: '未配置目标',
    reached: '已达成',
    awaiting_decisions: '待生成决策',
    preview: '预览未发布',
    shortfall: '未达标'
  };
  return labels[status] || status;
}

function targetShortfallReasonCounts(run) {
  if (run.targetCommentsPerDay === null || run.targetCommentsPerDay === undefined) return new Map();
  if (Number(run.targetRemaining ?? 0) <= 0) return new Map();

  const counts = new Map();
  const add = (reason) => counts.set(reason, (counts.get(reason) || 0) + 1);
  for (const group of run.groups ?? []) {
    for (const item of group.items ?? []) {
      if (item.status === 'failed_to_post') {
        add('post_failed');
      } else if (item.status === 'needs_decision') {
        add('needs_decision');
      } else if (item.status?.startsWith('ready:')) {
        add(item.status.slice('ready:'.length));
      } else if (item.status?.startsWith('skipped:')) {
        for (const reason of item.skipReasons ?? item.status.slice('skipped:'.length).split(',')) {
          if (reason) add(reason);
        }
      }
    }
  }
  return counts;
}

function formatReasonCounts(counts) {
  if (!counts.size) return '安全候选不足或候选帖不足';
  return [...counts.entries()]
    .map(([reason, count]) => `${localizeSkipReason(reason)} ${count}`)
    .join('；');
}

function updateRunTargetMetrics(run, config, dailyState) {
  const target = targetCommentsPerDay(config);
  run.targetCommentsPerDay = target;
  run.candidatesPerTargetComment = target === null ? null : candidatesPerTargetComment(config);
  run.commentsCompletedToday = commentsCompletedToday(dailyState);
  run.targetRemaining = target === null ? null : Math.max(0, target - run.commentsCompletedToday);
  run.targetCompletionRate = target === null
    ? null
    : (target === 0 ? 1 : Math.min(1, run.commentsCompletedToday / target));
  run.targetStatus = targetStatus(run);
  run.targetShortfallReasons = target === null || run.targetRemaining === 0
    ? []
    : [...targetShortfallReasonCounts(run).entries()].map(([reason, count]) => ({ reason, count }));
}

function reportReason(item) {
  if (item.status?.startsWith('skipped:') && item.skipReasons?.length) {
    return localizeSkipReasons(item.skipReasons);
  }
  return item.reason || item.skipReasons?.join(', ') || 'n/a';
}

function formatReportItems(items) {
  if (!items.length) return ['无'];
  return items.flatMap((item) => {
    const lines = [
      `- ${item.status} ${item.postKey} type=${itemPostType(item)} confidence=${itemConfidence(item)} risk=${itemRisk(item)}`,
      `  原因：${reportReason(item)}`
    ];
    if (item.postUrl) lines.push(`  帖子：${item.postUrl}`);
    if (item.reply) lines.push(`  回复：${item.reply}`);
    return lines;
  });
}

function reportBuckets(items) {
  return {
    posted: items.filter((item) => item.status === 'posted'),
    failed: items.filter((item) => item.status === 'failed_to_post'),
    ready: items.filter((item) => item.status?.startsWith('ready:') || item.status === 'skipped:already_commented'),
    needsDecision: items.filter((item) => item.status === 'needs_decision'),
    skipped: items.filter((item) => item.status?.startsWith('skipped:')
      && item.status !== 'skipped:already_commented'
      && item.status !== 'needs_decision')
  };
}

function formatReport(run) {
  const targetReasonCounts = targetShortfallReasonCounts(run);
  const lines = [];
  lines.push(`# Facebook 获客 Agent 日报 - ${run.date}`);
  lines.push('');
  lines.push(`运行模式：${run.postingEnabled ? '真实评论' : '预览模式'}`);
  if (run.targetCommentsPerDay !== null && run.targetCommentsPerDay !== undefined) {
    lines.push(`每日评论目标：${run.targetCommentsPerDay}`);
    lines.push(`今日已完成：${run.commentsCompletedToday ?? run.commentsPosted}（本轮新增 ${run.commentsPosted ?? 0}）`);
    lines.push(`目标达成率：${formatPercent(run.targetCompletionRate)}`);
    lines.push(`目标缺口：${run.targetRemaining ?? 'n/a'}`);
    lines.push(`目标状态：${localizeTargetStatus(run.targetStatus || targetStatus(run))}`);
    if ((run.targetRemaining ?? 0) > 0) {
      lines.push(`缺口原因：${formatReasonCounts(targetReasonCounts)}`);
    }
  }
  lines.push(`扫描群组数：${run.groups.length}`);
  lines.push(`采集帖子数：${run.postsCollected}`);
  lines.push(`可回复帖子数：${run.eligibleCount}`);
  lines.push(`已发布评论数：${run.commentsPosted}`);
  lines.push(`错误数：${run.errors.length}`);
  if (run.decisionSource) {
    lines.push(`决策文件：${run.decisionSource}`);
  } else if (run.decisionRequestPaths?.length) {
    lines.push(`决策请求：${run.decisionRequestPaths.join(', ')}`);
  }
  lines.push('');

  for (const group of run.groups) {
    lines.push(`## ${group.name}`);
    lines.push('');
    lines.push(`链接：${group.url}`);
    lines.push(`采集数：${group.collected}`);
    lines.push(`发布数：${group.posted}`);
    if (group.decisionRequestPath) {
      lines.push(`决策请求：${group.decisionRequestPath}`);
    }
    if (group.errors.length) {
      lines.push(`错误：${group.errors.join('; ')}`);
    }
    lines.push('');

    const buckets = reportBuckets(group.items);
    const sections = [
      ['### 已发布评论', buckets.posted],
      ['### 发布失败', buckets.failed],
      ['### 可回复但未发布', buckets.ready],
      ['### 待决策', buckets.needsDecision],
      ['### 已跳过', buckets.skipped]
    ];
    for (const [title, items] of sections) {
      lines.push(title);
      lines.push('');
      lines.push(...formatReportItems(items));
      lines.push('');
    }
  }

  return `${lines.join('\n')}\n`;
}

function isEligibleReportItem(item) {
  return item.status === 'posted'
    || item.status === 'failed_to_post'
    || item.status === 'skipped:already_commented'
    || item.status?.startsWith('ready:');
}

function larkSheetNames(config) {
  return {
    summary: config.lark?.summarySheetName || 'Daily Summary',
    details: config.lark?.detailsSheetName || 'Post Details'
  };
}

const SKIP_REASON_LABELS = {
  missing_decision: '缺少模型决策',
  post_key_mismatch: '帖子标识不匹配',
  not_recruiter_post: '不是招聘方或雇主帖',
  decision_should_not_reply: '模型判断不应回复',
  low_confidence: '置信度低',
  risk_low: '低风险',
  risk_medium: '中风险',
  risk_high: '高风险',
  risk_unknown: '风险未知',
  missing_target_url: '回复缺少目标链接',
  reply_too_long: '回复过长',
  unsafe_reply_text: '回复文本不安全',
  unsupported_story_post: 'Facebook Story 链接暂不评论',
  unsupported_comment_thread: '评论楼层暂不评论',
  unsupported_post_type: '页面类型暂不评论',
  dry_run: '预览模式未发布',
  posting_disabled: '评论发布已关闭',
  target_reached: '已达到每日评论目标',
  global_rate_limit: '达到全局每日限频',
  group_rate_limit: '达到单群每日限频',
  already_commented: '已评论过',
  post_failed: '发布失败',
  needs_decision: '等待生成决策'
};

function localizeSkipReason(reason) {
  return SKIP_REASON_LABELS[reason] || `未知原因：${reason}`;
}

function localizeSkipReasons(reasons = []) {
  return reasons.map(localizeSkipReason).join('、');
}

function localizeStatus(status = '') {
  if (status === 'posted') return '已发布';
  if (status === 'failed_to_post') return '发布失败';
  if (status === 'needs_decision') return '待决策';
  if (status === 'skipped') return '已跳过';
  if (status === 'skipped:already_commented') return '已跳过：已评论过';
  if (status.startsWith('skipped:')) {
    const reasons = status.slice('skipped:'.length).split(',').filter(Boolean);
    return `已跳过：${localizeSkipReasons(reasons)}`;
  }
  if (status.startsWith('ready:')) {
    const reason = status.slice('ready:'.length);
    return `待发布：${localizeSkipReason(reason)}`;
  }
  return status || '';
}

function hasChinese(text) {
  return /[\u4e00-\u9fff]/.test(String(text || ''));
}

function localizePostError(reason) {
  if (/comment box not found/i.test(reason)) return '发布失败：未找到评论框';
  if (/timeout/i.test(reason)) return '发布失败：页面操作超时';
  if (hasChinese(reason)) return reason;
  return reason ? `发布失败：${reason}` : '发布失败';
}

function localizeReasonForSheet(item) {
  const reason = item.reason || '';
  const skipReasons = item.skipReasons || [];

  if (item.status === 'posted') {
    return hasChinese(reason)
      ? reason
      : '模型判断这是招聘方或雇主发布的招聘帖，已符合回复条件并发布评论。';
  }
  if (item.status === 'failed_to_post') return localizePostError(reason);
  if (item.status === 'needs_decision') return reason || '等待生成决策 JSON。';
  if (item.status === 'skipped:already_commented') return '该帖子此前已评论过，本次跳过。';
  if (item.status?.startsWith('ready:')) {
    const statusReason = item.status.slice('ready:'.length);
    return `模型判断可回复，但${localizeSkipReason(statusReason)}。`;
  }
  if (skipReasons.length) return `跳过原因：${localizeSkipReasons(skipReasons)}。`;
  if (hasChinese(reason)) return reason;
  return reason ? `原因需人工复核：${reason}` : '';
}

function targetSummaryForSheet(run) {
  const target = run.targetCommentsPerDay ?? null;
  const remaining = target === null ? null : Number(run.targetRemaining ?? Math.max(0, target - Number(run.commentsCompletedToday ?? 0)));
  const completionRate = target === null
    ? null
    : (typeof run.targetCompletionRate === 'number'
      ? run.targetCompletionRate
      : (target === 0 ? 1 : Math.min(1, Number(run.commentsCompletedToday ?? 0) / target)));
  const shortfallReasons = Array.isArray(run.targetShortfallReasons)
    ? run.targetShortfallReasons.map((entry) => {
      if (typeof entry === 'string') return entry;
      return `${localizeSkipReason(entry.reason)} ${entry.count}`;
    }).join('；')
    : '';

  return {
    targetCommentsPerDay: target,
    candidatesPerTargetComment: run.candidatesPerTargetComment ?? null,
    commentsCompletedBeforeRun: run.commentsCompletedBeforeRun ?? null,
    commentsCompletedToday: run.commentsCompletedToday ?? null,
    targetRemaining: remaining,
    targetCompletionRate: completionRate,
    targetStatus: target === null ? '' : localizeTargetStatus(run.targetStatus || targetStatus(run)),
    targetShortfallReasons: shortfallReasons
  };
}

function existingSheetExists(existingSheets, name) {
  if (!existingSheets) return false;
  if (existingSheets instanceof Set) return existingSheets.has(name);
  if (existingSheets instanceof Map) return existingSheets.has(name);
  if (Array.isArray(existingSheets)) return existingSheets.includes(name);
  return Boolean(existingSheets[name]);
}

function existingSheetHeaders(existingSheets, name) {
  if (!existingSheets) return null;
  if (existingSheets instanceof Map) return existingSheets.get(name) || null;
  if (Array.isArray(existingSheets)) return null;
  if (existingSheets instanceof Set) return null;
  return existingSheets[name]?.headers || existingSheets[name] || null;
}

function normalizeColumnName(column) {
  if (typeof column === 'string') return column;
  return String(column?.name ?? column?.title ?? column?.id ?? column ?? '');
}

function buildLarkHeaderPatchPayload(tablePayload, existingSheets = new Map()) {
  const patches = [];
  for (const sheet of tablePayload?.sheets ?? []) {
    if (!existingSheetExists(existingSheets, sheet.name)) continue;
    const existingHeaders = existingSheetHeaders(existingSheets, sheet.name);
    if (!Array.isArray(existingHeaders) || !existingHeaders.length) continue;
    const normalizedHeaders = existingHeaders.map(normalizeColumnName);
    const needsPatch = sheet.columns.length !== normalizedHeaders.length
      || sheet.columns.some((column, index) => normalizedHeaders[index] !== column);
    if (!needsPatch) continue;
    patches.push({
      name: sheet.name,
      mode: 'overwrite',
      start_cell: 'A1',
      header: true,
      columns: sheet.columns,
      data: [],
      dtypes: sheet.dtypes,
      formats: sheet.formats
    });
  }
  return { sheets: patches };
}

function buildLarkReportPayload(run, config, existingSheetNames = new Set()) {
  const names = larkSheetNames(config);
  const mode = run.postingEnabled ? '真实评论' : '预览模式';
  const reportPath = run.reportPath || `reports/${run.date}.md`;
  const runAt = run.runAt || new Date().toISOString();
  const runId = run.runId || `${run.date}-manual`;
  const target = targetSummaryForSheet(run);

  const summaryColumns = [
    'runId',
    'date',
    'runAt',
    'mode',
    'targetCommentsPerDay',
    'candidatesPerTargetComment',
    'commentsCompletedBeforeRun',
    'commentsCompletedToday',
    'targetRemaining',
    'targetCompletionRate',
    'targetStatus',
    'targetShortfallReasons',
    'groupName',
    'groupUrl',
    'collected',
    'eligible',
    'posted',
    'errorCount',
    'reportPath'
  ];
  const summaryRows = [
    [
      runId,
      run.date,
      runAt,
      mode,
      target.targetCommentsPerDay,
      target.candidatesPerTargetComment,
      target.commentsCompletedBeforeRun,
      target.commentsCompletedToday,
      target.targetRemaining,
      target.targetCompletionRate,
      target.targetStatus,
      target.targetShortfallReasons,
      'ALL',
      '',
      run.postsCollected,
      run.eligibleCount,
      run.commentsPosted,
      run.errors.length,
      reportPath
    ],
    ...run.groups.map((group) => [
      runId,
      run.date,
      runAt,
      mode,
      target.targetCommentsPerDay,
      target.candidatesPerTargetComment,
      target.commentsCompletedBeforeRun,
      target.commentsCompletedToday,
      target.targetRemaining,
      target.targetCompletionRate,
      target.targetStatus,
      target.targetShortfallReasons,
      group.name,
      group.url,
      group.collected,
      group.items.filter(isEligibleReportItem).length,
      group.posted,
      group.errors.length,
      reportPath
    ])
  ];

  const detailColumns = [
    'runId',
    'date',
    'runAt',
    'mode',
    'groupName',
    'postKey',
    'status',
    'confidence',
    'risk',
    'reason',
    'skipReasons',
    'postUrl',
    'reply'
  ];
  const detailRows = run.groups.flatMap((group) => group.items.map((item) => [
    runId,
    run.date,
    runAt,
    mode,
    group.name,
    item.postKey,
    localizeStatus(item.status),
    typeof item.confidence === 'number' ? item.confidence : null,
    item.risk || '',
    localizeReasonForSheet(item),
    localizeSkipReasons(item.skipReasons || []),
    item.postUrl || '',
    item.reply || ''
  ]));

  const makeSheet = (name, columns, data, dtypes, formats) => ({
    name,
    mode: existingSheetExists(existingSheetNames, name) ? 'append' : 'overwrite',
    header: !existingSheetExists(existingSheetNames, name),
    columns,
    data,
    dtypes,
    formats
  });

  return {
    sheets: [
      makeSheet(
        names.summary,
        summaryColumns,
        summaryRows,
        {
          runId: 'object',
          date: 'datetime64[ns]',
          runAt: 'datetime64[ns]',
          mode: 'object',
          targetCommentsPerDay: 'Int64',
          candidatesPerTargetComment: 'Int64',
          commentsCompletedBeforeRun: 'Int64',
          commentsCompletedToday: 'Int64',
          targetRemaining: 'Int64',
          targetCompletionRate: 'float64',
          targetStatus: 'object',
          targetShortfallReasons: 'object',
          groupName: 'object',
          groupUrl: 'object',
          collected: 'int64',
          eligible: 'int64',
          posted: 'int64',
          errorCount: 'int64',
          reportPath: 'object'
        },
        {
          date: 'yyyy-mm-dd',
          runAt: 'yyyy-mm-dd hh:mm:ss',
          targetCompletionRate: '0%',
          collected: '0',
          eligible: '0',
          posted: '0',
          errorCount: '0'
        }
      ),
      makeSheet(
        names.details,
        detailColumns,
        detailRows,
        {
          runId: 'object',
          date: 'datetime64[ns]',
          runAt: 'datetime64[ns]',
          mode: 'object',
          groupName: 'object',
          postKey: 'object',
          status: 'object',
          confidence: 'float64',
          risk: 'object',
          reason: 'object',
          skipReasons: 'object',
          postUrl: 'object',
          reply: 'object'
        },
        {
          date: 'yyyy-mm-dd',
          runAt: 'yyyy-mm-dd hh:mm:ss',
          confidence: '0.00'
        }
      )
    ]
  };
}

function buildLarkStylesPayload(config, tablePayload) {
  const names = larkSheetNames(config);
  const headerStyle = {
    font_weight: 'bold',
    background_color: '#E8F2FF',
    horizontal_alignment: 'center',
    vertical_alignment: 'middle'
  };
  const sheetByName = new Map((tablePayload?.sheets ?? []).map((sheet) => [sheet.name, sheet]));
  const headerRange = (sheet, fallbackEnd) => `A1:${columnName((sheet?.columns?.length || fallbackEnd) - 1)}1`;
  const stylesByName = new Map([
    [
      names.summary,
      {
        name: names.summary,
        cell_styles: [{ range: headerRange(sheetByName.get(names.summary), 19), ...headerStyle }],
        col_sizes: [
          { range: 'A:C', type: 'pixel', size: 150 },
          { range: 'D:L', type: 'pixel', size: 130 },
          { range: 'M:N', type: 'pixel', size: 180 },
          { range: 'O:R', type: 'pixel', size: 90 },
          { range: 'S:S', type: 'pixel', size: 180 }
        ]
      }
    ],
    [
      names.details,
      {
        name: names.details,
        cell_styles: [{ range: headerRange(sheetByName.get(names.details), 13), ...headerStyle }],
        col_sizes: [
          { range: 'A:E', type: 'pixel', size: 150 },
          { range: 'F:F', type: 'pixel', size: 180 },
          { range: 'G:I', type: 'pixel', size: 110 },
          { range: 'J:M', type: 'pixel', size: 260 }
        ]
      }
    ]
  ]);
  const sheetsWithHeader = tablePayload?.sheets
    ?.filter((sheet) => sheet.header)
    .map((sheet) => sheet.name) ?? [...stylesByName.keys()];
  return {
    styles: sheetsWithHeader
      .map((name) => stylesByName.get(name))
      .filter(Boolean)
  };
}

function columnName(index) {
  let value = Number(index);
  let name = '';
  while (value >= 0) {
    name = String.fromCharCode(65 + (value % 26)) + name;
    value = Math.floor(value / 26) - 1;
  }
  return name;
}

function larkBaseArgs(config) {
  const lark = config.lark || {};
  const args = [];
  if (lark.profile) args.push('--profile', lark.profile);
  args.push('sheets');
  return args;
}

function larkLocatorArgs(config) {
  const lark = config.lark || {};
  if (lark.spreadsheetUrl) return ['--url', lark.spreadsheetUrl];
  return ['--spreadsheet-token', lark.spreadsheetToken];
}

function runLarkCli(config, args, input = '') {
  const command = config.lark?.cliBin || 'lark-cli';
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    input,
    maxBuffer: 20 * 1024 * 1024
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || `lark-cli failed (${result.status})`);
  }
  return result.stdout;
}

function extractWorkbookSheetNames(stdout) {
  try {
    const parsed = JSON.parse(stdout || '{}');
    const sheets = parsed.data?.sheets || parsed.sheets || [];
    return new Set(sheets.map((sheet) => sheet.title || sheet.sheet_name || sheet.name).filter(Boolean));
  } catch {
    return new Set();
  }
}

function extractTableGetHeaders(stdout) {
  try {
    const parsed = JSON.parse(stdout || '{}');
    const sheets = parsed.data?.sheets || parsed.sheets || [];
    const headers = new Map();
    for (const sheet of sheets) {
      const name = sheet.name || sheet.title || sheet.sheet_name;
      const columns = Array.isArray(sheet.columns) ? sheet.columns.map(normalizeColumnName).filter(Boolean) : [];
      if (name && columns.length) headers.set(name, columns);
    }
    return headers;
  } catch {
    return new Map();
  }
}

function readExistingSheetHeaders(config, sheets) {
  const headers = new Map();
  const asArgs = ['--as', config.lark.as || 'user'];
  const locatorArgs = larkLocatorArgs(config);
  for (const sheet of sheets) {
    try {
      const range = `A1:${columnName(Math.max(0, sheet.columns.length - 1))}1`;
      const output = runLarkCli(config, [
        ...larkBaseArgs(config),
        '+table-get',
        ...asArgs,
        '--format',
        'json',
        ...locatorArgs,
        '--sheet-name',
        sheet.name,
        '--range',
        range
      ]);
      for (const [name, columns] of extractTableGetHeaders(output).entries()) {
        headers.set(name, columns);
      }
    } catch {
      // Header backfill is best-effort; append should not fail just because
      // an older lark-cli cannot read A1 headers.
    }
  }
  return headers;
}

function uploadLarkReport(config, run) {
  if (!config.lark?.enabled) return { enabled: false, skipped: 'disabled' };

  const asArgs = ['--as', config.lark.as || 'user'];
  const locatorArgs = larkLocatorArgs(config);
  const infoArgs = [
    ...larkBaseArgs(config),
    '+workbook-info',
    ...asArgs,
    '--format',
    'json',
    ...locatorArgs
  ];
  const infoOutput = runLarkCli(config, infoArgs);
  const existingSheetNames = extractWorkbookSheetNames(infoOutput);
  const payload = buildLarkReportPayload(run, config, existingSheetNames);
  const existingSheetHeaders = readExistingSheetHeaders(
    config,
    payload.sheets.filter((sheet) => existingSheetNames.has(sheet.name))
  );
  const existingSheetInfo = new Map([...existingSheetNames].map((name) => [
    name,
    existingSheetHeaders.get(name) || []
  ]));
  const headerPatchPayload = buildLarkHeaderPatchPayload(payload, existingSheetInfo);
  if (headerPatchPayload.sheets.length) {
    const patchStyles = buildLarkStylesPayload(config, headerPatchPayload);
    const patchArgs = [
      ...larkBaseArgs(config),
      '+table-put',
      ...asArgs,
      '--format',
      'json',
      ...locatorArgs,
      '--sheets',
      '-'
    ];
    if (patchStyles.styles.length) {
      patchArgs.push('--styles', JSON.stringify(patchStyles));
    }
    runLarkCli(config, patchArgs, JSON.stringify(headerPatchPayload));
  }
  const styles = buildLarkStylesPayload(config, payload);
  const writeArgs = [
    ...larkBaseArgs(config),
    '+table-put',
    ...asArgs,
    '--format',
    'json',
    ...locatorArgs,
    '--sheets',
    '-'
  ];
  if (styles.styles.length) {
    writeArgs.push('--styles', JSON.stringify(styles));
  }
  const writeOutput = runLarkCli(config, writeArgs, JSON.stringify(payload));
  return {
    enabled: true,
    summarySheetName: larkSheetNames(config).summary,
    detailsSheetName: larkSheetNames(config).details,
    rows: {
      summary: payload.sheets[0].data.length,
      details: payload.sheets[1].data.length
    },
    headerPatchedSheets: headerPatchPayload.sheets.map((sheet) => sheet.name),
    output: writeOutput.trim()
  };
}

async function runAgent(args, config) {
  const activeGroups = config.groups.filter((group) => group.enabled !== false);
  if (!activeGroups.length) {
    throw new Error('No enabled groups. Edit references/agent.config.json in this skill and enable at least one group.');
  }

  const externalDecisionResult = loadDecisionFile(args.decisions);
  const externalDecisions = externalDecisionResult ? groupByPostKey(externalDecisionResult.decisions) : null;
  const dailyState = loadDailyState(args.date);
  const commentsCompletedBeforeRun = commentsCompletedToday(dailyState);
  const run = {
    runId: `${args.date}-${Date.now()}`,
    runAt: new Date().toISOString(),
    date: args.date,
    postingEnabled: Boolean(args.post && !args.dryRun && externalDecisions),
    decisionSource: args.decisions || '',
    decisionRequestPaths: [],
    groups: [],
    postsCollected: 0,
    eligibleCount: 0,
    commentsPosted: 0,
    commentsCompletedBeforeRun,
    commentsCompletedToday: commentsCompletedBeforeRun,
    targetCommentsPerDay: targetCommentsPerDay(config),
    candidatesPerTargetComment: targetCommentsPerDay(config) === null ? null : candidatesPerTargetComment(config),
    targetRemaining: remainingTargetComments(config, dailyState),
    targetCompletionRate: null,
    targetStatus: 'not_configured',
    targetShortfallReasons: [],
    errors: []
  };
  updateRunTargetMetrics(run, config, dailyState);

  const context = await launchContext(config);
  try {
    for (const group of activeGroups) {
      const groupReport = { name: group.name, url: group.url, collected: 0, posted: 0, errors: [], items: [] };
      run.groups.push(groupReport);

      const scanBudget = scanBudgetForGroup({ config, dailyState });
      groupReport.scanBudget = scanBudget;
      const scan = await scanGroup(context, config, group, scanBudget);
      groupReport.errors.push(...scan.errors);
      const allCandidatePosts = scan.posts.filter((post) => !dailyState.commentedPostKeys.includes(post.postKey));
      groupReport.collected = allCandidatePosts.length;
      run.postsCollected += allCandidatePosts.length;

      for (const post of allCandidatePosts) {
        if (!dailyState.seenPostKeys.includes(post.postKey)) {
          dailyState.seenPostKeys.push(post.postKey);
          getGroupState(dailyState, group.name).seen += 1;
        }
      }

      const candidatePosts = [];
      for (const post of allCandidatePosts) {
        const unsupportedReason = postTypeSkipReason(config, post);
        if (unsupportedReason) {
          groupReport.items.push(skippedItemForPost(config, post, unsupportedReason));
        } else {
          candidatePosts.push(post);
        }
      }

      if (!externalDecisions) {
        const requestPath = writeDecisionRequest({
          config,
          posts: candidatePosts,
          runId: run.runId,
          groupName: group.name,
          target: targetContext(config, dailyState)
        });
        if (requestPath) {
          groupReport.decisionRequestPath = requestPath;
          run.decisionRequestPaths.push(requestPath);
        }
        for (const post of candidatePosts) {
          groupReport.items.push({
            postKey: post.postKey,
            postUrl: post.postUrl,
            postType: post.postType || classifyPostType(post.postUrl),
            confidence: null,
            risk: '',
            reason: requestPath
              ? `待根据 ${requestPath} 生成决策 JSON`
              : '无候选帖需要决策',
            reply: '',
            skipReasons: [],
            status: 'needs_decision'
          });
        }
        continue;
      }

      for (const post of candidatePosts) {
        const decision = sanitizeDecision(config, post, externalDecisions.get(post.postKey));
        const item = {
          postKey: post.postKey,
          postUrl: post.postUrl,
          postType: post.postType || classifyPostType(post.postUrl),
          confidence: decision.confidence,
          risk: decision.risk,
          reason: decision.reason,
          reply: decision.reply,
          skipReasons: decision.skipReasons,
          status: 'skipped'
        };

        if (!decision.eligible) {
          item.status = `skipped:${decision.skipReasons.join(',')}`;
          groupReport.items.push(item);
          continue;
        }

        run.eligibleCount += 1;
        if (dailyState.commentedPostKeys.includes(post.postKey)) {
          item.status = 'skipped:already_commented';
          groupReport.items.push(item);
          continue;
        }

        const gate = canPost({ args, config, dailyState, group });
        if (!gate.ok) {
          item.status = `ready:${gate.reason}`;
          groupReport.items.push(item);
          continue;
        }

        const result = await postComment(context, post, decision.reply);
        if (result.ok) {
          item.status = 'posted';
          dailyState.commentedPostKeys.push(post.postKey);
          getGroupState(dailyState, group.name).comments += 1;
          run.commentsPosted += 1;
          groupReport.posted += 1;
          updateRunTargetMetrics(run, config, dailyState);
          await sleep(randomDelay(config));
        } else {
          item.status = 'failed_to_post';
          item.reason = result.error;
          groupReport.errors.push(result.error);
          run.errors.push(result.error);
        }
        groupReport.items.push(item);
      }
    }
  } finally {
    await context.close().catch(() => {});
    saveDailyState(args.date, dailyState);
  }
  updateRunTargetMetrics(run, config, dailyState);

  ensureDir('reports');
  ensureDir('state/runs');
  run.reportPath = `reports/${args.date}.md`;
  run.statePath = `state/runs/${run.runId}.json`;
  writeFileSync(resolveWorkspacePath(run.reportPath), formatReport(run));

  if (!args.skipLarkUpload) {
    try {
      run.larkUpload = uploadLarkReport(config, run);
    } catch (error) {
      run.larkUpload = {
        enabled: Boolean(config.lark?.enabled),
        ok: false,
        error: String(error?.message ?? error)
      };
    }
  } else {
    run.larkUpload = { enabled: Boolean(config.lark?.enabled), skipped: 'cli_flag' };
  }

  writeJson(run.statePath, run);
  return run;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(args.config);
  validateConfig(config);

  if (args.login) {
    await runLogin(config);
    return;
  }

  const run = await runAgent(args, config);
  console.log(`报告：reports/${run.date}.md`);
  console.log(`采集=${run.postsCollected} 可回复=${run.eligibleCount} 已发布=${run.commentsPosted} 错误=${run.errors.length}`);
  if (run.targetCommentsPerDay !== null && run.targetCommentsPerDay !== undefined) {
    console.log(`目标=${run.targetCommentsPerDay} 今日已完成=${run.commentsCompletedToday} 缺口=${run.targetRemaining} 状态=${localizeTargetStatus(run.targetStatus)}`);
  }
  if (run.decisionRequestPaths?.length) {
    console.log(`决策请求：${run.decisionRequestPaths.join(', ')}`);
  }
  if (run.larkUpload?.enabled) {
    if (run.larkUpload.error) {
      console.warn(`飞书上传失败：${run.larkUpload.error}`);
    } else if (run.larkUpload.skipped) {
      console.log(`飞书上传跳过：${run.larkUpload.skipped}`);
    } else {
      console.log(`飞书上传完成：${run.larkUpload.summarySheetName}, ${run.larkUpload.detailsSheetName}`);
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

export {
  buildDecisionPrompt,
  buildLarkHeaderPatchPayload,
  buildLarkReportPayload,
  buildLarkStylesPayload,
  canPost,
  classifyPostType,
  decisionSchema,
  formatReport,
  makePostKey,
  normalizeText,
  scanBudgetForGroup,
  sanitizeDecision,
  validateConfig
};
