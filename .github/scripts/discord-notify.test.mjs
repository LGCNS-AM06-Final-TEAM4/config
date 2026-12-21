import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEventNotification,
  isValidDiscordWebhookUrl,
  run,
  sendDiscordEmbed,
} from './discord-notify.mjs';

const VALID_PR_WEBHOOK = 'https://discord.com/api/webhooks/111111111111111111/secret-pr-token-xyz';
const VALID_CI_WEBHOOK = 'https://discordapp.com/api/webhooks/222222222222222222/secret-ci-token-xyz';
const VALID_FEED_WEBHOOK = 'https://discord.com/api/webhooks/333333333333333333/secret-feed-token-xyz';
const VALID_INFRA_WEBHOOK = 'https://discord.com/api/webhooks/444444444444444444/secret-infra-token-xyz';

const BASE_ENV = {
  DISCORD_WEBHOOK_PR_REVIEW: VALID_PR_WEBHOOK,
  DISCORD_WEBHOOK_CI_ALERT: VALID_CI_WEBHOOK,
  DISCORD_WEBHOOK_BE_FEED: VALID_FEED_WEBHOOK,
  DISCORD_WEBHOOK_INFRA_FEED: VALID_INFRA_WEBHOOK,
  GITHUB_REPOSITORY: 'LGCNS-AM06-Final-TEAM4/config',
};

function createMockLogger() {
  const logs = [];
  return {
    logs,
    info: (...args) => logs.push(args.join(' ')),
    warn: (...args) => logs.push(args.join(' ')),
    error: (...args) => logs.push(args.join(' ')),
  };
}

test('isValidDiscordWebhookUrl: discord.com 및 discordapp.com HTTPS 웹훅만 허용', () => {
  assert.equal(isValidDiscordWebhookUrl(VALID_PR_WEBHOOK), true);
  assert.equal(isValidDiscordWebhookUrl(VALID_CI_WEBHOOK), true);

  assert.equal(isValidDiscordWebhookUrl(''), false);
  assert.equal(isValidDiscordWebhookUrl(null), false);
  assert.equal(isValidDiscordWebhookUrl('http://discord.com/api/webhooks/123/abc'), false);
  assert.equal(isValidDiscordWebhookUrl('https://evil.com/api/webhooks/123/abc'), false);
  assert.equal(isValidDiscordWebhookUrl('https://discord.com.evil.com/api/webhooks/123/abc'), false);
  assert.equal(isValidDiscordWebhookUrl('https://discord.com/api/webhooks/123'), false);
  assert.equal(isValidDiscordWebhookUrl('https://discord.com/api/webhooks/123/abc/extra'), false);
  assert.equal(isValidDiscordWebhookUrl('https://discord.com/other/123/abc'), false);
});

