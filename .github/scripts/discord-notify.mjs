import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED_HOSTS = new Set(['discord.com', 'discordapp.com']);
const WEBHOOK_PATH_RE = /^\/api\/webhooks\/([A-Za-z0-9_-]+)\/([A-Za-z0-9._-]+)$/;
const DEFAULT_USERNAME = 'Config 알림';
const LIMITS = {
  username: 80, embeds: 10, title: 256, description: 4096,
  fields: 25, fieldName: 256, fieldValue: 1024, footer: 2048, author: 256, total: 6000,
};
const PR_OPEN_TITLES = {
  opened: '새 PR이 열렸습니다',
  reopened: 'PR이 다시 열렸습니다',
  ready_for_review: 'PR 리뷰 준비가 완료되었습니다',
};

function parseWebhookUrl(url) {
  if (typeof url !== 'string') return null;
  if (
    !url.startsWith('https://discord.com/api/webhooks/') &&
    !url.startsWith('https://discordapp.com/api/webhooks/')
  ) {
    return null;
  }
  try {
    const parsed = new URL(url);
    const match = parsed.pathname.match(WEBHOOK_PATH_RE);
    if (
      parsed.protocol !== 'https:' ||
      !ALLOWED_HOSTS.has(parsed.hostname) ||
      parsed.port || parsed.username || parsed.password || parsed.hash || !match
    ) {
      return null;
    }
    return { host: parsed.hostname, id: match[1], token: match[2] };
  } catch {
    return null;
  }
}

export function isValidDiscordWebhookUrl(url) {
  return parseWebhookUrl(url) !== null;
}

function maskWebhookUrl(url) {
  const parts = parseWebhookUrl(url);
  return parts ? `https://${parts.host}/api/webhooks/${parts.id}/***` : '[redacted-webhook-url]';
}

function scrubSecret(text, webhookUrl) {
  let out = String(text ?? '');
  if (typeof webhookUrl !== 'string' || !webhookUrl) return out;
  out = out.replaceAll(webhookUrl, maskWebhookUrl(webhookUrl));
  const parts = parseWebhookUrl(webhookUrl);
  return parts ? out.replaceAll(parts.token, '***') : out;
}

