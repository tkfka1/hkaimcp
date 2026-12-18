# hkaimcp

[English](README.md) · **한국어**

내 MCP 서비스를 **Grok Bot, Paseo Hub, OpenAI dots, Meta Muse**와 웹훅에 연결하는 도구 모음입니다.
**MCP용 OAuth 2.1 인가 서버**, 서명된 알림 전송, SSRF 방어, MCP events(`events/subscribe`)를 한곳에 모았습니다.

바로 돌아가는 서비스로 시작하려면 템플릿을 쓰세요: `npx degit tkfka1/hkaimcp/template my-service`

[kongroo-dot](https://kongroo-dot.hkyo.kr), hkwallet, [등용문](https://github.com/tkfka1/deungyongmun)이
각자 만들던 연결 코드를 떼어 낸 것입니다. 서명은 kongroo-dot의 실제 구현과 바이트 단위로 같은지 테스트합니다(hkwallet은 이제 이 패키지를 씁니다).

- **런타임 의존성 없음.** Node.js 22.13 이상의 `node:crypto`, `node:net`, `node:http(s)`만 씁니다.
- **MCP SDK를 감싸지 않습니다.** 공식 `@modelcontextprotocol/sdk`는 그대로 쓰고, 필요한 함수만 가져다 붙입니다.
- **HTTP 프레임워크와 무관합니다.** Hono, Express, 직접 만든 서버 어디서나 씁니다.

## 설치

GitHub Release에서 받습니다(npm 계정 불필요).

```sh
npm i https://github.com/tkfka1/hkaimcp/releases/download/v1.1.0/hkaimcp-1.1.0.tgz
```

새 버전은 [Releases](https://github.com/tkfka1/hkaimcp/releases)에서 주소의 버전만 바꿔 받습니다.

## 공급자

| 공급자                                                                | `id`         | 방식       | 비밀 키를 만드는 쪽                                                | 서명                                                             |
| --------------------------------------------------------------------- | ------------ | ---------- | ------------------------------------------------------------------ | ---------------------------------------------------------------- |
| [Grok Bot](https://docs.grok.com/grok-bot/routine-triggers)           | `grok`       | 웹훅       | 서비스 (`generateSecret`) → 봇이 루틴의 `set_sender_secret`에 저장 | `X-Grokbot-Signature: t=<초>,v1=<hex>`                           |
| [Paseo Hub](https://paseo.sh/docs/hub/triggers/webhooks)              | `paseo`      | 웹훅       | Hub가 발급                                                         | `Authorization: Bearer <키>`                                     |
| Bearer 웹훅                                                           | `bearer`     | 웹훅       | 받는 쪽                                                            | `Authorization: Bearer <키>`                                     |
| Discord                                                               | `discord`    | 웹훅       | 받는 쪽 (URL이 곧 키)                                              | 없음                                                             |
| [OpenAI dots](https://developers.openai.com/plugins/build/mcp-events) | `mcp-events` | MCP events | 클라이언트가 `events/subscribe`로 전달                             | [Standard Webhooks](https://www.standardwebhooks.com) (`whsec_`) |
| Meta Muse                                                             | `muse`       | 폴링       | —                                                                  | 커스텀 커넥터의 예약 작업이 MCP 도구를 부름                      |

## 사용법

### OAuth 2.1 (Grok Bot, ChatGPT, Muse, Claude가 MCP 주소만으로 연결)

MCP 인증 규격을 따르는 인가 서버입니다. RFC 9728 리소스 메타데이터, RFC 8414 서버 메타데이터, RFC 7591 동적 등록,
PKCE(S256만), RFC 8707 resource, refresh token 회전, RFC 7009 폐기. Web 표준 `Request`→`Response`라 Hono, Express,
`node:http` 어디서나 씁니다. 공식 MCP SDK의 OAuth 클라이언트로 처음부터 끝까지 테스트합니다.

```ts
import { createOAuthServer, sqliteStore } from 'hkaimcp/oauth';

const oauth = createOAuthServer({
  issuer: 'https://notes.example.com',
  resource: 'https://notes.example.com/mcp',
  consentUrl: 'https://notes.example.com/oauth/consent', // 내 승인 화면
  scopes: { read: '메모를 읽습니다', write: '메모를 바꿉니다' },
  store: sqliteStore(db), // node:sqlite. 다른 DB는 OAuthStore를 구현
});

// 1. OAuth 경로(/.well-known/*, /register, /authorize, /token, /revoke)
//    clientAddress(접속 IP)를 주면 IP별 횟수 제한이 걸립니다(MCP SDK 기본값과 같음).
app.use('*', async (c, next) => (await oauth.handle(c.req.raw, { clientAddress })) ?? next());

// 2. MCP: 토큰 확인, 없으면 클라이언트가 OAuth를 시작하도록 401
const access = await oauth.authenticate(request.headers.get('authorization'));
if (!access) return oauth.unauthorized();
access.scopes; // ['read'] 등. 권한 밖 도구는 등록하지 않으면 보이지 않습니다

// 3. 승인 화면 (로그인한 사람만, 같은 Origin POST만)
const view = await oauth.pending(requestId); // 앱 이름, 돌아갈 곳, 요청한 권한, Grok Bot 여부
const redirectTo = await oauth.approve(requestId, { subject: userId, scopes: ['read'] }); // 또는 oauth.deny(requestId)
```

- 토큰, 코드, client secret은 SHA-256 해시로만 저장합니다. 접두사(`hkm_at_…`)는 `tokenPrefix`로 바꿉니다.
- redirect URI는 HTTPS, 루프백 HTTP(CLI), 앱 스킴(`cursor://`)만 받고 내 origin은 막습니다.
- 코드 재사용, 다른 클라이언트의 코드·refresh token, 동시 refresh 중 하나만 성공 — 모두 테스트로 확인합니다.
- 승인 화면에 CSP `form-action`을 걸지 마세요. 브라우저가 승인 뒤 에이전트로 가는 redirect에도 적용해 막습니다.
- `oauth.grants(subject)`, `oauth.revokeGrant(subject, id)`로 연결된 앱을 보여 주고 끊습니다.
- 이미 운영 중인 OAuth를 옮길 때: `tokenFormats`로 기존 토큰 형식(`ko_` 등)을 유지하고, 기존 표를 읽는 `OAuthStore`를 만들면
  연결된 클라이언트가 끊기지 않습니다. `authMethods`로 받을 클라이언트 인증 방식을 제한합니다.
- `offline_access`를 요청해도 받습니다. 권한 목록에는 나오지 않고 grant에만 남습니다.
- `extraResources`: 같은 주소에서 MCP 엔드포인트를 여러 개 둡니다(사용자나 연결한 사이트마다 하나씩, 예: `/kongroo/mcp`). 있는 주소면
  `{ name }`을 돌려주세요. 토큰은 승인한 엔드포인트에서만 통합니다. `authenticate(header, endpoint)`와 `unauthorized(invalid, endpoint)`에
  요청받은 엔드포인트를 넘기세요.
- `clientIdMetadataDocuments: true`: client_id가 HTTPS 주소인 클라이언트(OAuth Client ID Metadata Documents, MCP 2025-11-25)는
  등록 없이 그 주소의 JSON으로 확인합니다. 공개 주소만, 5 KB까지, `Cache-Control`대로(5분~하루) 저장소에 보관합니다.
  `client_id`가 자기 주소와 같아야 하고, secret은 받지 않으며, redirect는 문서에 적힌 것만 씁니다.
  승인 화면에는 `view.clientIdHost`(문서를 올린 곳)를 보여 주세요. 저장소의 client id 칸이 URL을 받아야 합니다.
  문서 예: [docs/examples/client-metadata.json](https://github.com/tkfka1/hkaimcp/blob/main/docs/examples/client-metadata.json).
- `view.platform`: 돌아갈 주소나 client_id 도메인으로 알아본 플랫폼(`grok`: cursor.com, `muse`: muse.ai·meta.ai·meta.com).
  앱이 밝힌 이름은 쓰지 않습니다.
- 횟수 제한: 등록 시간당 20회, authorize 15분당 100회, token·revoke 15분당 50회(IP별). 넘으면 `429`와 `Retry-After`.
  `rateLimits`로 바꾸거나 `false`로 끕니다. 메모리에 세므로 프로세스마다 따로이고 재시작하면 초기화됩니다.

### 알림 (`hkaimcp/notify`, `hkaimcp/mcp`)

소유자(봇, 프로필, 사용자)별 알림 엔진입니다. 전송 큐와 재시도, Grok 루틴 키 교체, Paseo·Bearer·Discord, dots 구독,
소유자가 관리하는 서명 웹훅, 폴링용 안 읽은 활동(Muse)을 한곳에서 처리합니다.

```ts
import { createNotifier, sqliteNotifyStore } from 'hkaimcp/notify';
import { NOTIFICATION_INSTRUCTIONS, registerNotificationTools } from 'hkaimcp/mcp';

const notifier = createNotifier({ store: sqliteNotifyStore(db), events: EVENTS, serviceName: '내 서비스' });
notifier.start(); // 2초마다 보낼 것을 보냄

// 일이 생기면 (owner = 봇 id, 프로필 id 등)
await notifier.emit(owner, 'note.created', { noteId }, '새 메모');

// MCP 서버를 만들 때: kongroo-dot·hkwallet과 같은 이름의 도구 8개 + events/list|subscribe|unsubscribe
registerNotificationTools(server, notifier, { owner, subscriber: `grant:${grantId}`, write: scopes.includes('write') });
```

- 도구 이름은 Grok 봇 루틴이 이미 쓰는 것과 같습니다: `get/set/test/remove_notification_webhook`, `prepare_grok_webhook`,
  `list_notification_webhook_failures`, `retry_notification_webhook_delivery`, `list_unread_activity`.
- 화면용: `status`, `addWebhook`(공급자를 골라 여러 개; 기본은 서명 웹훅)·`updateWebhook`(서명 키 교체 시 5분 동안 두 키로 서명),
  `configure`(이름, 일시중지, 서비스용 `meta`), `deliveries`(테스트도 기록에 남음), `failures`, `retry`. 소유자당 대상은 기본 20개까지.
- 소유자끼리 섞이지 않습니다. 다른 소유자의 대상·실패 건은 찾을 수 없다고 답합니다.
- 키나 연결을 끊을 때 `removeSubscriber(owner, subscriber)`, 소유자를 지울 때 `removeOwner(owner)`.
- 저장소는 `sqliteNotifyStore`(node:sqlite, 서비스 트랜잭션 안에서도 동작)나 `memoryNotifyStore`. 다른 DB는 `NotifyStore`를 구현합니다.

### 웹훅 한 건 보내기 (직접 다룰 때)

```ts
import { grok, postWebhook, deliveryOutcome, retryDelay } from 'hkaimcp';

// 연결할 때 한 번: 키를 만들어 저장하고, 봇에게 넘깁니다.
const secret = grok.generateSecret!();

// 알림마다
const { body, headers } = grok.request({ id: 'grok:bot_1', secret }, { id: eventId, payload: { id: eventId, type: 'dm' } });
let status = 0;
try {
  status = (await postWebhook(routineUrl, body, headers)).status;
} catch {
  // 주소가 막혔거나(blocked_address), 시간이 초과됐거나(timeout), 네트워크 오류
}
const outcome = deliveryOutcome(status, attempts); // 'delivered' | 'retry' | 'failed'
if (outcome === 'retry') scheduleAt(Date.now() + retryDelay(attempts));
```

`postWebhook`은 다음을 막습니다.

- `public` 정책(기본): HTTPS, 포트 없는 공개 호스트명만 받습니다. DNS 응답 중 **하나라도** 사설·루프백·링크 로컬·클라우드 메타데이터 주소면 거절합니다.
- 확인한 IP로만 연결해서 확인과 연결 사이에 DNS가 바뀌어도(DNS rebinding) 안전합니다.
- 8초 제한시간, 응답 4KB 상한.
- 내 컴퓨터에서 도는 앱은 `{ policy: 'local' }`을 씁니다. 사설망 주소와 사설망 안의 HTTP를 허용하고, 루프백과 메타데이터는 계속 막습니다.

### MCP events (OpenAI dots)

```ts
import { listEvents, parseSubscribeParams, subscriptionId, verifyCallback, refreshBefore, mcpEvents, VERIFICATION_FAILED } from 'hkaimcp';

const events = [{ name: 'dm.created', description: 'A DM was sent to this bot.', payloadSchema: { type: 'object' } }];

// events/list
listEvents(events);

// events/subscribe
const sub = parseSubscribeParams(params, { names: events.map((e) => e.name) });
const id = subscriptionId(botId, sub.url, sub.name);
await verifyCallback({ id, url: sub.url, secret: sub.secret }); // 실패하면 JSON-RPC VERIFICATION_FAILED(-32015)로 돌려줍니다
save({ id, url: sub.url, secret: sub.secret, expiresAt: refreshBefore(sub.ttlMs) });

// 이벤트가 생기면
const { body, headers } = mcpEvents.request({ id, secret }, { id: eventId, payload });
```

### 받는 쪽 검증

```ts
import { verifyGrokWebhook, verifyStandardWebhook } from 'hkaimcp/signing';

verifyGrokWebhook(req.headers['x-grokbot-signature'], rawBody, secret);
verifyStandardWebhook({ headers: req.headers, body: rawBody, secret: 'whsec_...' });
```

### PostgreSQL (`hkaimcp/postgres`)

`sqliteStore`·`sqliteNotifyStore` 대신 PostgreSQL에 둡니다. 드라이버는 들어 있지 않고, node-postgres의 `query(text, values)`가 있는
것이면 됩니다(`pg.Pool` 권장: 트랜잭션에 `connect()`를 씁니다).

```ts
import pg from 'pg';
import { postgresNotifyStore, postgresStore } from 'hkaimcp/postgres';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const oauth = createOAuthServer({ ..., store: postgresStore(pool) });
const notifier = createNotifier({ ..., store: postgresNotifyStore(pool) });
```

- 표(`oauth_*`, `notify_*`)는 처음 쓸 때 만듭니다. 여러 프로세스가 함께 시작해도 되게 advisory lock 안에서 만듭니다.
- `{ schema: 'mcp' }`로 다른 스키마에 둘 수 있습니다.
- 승인, 코드 사용, refresh 회전, 재시도는 한 문장의 조건부 UPDATE/DELETE라 동시에 와도 하나만 됩니다.
- 알림 보내기(`deliverDue`, `start`)를 여러 프로세스에서 돌려도 됩니다. 저장소가 보낼 건을 하나씩 선점(`claimDue`, `FOR UPDATE SKIP LOCKED`)해서
  한 곳만 보냅니다. 보내다 멈춘 건은 60초(`leaseMs`) 뒤 다시 보냅니다(최소 한 번 전달).
- 메모리·SQLite·PostgreSQL 저장소가 같은 규칙을 지키는지 `test/store-contract.test.ts`로 확인합니다. 직접 만든 저장소도 같은 시험을 돌릴 수 있습니다.

### Meta Muse (웹훅 없는 앱)

Muse는 MCP `instructions`를 읽지 않고 도구 결과를 지시로 받지 않습니다. 정기 확인은 사람이 Muse에게 부탁해야 생깁니다.

- `pollRequest('내 서비스')` → `30분마다 내 서비스 커넥터의 list_unread_activity로 새 알림을 확인하고, 있으면 알려 줘`.
  승인 화면과 연결 화면에 보여 주세요(`view.platform === 'muse'`).
- `registerNotificationTools(server, notifier, { ..., onPoll })`: 그 연결이 `list_unread_activity`를 부를 때마다 불립니다.
  시각을 남겨 두면 "정기 확인 · 10분 전"처럼 실제로 확인하는지 보여 줄 수 있습니다.
- 안 읽은 알림은 **연결마다 따로** 셉니다(0.10). `list_unread_activity`는 그 연결(`subscriber`)이 어디까지 받았는지 기억해
  같은 알림을 두 번 주지 않고, 다른 앱이 먼저 읽어도 이 연결 몫은 그대로 남습니다. Muse는 `markRead: false`로 부르는데,
  그래도 자리는 옮깁니다(`markRead`는 주인 전체의 읽음 표시만 정합니다). 처음 부르는 연결은 하루 전부터 받습니다.
- `types`로 받을 이벤트 이름을 고르고, 서비스는 `unreadFilter`로 더 거릅니다(예: 그 앱이 연결됐다는 알림 빼기).
  코드에서는 `notifier.unread(owner, { reader, types, filter, since })`.
- 받을 이벤트는 연결마다 **저장**할 수 있습니다(0.11): `configureReader(owner, reader, { events, meta })` 또는 앱이 부르는
  `set_unread_activity_events`. 매번 인자로 넘기지 않아도 되고, 서비스는 `meta`에 자기 조건(예: 자동매매 프로필)을 둡니다.
  연결을 끊으면 `removeReader`로 지우세요.
- 안 읽은 알림은 읽을 때까지 남아 있어, 확인 사이에 생긴 알림도 놓치지 않습니다.
- Cloudflare 뒤에 둔다면: Muse의 MCP 호출은 Python urllib 기본 User-Agent로 나가는데, Cloudflare의 Browser Integrity
  Check가 이를 막습니다(403, 오류 1010). 로그인(OAuth)은 되는데 `initialize`부터 403이면 이것입니다. MCP 호스트를
  Browser Integrity Check에서 빼세요(WAF 사용자 규칙 `skip` → `bic`). `/mcp`는 어차피 OAuth 토큰이 있어야 쓸 수 있습니다.

### 서비스 점검 (`hkaimcp check`)

돌고 있는 MCP 서비스가 Claude, ChatGPT(dots), Grok Bot, Codex 같은 클라이언트가 기대하는 대로 답하는지 봅니다.
어떤 언어로 만든 서비스든 주소만 있으면 됩니다.

```sh
npx -y --package https://github.com/tkfka1/hkaimcp/releases/download/v1.1.0/hkaimcp-1.1.0.tgz \
  hkaimcp check https://내-서비스/mcp
```

- 기본: 토큰 없는 요청의 401과 `WWW-Authenticate`, 보호 리소스·인가 서버 메타데이터(RFC 9728, 8414), PKCE S256,
  잘못된 토큰·코드에 대한 오류, 등록되지 않은 redirect로 보내지 않는지. 읽기와 거절될 요청만 보냅니다.
- `HKAIMCP_TOKEN=<토큰이나 키>`: MCP로 연결해 `initialize`, 도구 목록(이름 규칙, 스키마, `readOnlyHint`), `events/list`까지 봅니다.
- `--register`: 클라이언트를 실제로 등록해 redirect 검사와 PKCE 필수 여부를 봅니다(등록 기록이 남습니다).
- `--json`으로 결과를 JSON으로, `--strict`면 should 실패도 종료 코드 1입니다. 기본은 must 실패만 1입니다.
- OAuth 없이 키만 받는 서비스(Codex, Claude Code용)는 OAuth 검사를 건너뛰고 `oauth-offered`(should) 하나만 실패로 표시합니다.

코드에서는 `checkService(url, { token, register })`(`hkaimcp/check`)로 같은 검사를 돌립니다.

## 하위 경로

| 경로                | 내용                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------- |
| `hkaimcp/webhooks`  | `postWebhook`, `parseCallbackUrl`, `isAllowedAddress`, `deliveryOutcome`, `retryDelay` |
| `hkaimcp/signing`   | Grok 서명, Standard Webhooks 서명·검증, 키 만들기                                      |
| `hkaimcp/providers` | 공급자 정의, `getProvider`, `detectClient`(OAuth redirect로 Grok Bot 판별)             |
| `hkaimcp/events`    | MCP events 서버 쪽 도우미                                                              |
| `hkaimcp/postgres`  | `postgresStore`, `postgresNotifyStore`: PostgreSQL 저장소(드라이버 없음, `pg.Pool` 등을 넘김)                  |
| `hkaimcp/check`     | `checkService`, `formatReport`: 돌고 있는 MCP 서비스 점검(`hkaimcp check` 명령)           |

오류는 모두 `HkaimcpError`이고 `code`로 구분합니다: `invalid_url`, `insecure_url`, `blocked_address`, `unresolvable`,
`invalid_secret`, `response_too_large`, `challenge_failed`, `timeout`.

## 앞으로

[로드맵](https://github.com/tkfka1/hkaimcp/blob/main/docs/roadmap.md)

## 개발

저장소 루트에서:

```sh
npm ci
npm run check   # lint, build, typecheck, test (라이브러리 + 템플릿)
```

`test/compat.test.ts`는 `HKAIMCP_KONGROO`에 kongroo-dot 체크아웃 경로를 주면 그 구현과 서명을 비교합니다
없으면 건너뜁니다.

## 라이선스

MIT