test('sendDiscordEmbed: 누락·비정상 URL은 best-effort로 스킵하고 비밀 토큰을 로그에 남기지 않음', async () => {
  const logger = createMockLogger();
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return { ok: true, status: 204 };
  };

  const missing = await sendDiscordEmbed({
    webhookUrl: '',
    embeds: [{ title: '테스트' }],
    fetchImpl,
    logger,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.skipped, true);
  assert.equal(called, false);

  const invalidSecret = 'https://evil.example.com/api/webhooks/999/top-secret-leak';
  const invalid = await sendDiscordEmbed({
    webhookUrl: invalidSecret,
    embeds: [{ title: '테스트' }],
    fetchImpl,
    logger,
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.skipped, true);
  assert.equal(called, false);
  assert.equal(logger.logs.join('\n').includes('top-secret-leak'), false);
});

test('sendDiscordEmbed: HTTP 실패·네트워크 예외에서도 throw하지 않고 웹훅 토큰을 마스킹', async () => {
  const logger = createMockLogger();

  const httpFail = await sendDiscordEmbed({
    webhookUrl: VALID_PR_WEBHOOK,
    embeds: [{ title: 'HTTP 실패 테스트' }],
    fetchImpl: async () => ({ ok: false, status: 500 }),
    logger,
  });
  assert.equal(httpFail.ok, false);
  assert.equal(httpFail.status, 500);

  const netFail = await sendDiscordEmbed({
    webhookUrl: VALID_PR_WEBHOOK,
    embeds: [{ title: '네트워크 오류 테스트' }],
    fetchImpl: async () => {
      throw new Error(`request failed for ${VALID_PR_WEBHOOK}`);
    },
    logger,
  });
  assert.equal(netFail.ok, false);

  const combinedLogs = logger.logs.join('\n');
  assert.equal(combinedLogs.includes('secret-pr-token-xyz'), false);
  assert.equal(combinedLogs.includes('***'), true);
});

test('sendDiscordEmbed: AI 표시·로봇 이모지·엠 대시 제거 및 Discord 길이 상한 준수', async () => {
  let capturedBody = null;
  const emDash = '\u2014';
  const robotEmoji = '\u{1F916}';
  const coAuthorLine = `Co-Authored-${'By'}: Helper <helper@example.com>`;
  const genLine = `Generated ${'with'} SomeTool`;

  const result = await sendDiscordEmbed({
    webhookUrl: VALID_PR_WEBHOOK,
    username: `Config ${robotEmoji} 알림 ${emDash} 테스트`,
    embeds: [
      {
        title: `${robotEmoji} [Config] 제목 ${emDash} ${'가'.repeat(300)}`,
        description: `본문 ${emDash} 설명\n${coAuthorLine}\n${genLine}\n${'나'.repeat(4200)}`,
        fields: [
          {
            name: `필드 ${robotEmoji} ${'다'.repeat(280)}`,
            value: `값 ${emDash} ${'라'.repeat(1200)}`,
          },
        ],
        footer: { text: `footer ${emDash} ${robotEmoji}` },
      },
    ],
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return { ok: true, status: 204 };
    },
    logger: createMockLogger(),
  });

  assert.equal(result.ok, true);
  assert.ok(capturedBody);
  assert.deepEqual(capturedBody.allowed_mentions, { parse: [] });

  const serialized = JSON.stringify(capturedBody);
  assert.equal(serialized.includes(emDash), false);
  assert.equal(serialized.includes(robotEmoji), false);
  assert.equal(/co\x2dauthored\x2dby/i.test(serialized), false);
  assert.equal(/generated\s+(with|by)/i.test(serialized), false);

  const embed = capturedBody.embeds[0];
  assert.ok(embed.title.length <= 256);
  assert.ok(embed.description.length <= 4096);
  assert.ok(embed.fields[0].name.length <= 256);
  assert.ok(embed.fields[0].value.length <= 1024);

  const totalChars =
    embed.title.length +
    embed.description.length +
    embed.footer.text.length +
    embed.fields.reduce((sum, f) => sum + f.name.length + f.value.length, 0);
  assert.ok(totalChars <= 6000);
});