function sanitizeText(value) {
  if (value == null) return '';
  return String(value)
    .replace(/\u{1F916}\uFE0F?/gu, '')
    .replace(/\s*\u2014\s*/g, ' - ')
    .replace(/\bco\x2dauthored\x2dby\s*:[^\n]*/gi, '')
    .replace(/\bgenerated\s+(?:with|by)\b[^\n]*/gi, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function truncate(text, max) {
  if (!text || text.length <= max) return text;
  return max <= 3 ? text.slice(0, max) : `${text.slice(0, max - 3).trimEnd()}...`;
}

function isHttpUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  try {
    const { protocol } = new URL(value);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

function embedCharCount(e) {
  return (
    (e.title?.length || 0) +
    (e.description?.length || 0) +
    (e.footer?.text?.length || 0) +
    (e.author?.name?.length || 0) +
    (e.fields?.reduce((n, f) => n + f.name.length + f.value.length, 0) || 0)
  );
}

function normalizeEmbeds(embeds) {
  const normalized = (Array.isArray(embeds) ? embeds : []).slice(0, LIMITS.embeds).map((raw) => {
    const embed = {};
    const title = truncate(sanitizeText(raw?.title), LIMITS.title);
    if (title) embed.title = title;
    if (isHttpUrl(raw?.url)) embed.url = raw.url;
    const description = truncate(sanitizeText(raw?.description), LIMITS.description);
    if (description) embed.description = description;
    if (Number.isInteger(raw?.color)) embed.color = raw.color;
    const authorName = truncate(sanitizeText(raw?.author?.name), LIMITS.author);
    if (authorName) embed.author = { name: authorName };
    if (Array.isArray(raw?.fields) && raw.fields.length > 0) {
      embed.fields = raw.fields.slice(0, LIMITS.fields).map((f) => ({
        name: truncate(sanitizeText(f?.name), LIMITS.fieldName) || '-',
        value: truncate(sanitizeText(f?.value), LIMITS.fieldValue) || '-',
        inline: Boolean(f?.inline),
      }));
    }
    const footerText = truncate(sanitizeText(raw?.footer?.text), LIMITS.footer);
    if (footerText) embed.footer = { text: footerText };
    if (typeof raw?.timestamp === 'string' && raw.timestamp.trim()) {
      embed.timestamp = raw.timestamp.trim();
    }
    return embed;
  });

  let overflow = normalized.reduce((sum, e) => sum + embedCharCount(e), 0) - LIMITS.total;
  for (let i = normalized.length - 1; i >= 0 && overflow > 0; i -= 1) {
    const embed = normalized[i];
    if (embed.description) {
      const next = Math.max(0, embed.description.length - overflow);
      overflow -= embed.description.length - next;
      if (next > 0) embed.description = truncate(embed.description, next);
      else delete embed.description;
    }
    if (overflow > 0 && embed.fields) {
      for (let j = embed.fields.length - 1; j >= 0 && overflow > 0; j -= 1) {
        const val = embed.fields[j].value;
        if (val.length <= 1) continue;
        const next = Math.max(1, val.length - overflow);
        overflow -= val.length - next;
        embed.fields[j].value = truncate(val, next);
      }
    }
  }
  return normalized;
}

export async function sendDiscordEmbed({
  webhookUrl,
  username = DEFAULT_USERNAME,
  embeds = [],
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
  logger = console,
} = {}) {
  if (!webhookUrl) {
    logger.info('[discord-notify] webhook URL이 설정되지 않아 전송을 건너뜁니다.');
    return { ok: false, skipped: true, reason: 'missing_webhook_url' };
  }
  if (!isValidDiscordWebhookUrl(webhookUrl)) {
    logger.warn('[discord-notify] 허용되지 않은 Discord webhook URL 형식입니다.');
    return { ok: false, skipped: true, reason: 'invalid_webhook_url' };
  }
  const normalizedEmbeds = normalizeEmbeds(embeds);
  if (normalizedEmbeds.length === 0) {
    return { ok: false, skipped: true, reason: 'empty_embeds' };
  }

  const body = JSON.stringify({
    username: truncate(sanitizeText(username) || DEFAULT_USERNAME, LIMITS.username),
    allowed_mentions: { parse: [] },
    embeds: normalizedEmbeds,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const maskedUrl = maskWebhookUrl(webhookUrl);
  try {
    const res = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: controller.signal,
    });
    if (!res?.ok) {
      logger.warn(`[discord-notify] 전송 실패 (${res?.status ?? 'unknown'}): ${maskedUrl}`);
      return { ok: false, status: res?.status, reason: 'http_error' };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    logger.warn(`[discord-notify] 전송 중 오류 (${maskedUrl}): ${scrubSecret(err?.message || err, webhookUrl)}`);
    return { ok: false, reason: 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

function dedupeUrls(urls) {
  const seen = new Set();
  for (const raw of Array.isArray(urls) ? urls : [urls]) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed) seen.add(trimmed);
  }
  return [...seen];
}

function getInfraFeedWebhook(env) {
  return env.DISCORD_WEBHOOK_INFRA_FEED?.trim() || env.DISCORD_WEBHOOK_BE_FEED?.trim() || '';
}

function wrapEmbed(webhookUrls, embed, repo) {
  const urls = dedupeUrls(webhookUrls);
  return {
    webhookUrl: urls[0] || '',
    webhookUrls: urls,
    username: DEFAULT_USERNAME,
    embeds: [{ ...embed, footer: { text: repo } }],
  };
}

function buildPullRequest(payload, env, repo) {
  const pr = payload?.pull_request;
  const action = payload?.action;
  if (!pr || pr.draft === true) return null;

  const isMerged = action === 'closed' && pr.merged === true;
  const openLabel = PR_OPEN_TITLES[action];
  if (!openLabel && !isMerged) return null;

  const fields = [
    { name: '작성자', value: pr.user?.login || '알 수 없음', inline: true },
    { name: '브랜치', value: `${pr.head?.ref || '?'} -> ${pr.base?.ref || 'main'}`, inline: true },
  ];
  if (isMerged && pr.merged_by?.login) {
    fields.push({ name: '머지', value: pr.merged_by.login, inline: true });
  }
  if (typeof pr.additions === 'number' && typeof pr.deletions === 'number') {
    fields.push({
      name: '변경 규모',
      value: `+${pr.additions} / -${pr.deletions} (${pr.changed_files ?? 0}개 파일)`,
      inline: true,
    });
  }

  return wrapEmbed([env.DISCORD_WEBHOOK_INFRA_FEED, env.DISCORD_WEBHOOK_PR_REVIEW], {
    title: `[Config] ${isMerged ? 'PR이 머지되었습니다' : openLabel} (#${pr.number})`,
    url: pr.html_url,
    description: pr.title,
    color: isMerged ? 0x9b59b6 : 0x5865f2,
    fields,
    timestamp: pr.merged_at || pr.updated_at || pr.created_at,
  }, repo);
}

function buildPullRequestReview(payload, env, repo) {
  if (payload?.action !== 'submitted') return null;
  const { review, pull_request: pr } = payload;
  if (!review || !pr) return null;
  if (review.user?.type === 'Bot' || /\[bot\]$/i.test(review.user?.login || '')) return null;

  const state = String(review.state || '').toLowerCase();
  if (state !== 'approved' && state !== 'changes_requested') return null;

  const approved = state === 'approved';
  const body = sanitizeText(review.body);
  return wrapEmbed(getInfraFeedWebhook(env), {
    title: `[Config] ${approved ? 'PR 리뷰가 승인되었습니다' : 'PR 변경 요청이 등록되었습니다'} (#${pr.number})`,
    url: review.html_url || pr.html_url,
    description: body ? `${pr.title}\n\n${body}` : pr.title,
    color: approved ? 0x57f287 : 0xe67e22,
    fields: [
      { name: '리뷰어', value: review.user?.login || '알 수 없음', inline: true },
      { name: '작성자', value: pr.user?.login || '알 수 없음', inline: true },
      { name: '결과', value: approved ? '승인' : '변경 요청', inline: true },
    ],
    timestamp: review.submitted_at,
  }, repo);
}

function buildPush(payload, env, repo) {
  if (payload?.ref !== 'refs/heads/main' || payload?.deleted === true) return null;
  const commits = Array.isArray(payload.commits) ? payload.commits : [];
  const lines = commits.slice(0, 5).map((c) => {
    const sha = String(c?.id || '').slice(0, 7) || 'unknown';
    const msg = String(c?.message || '').split('\n')[0].trim() || '(메시지 없음)';
    const author = c?.author?.username || c?.author?.name || '';
    const refText = isHttpUrl(c?.url) ? `[\`${sha}\`](${c.url})` : `\`${sha}\``;
    return `- ${refText} ${msg}${author ? ` (${author})` : ''}`;
  });
  if (commits.length > 5) lines.push(`외 ${commits.length - 5}개 커밋`);

  const fields = [
    { name: '브랜치', value: 'main', inline: true },
    { name: '푸셔', value: payload.pusher?.name || payload.sender?.login || '알 수 없음', inline: true },
    { name: '커밋 수', value: `${commits.length}개`, inline: true },
    { name: '상위 커밋', value: lines.join('\n') || '커밋 정보 없음', inline: false },
  ];
  if (isHttpUrl(payload.compare)) {
    fields.push({ name: '비교 링크', value: `[변경 내역 비교](${payload.compare})`, inline: false });
  }

  return wrapEmbed(getInfraFeedWebhook(env), {
    title: '[Config] main 브랜치에 변경이 반영되었습니다',
    url: payload.compare,
    color: 0x2ecc71,
    fields,
    timestamp: payload.head_commit?.timestamp,
  }, repo);
}

function buildWorkflowRun(payload, env, repo) {
  if (payload?.action !== 'completed') return null;
  const wf = payload?.workflow_run;
  if (!wf || wf.conclusion !== 'failure') return null;
  if (
    wf.name === 'discord-notify' ||
    String(wf.path || '').endsWith('/discord-notify.yml') ||
    (env.GITHUB_WORKFLOW && wf.name === env.GITHUB_WORKFLOW)
  ) {
    return null;
  }

  const fields = [
    { name: '워크플로', value: wf.name || '알 수 없음', inline: true },
    { name: '브랜치', value: wf.head_branch || '-', inline: true },
    { name: '실행자', value: wf.actor?.login || wf.triggering_actor?.login || '알 수 없음', inline: true },
  ];
  if (Array.isArray(wf.pull_requests) && wf.pull_requests.length > 0) {
    fields.push({ name: '관련 PR', value: wf.pull_requests.map((p) => `#${p.number}`).join(', '), inline: true });
  }

  const isPrRules = wf.name === 'pr-rules' || String(wf.path || '').endsWith('/pr-rules.yml');
  return wrapEmbed(isPrRules ? getInfraFeedWebhook(env) : env.DISCORD_WEBHOOK_CI_ALERT, {
    title: `[Config] 워크플로 실패: ${wf.name || 'CI'}`,
    url: wf.html_url,
    description: wf.display_title || String(wf.head_commit?.message || '').split('\n')[0],
    color: 0xed4245,
    fields,
    timestamp: wf.updated_at || wf.created_at,
  }, repo);
}

export function buildEventNotification(eventName, payload, env = process.env) {
  const repo = env.GITHUB_REPOSITORY || payload?.repository?.full_name || 'config';
  if (eventName === 'pull_request') return buildPullRequest(payload, env, repo);
  if (eventName === 'pull_request_review') return buildPullRequestReview(payload, env, repo);
  if (eventName === 'push') return buildPush(payload, env, repo);
  if (eventName === 'workflow_run') return buildWorkflowRun(payload, env, repo);
  return null;
}

export async function run({
  env = process.env,
  payload,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
  logger = console,
} = {}) {
  let eventPayload = payload;
  if (!eventPayload) {
    if (!env.GITHUB_EVENT_PATH) {
      logger.warn('[discord-notify] GITHUB_EVENT_PATH가 없어 실행을 건너뜁니다.');
      return { ok: false, skipped: true, reason: 'missing_event_path' };
    }
    try {
      eventPayload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    } catch (err) {
      logger.warn(`[discord-notify] 이벤트 페이로드 파싱 실패: ${err?.message || err}`);
      return { ok: false, skipped: true, reason: 'invalid_event_payload' };
    }
  }

  const notification = buildEventNotification(env.GITHUB_EVENT_NAME, eventPayload, env);
  if (!notification) return { ok: true, skipped: true, reason: 'ignored_event' };

  const targets = notification.webhookUrls?.length ? notification.webhookUrls : [notification.webhookUrl];
  const results = [];
  for (const webhookUrl of targets) {
    results.push(await sendDiscordEmbed({ ...notification, webhookUrl, fetchImpl, timeoutMs, logger }));
  }
  return results.length === 1 ? results[0] : { ok: results.every((r) => r.ok), results };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run();
}
