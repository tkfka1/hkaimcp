import { type PendingView, pollRequest } from 'hkaimcp';

/** Server-rendered pages: sign-in and the OAuth consent screen. Styled with hkaiservice. */

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

const BASE_CSP =
  "default-src 'none'; style-src 'self' https://cdn.jsdelivr.net 'unsafe-inline'; font-src https://cdn.jsdelivr.net; script-src 'self' https://cdn.jsdelivr.net; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'";
export const PAGE_CSP = `${BASE_CSP}; form-action 'self'`;
/**
 * No form-action here: browsers also apply it to the redirect after the form is posted,
 * and approving redirects to the agent's own callback (cursor.com, chatgpt.com, a loopback port…).
 */
export const CONSENT_CSP = BASE_CSP;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css">
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/tkfka1/hkaiservice@v0.4.3/dist/hkaiservice.css">
  <style>body{min-height:100dvh;display:grid;place-items:center;padding:24px;background:var(--hk-color-bg-subtle,#f2f4f6)} .box{width:min(440px,100%)}</style>
</head>
<body>
<main class="box hk-panel hk-stack">
${body}
</main>
</body>
</html>`;
}

export function loginPage(serviceName: string, next: string, error?: string): string {
  return page(
    `로그인 · ${serviceName}`,
    `<div class="hk-panel__header"><h1 class="hk-panel__title">${escapeHtml(serviceName)}</h1></div>
<p class="hk-panel__desc">관리자 비밀번호로 로그인합니다.</p>
${error ? `<div class="hk-banner hk-banner--danger" role="alert"><div class="hk-banner__body">${escapeHtml(error)}</div></div>` : ''}
<form method="post" action="/login" class="hk-stack">
  <input type="hidden" name="next" value="${escapeHtml(next)}">
  <div class="hk-field"><label class="hk-label" for="password">비밀번호</label>
  <input class="hk-input" id="password" name="password" type="password" autocomplete="current-password" required autofocus></div>
  <button class="hk-btn hk-btn--primary hk-btn--block hk-btn--lg" type="submit">로그인</button>
</form>`,
  );
}

const platformNames: Record<string, string> = { grok: 'Grok Bot', muse: 'Meta Muse' };

export function consentPage(serviceName: string, request: PendingView): string {
  const who = request.platform ? platformNames[request.platform] : (request.clientName ?? request.redirectLabel);
  const scopes = request.scopes
    .map(
      (scope) => `<label class="hk-check hk-check--row"><input type="checkbox" name="scope" value="${escapeHtml(scope.name)}" checked>
  <span><strong>${escapeHtml(scope.name)}</strong><span class="hk-row-desc">${escapeHtml(scope.description)}</span></span></label>`,
    )
    .join('\n');
  return page(
    `연결 승인 · ${serviceName}`,
    `<div class="hk-panel__header"><h1 class="hk-panel__title">${escapeHtml(who ?? '')}의 연결 요청</h1></div>
<p class="hk-panel__desc">승인하면 이 앱이 ${escapeHtml(serviceName)}에 MCP로 접속합니다. 돌아갈 곳: <strong>${escapeHtml(request.redirectLabel)}</strong></p>
${request.clientIdHost ? `<p class="hk-panel__desc">앱 정보를 올린 곳: <strong>${escapeHtml(request.clientIdHost)}</strong></p>` : ''}
${request.platform === 'muse' ? `<p class="hk-panel__desc">Meta Muse는 알림을 받지 못합니다. 허용한 뒤 Muse에게 이렇게 말하세요: 「${escapeHtml(pollRequest(serviceName))}」</p>` : ''}
${request.clientName && request.clientName !== who ? `<p class="hk-text-muted hk-text-caption">앱이 밝힌 이름: ${escapeHtml(request.clientName)}${request.clientIdHost ? '' : ' (확인되지 않은 정보)'}</p>` : ''}
<form method="post" action="/oauth/consent" class="hk-stack">
  <input type="hidden" name="request" value="${escapeHtml(request.id)}">
  <fieldset class="hk-fieldset hk-stack"><legend class="hk-label">허용할 권한</legend>
${scopes}
  </fieldset>
  <div class="hk-actions">
    <button class="hk-btn" type="submit" name="decision" value="deny">거절</button>
    <button class="hk-btn hk-btn--primary" type="submit" name="decision" value="approve">승인</button>
  </div>
</form>`,
  );
}

export function messagePage(serviceName: string, title: string, text: string): string {
  return page(
    serviceName,
    `<div class="hk-panel__header"><h1 class="hk-panel__title">${escapeHtml(title)}</h1></div>
<p class="hk-panel__desc">${escapeHtml(text)}</p>`,
  );
}