test('pull_request: 오픈·리뷰 준비는 파랑(0x5865F2), 머지는 보라(0x9B59B6)로 INFRA_FEED + PR_REVIEW 이중 전송', () => {
  const opened = buildEventNotification(
    'pull_request',
    {
      action: 'opened',
      pull_request: {
        number: 12,
        title: 'gateway-service 설정 추가',
        draft: false,
        merged: false,
        html_url: 'https://github.com/LGCNS-AM06-Final-TEAM4/config/pull/12',
        user: { login: 'junseo' },
        head: { ref: 'feat/12-gateway-config' },
        base: { ref: 'main' },
        additions: 24,
        deletions: 3,
        changed_files: 2,
      },
    },
    BASE_ENV,
  );
  assert.ok(opened);
  assert.deepEqual(opened.webhookUrls, [VALID_INFRA_WEBHOOK, VALID_PR_WEBHOOK]);
  assert.equal(opened.embeds[0].color, 0x5865f2);
  assert.match(opened.embeds[0].title, /^\[Config\]/);

  const reopened = buildEventNotification(
    'pull_request',
    {
      action: 'reopened',
      pull_request: {
        number: 16,
        title: 'reopened PR',
        draft: false,
        merged: false,
        html_url: 'https://github.com/LGCNS-AM06-Final-TEAM4/config/pull/16',
        user: { login: 'junseo' },
        head: { ref: 'feat/16-reopen' },
        base: { ref: 'main' },
      },
    },
    BASE_ENV,
  );
  assert.ok(reopened);
  assert.deepEqual(reopened.webhookUrls, [VALID_INFRA_WEBHOOK, VALID_PR_WEBHOOK]);
  assert.equal(reopened.embeds[0].color, 0x5865f2);

  const ready = buildEventNotification(
    'pull_request',
    {
      action: 'ready_for_review',
      pull_request: {
        number: 13,
        title: 'order-service 설정 추가',
        draft: false,
        merged: false,
        html_url: 'https://github.com/LGCNS-AM06-Final-TEAM4/config/pull/13',
        user: { login: 'junseo' },
        head: { ref: 'feat/13-order-config' },
        base: { ref: 'main' },
      },
    },
    BASE_ENV,
  );
  assert.ok(ready);
  assert.deepEqual(ready.webhookUrls, [VALID_INFRA_WEBHOOK, VALID_PR_WEBHOOK]);
  assert.equal(ready.embeds[0].color, 0x5865f2);

  const merged = buildEventNotification(
    'pull_request',
    {
      action: 'closed',
      pull_request: {
        number: 12,
        title: 'gateway-service 설정 추가',
        draft: false,
        merged: true,
        merged_by: { login: 'reviewer1' },
        html_url: 'https://github.com/LGCNS-AM06-Final-TEAM4/config/pull/12',
        user: { login: 'junseo' },
        head: { ref: 'feat/12-gateway-config' },
        base: { ref: 'main' },
      },
    },
    BASE_ENV,
  );
  assert.ok(merged);
  assert.deepEqual(merged.webhookUrls, [VALID_INFRA_WEBHOOK, VALID_PR_WEBHOOK]);
  assert.equal(merged.embeds[0].color, 0x9b59b6);
  assert.match(merged.embeds[0].title, /^\[Config\]/);

  const deduped = buildEventNotification(
    'pull_request',
    {
      action: 'opened',
      pull_request: { number: 17, title: '중복 URL 확인', draft: false, merged: false },
    },
    { ...BASE_ENV, DISCORD_WEBHOOK_INFRA_FEED: VALID_PR_WEBHOOK },
  );
  assert.ok(deduped);
  assert.deepEqual(deduped.webhookUrls, [VALID_PR_WEBHOOK]);
});

test('pull_request: Draft PR 및 머지되지 않은 closed PR은 무시', () => {
  const draftPr = buildEventNotification(
    'pull_request',
    {
      action: 'opened',
      pull_request: { number: 14, title: '작업 중', draft: true, merged: false },
    },
    BASE_ENV,
  );
  assert.equal(draftPr, null);

  const closedUnmerged = buildEventNotification(
    'pull_request',
    {
      action: 'closed',
      pull_request: { number: 15, title: '취소된 PR', draft: false, merged: false },
    },
    BASE_ENV,
  );
  assert.equal(closedUnmerged, null);
});

test('pull_request_review: approved·changes_requested는 INFRA_FEED(폴백 BE_FEED) 전송, Bot·commented는 무시', () => {
  const approvedPayload = {
    action: 'submitted',
    review: {
      state: 'approved',
      body: '설정 값 확인했습니다.',
      html_url: 'https://github.com/LGCNS-AM06-Final-TEAM4/config/pull/12#pullrequestreview-1',
      user: { login: 'teammate', type: 'User' },
    },
    pull_request: {
      number: 12,
      title: 'gateway-service 설정 추가',
      html_url: 'https://github.com/LGCNS-AM06-Final-TEAM4/config/pull/12',
      user: { login: 'junseo' },
    },
  };
  const approved = buildEventNotification('pull_request_review', approvedPayload, BASE_ENV);
  assert.ok(approved);
  assert.equal(approved.webhookUrl, VALID_INFRA_WEBHOOK);
  assert.match(approved.embeds[0].title, /^\[Config\]/);

  const approvedFallback = buildEventNotification(
    'pull_request_review',
    approvedPayload,
    { ...BASE_ENV, DISCORD_WEBHOOK_INFRA_FEED: '' },
  );
  assert.ok(approvedFallback);
  assert.equal(approvedFallback.webhookUrl, VALID_FEED_WEBHOOK);

  const changesRequested = buildEventNotification(
    'pull_request_review',
    {
      action: 'submitted',
      review: {
        state: 'changes_requested',
        body: '평문 비밀번호를 {cipher}로 교체해 주세요.',
        user: { login: 'teammate', type: 'User' },
      },
      pull_request: {
        number: 12,
        title: 'gateway-service 설정 추가',
        html_url: 'https://github.com/LGCNS-AM06-Final-TEAM4/config/pull/12',
        user: { login: 'junseo' },
      },
    },
    BASE_ENV,
  );
  assert.ok(changesRequested);
  assert.equal(changesRequested.webhookUrl, VALID_INFRA_WEBHOOK);

  const commented = buildEventNotification(
    'pull_request_review',
    {
      action: 'submitted',
      review: {
        state: 'commented',
        body: '단순 코멘트',
        user: { login: 'teammate', type: 'User' },
      },
      pull_request: { number: 12, title: 'PR' },
    },
    BASE_ENV,
  );
  assert.equal(commented, null);

  const botReview = buildEventNotification(
    'pull_request_review',
    {
      action: 'submitted',
      review: {
        state: 'approved',
        user: { login: 'dependabot[bot]', type: 'Bot' },
      },
      pull_request: { number: 12, title: 'PR' },
    },
    BASE_ENV,
  );
  assert.equal(botReview, null);
});

test('push: main 브랜치는 INFRA_FEED 우선 전송(미설정 시 BE_FEED 폴백), 기타 브랜치는 무시', () => {
  const commits = Array.from({ length: 7 }, (_, i) => ({
    id: `abcdef${i}1234567890`,
    message: `설정 변경 ${i + 1}\n상세 설명`,
    url: `https://github.com/LGCNS-AM06-Final-TEAM4/config/commit/abcdef${i}`,
    author: { username: 'junseo', name: 'Junseo' },
  }));

  const pushPayload = {
    ref: 'refs/heads/main',
    pusher: { name: 'junseo' },
    compare: 'https://github.com/LGCNS-AM06-Final-TEAM4/config/compare/aaa...bbb',
    commits,
  };

  const mainPush = buildEventNotification('push', pushPayload, BASE_ENV);
  assert.ok(mainPush);
  assert.equal(mainPush.webhookUrl, VALID_INFRA_WEBHOOK);
  assert.match(mainPush.embeds[0].title, /^\[Config\]/);
  assert.equal(mainPush.embeds[0].url, 'https://github.com/LGCNS-AM06-Final-TEAM4/config/compare/aaa...bbb');

  const fieldsText = mainPush.embeds[0].fields.map((f) => `${f.name}:${f.value}`).join('\n');
  assert.match(fieldsText, /7개/);
  assert.match(fieldsText, /설정 변경 5/);
  assert.doesNotMatch(fieldsText, /설정 변경 6/);
  assert.match(fieldsText, /외 2개 커밋/);
  assert.match(fieldsText, /compare\/aaa\.\.\.bbb/);

  const fallbackPush = buildEventNotification(
    'push',
    pushPayload,
    { ...BASE_ENV, DISCORD_WEBHOOK_INFRA_FEED: '' },
  );
  assert.ok(fallbackPush);
  assert.equal(fallbackPush.webhookUrl, VALID_FEED_WEBHOOK);

  const otherBranch = buildEventNotification(
    'push',
    {
      ref: 'refs/heads/feat/99-test',
      pusher: { name: 'junseo' },
      commits: [commits[0]],
    },
    BASE_ENV,
  );
  assert.equal(otherBranch, null);
});

test('workflow_run: pr-rules 실패는 INFRA_FEED(폴백 BE_FEED)로 전송, 일반 CI 실패는 CI_ALERT, 성공 및 자기 자신은 무시', () => {
  const prRulesPayload = {
    action: 'completed',
    workflow_run: {
      name: 'pr-rules',
      path: '.github/workflows/pr-rules.yml',
      conclusion: 'failure',
      head_branch: 'feat/20-bad-branch',
      html_url: 'https://github.com/LGCNS-AM06-Final-TEAM4/config/actions/runs/999',
      display_title: '설정 변경 PR',
      actor: { login: 'junseo' },
      pull_requests: [{ number: 20 }],
    },
  };
  const failed = buildEventNotification('workflow_run', prRulesPayload, BASE_ENV);
  assert.ok(failed);
  assert.equal(failed.webhookUrl, VALID_INFRA_WEBHOOK);
  assert.equal(failed.embeds[0].color, 0xed4245);
  assert.match(failed.embeds[0].title, /^\[Config\]/);
  assert.match(failed.embeds[0].title, /pr-rules/);

  const failedFallback = buildEventNotification(
    'workflow_run',
    prRulesPayload,
    { ...BASE_ENV, DISCORD_WEBHOOK_INFRA_FEED: '' },
  );
  assert.ok(failedFallback);
  assert.equal(failedFallback.webhookUrl, VALID_FEED_WEBHOOK);

  const otherCiFailed = buildEventNotification(
    'workflow_run',
    {
      action: 'completed',
      workflow_run: {
        name: 'config-lint',
        path: '.github/workflows/config-lint.yml',
        conclusion: 'failure',
        head_branch: 'main',
      },
    },
    BASE_ENV,
  );
  assert.ok(otherCiFailed);
  assert.equal(otherCiFailed.webhookUrl, VALID_CI_WEBHOOK);

  const passed = buildEventNotification(
    'workflow_run',
    {
      action: 'completed',
      workflow_run: {
        name: 'pr-rules',
        conclusion: 'success',
      },
    },
    BASE_ENV,
  );
  assert.equal(passed, null);

  const selfFailure = buildEventNotification(
    'workflow_run',
    {
      action: 'completed',
      workflow_run: {
        name: 'discord-notify',
        path: '.github/workflows/discord-notify.yml',
        conclusion: 'failure',
      },
    },
    BASE_ENV,
  );
  assert.equal(selfFailure, null);
});

test('run: end-to-end mock fetch로 이벤트 라우팅 및 allowed_mentions 포함 전송 확인', async () => {
  const requests = [];
  const res = await run({
    env: { ...BASE_ENV, GITHUB_EVENT_NAME: 'push' },
    payload: {
      ref: 'refs/heads/main',
      pusher: { name: 'junseo' },
      compare: 'https://github.com/LGCNS-AM06-Final-TEAM4/config/compare/111...222',
      commits: [
        {
          id: '1234567890abcdef',
          message: 'chore: 공통 설정 갱신',
          url: 'https://github.com/LGCNS-AM06-Final-TEAM4/config/commit/1234567',
          author: { username: 'junseo' },
        },
      ],
    },
    fetchImpl: async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 204 };
    },
    logger: createMockLogger(),
  });

  assert.equal(res.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, VALID_INFRA_WEBHOOK);
  assert.deepEqual(requests[0].body.allowed_mentions, { parse: [] });
  assert.match(requests[0].body.embeds[0].title, /^\[Config\]/);

  const prRequests = [];
  const prRes = await run({
    env: { ...BASE_ENV, GITHUB_EVENT_NAME: 'pull_request' },
    payload: {
      action: 'opened',
      pull_request: {
        number: 25,
        title: 'feat: 이중 전송 확인',
        draft: false,
        merged: false,
        html_url: 'https://github.com/LGCNS-AM06-Final-TEAM4/config/pull/25',
        user: { login: 'junseo' },
        head: { ref: 'feat/25-dual' },
        base: { ref: 'main' },
      },
    },
    fetchImpl: async (url, init) => {
      prRequests.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 204 };
    },
    logger: createMockLogger(),
  });
  assert.equal(prRes.ok, true);
  assert.deepEqual(prRequests.map((r) => r.url), [VALID_INFRA_WEBHOOK, VALID_PR_WEBHOOK]);
  assert.deepEqual(prRequests[0].body.allowed_mentions, { parse: [] });
  assert.deepEqual(prRequests[1].body.allowed_mentions, { parse: [] });

  const dedupeRequests = [];
  const dedupeRes = await run({
    env: {
      ...BASE_ENV,
      GITHUB_EVENT_NAME: 'pull_request',
      DISCORD_WEBHOOK_INFRA_FEED: VALID_PR_WEBHOOK,
    },
    payload: {
      action: 'closed',
      pull_request: {
        number: 25,
        title: 'feat: 중복 URL 1회 전송',
        draft: false,
        merged: true,
        user: { login: 'junseo' },
      },
    },
    fetchImpl: async (url, init) => {
      dedupeRequests.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 204 };
    },
    logger: createMockLogger(),
  });
  assert.equal(dedupeRes.ok, true);
  assert.deepEqual(dedupeRequests.map((r) => r.url), [VALID_PR_WEBHOOK]);
});
