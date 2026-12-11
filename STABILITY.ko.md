# 안정성

[English](STABILITY.md) · **한국어**

1.0.0부터 hkaimcp는 [유의적 버전](https://semver.org/lang/ko/)을 따릅니다. 버전 번호가 무엇을 약속하는지 적습니다.

- **패치**(1.0.x): 고치기만 합니다. 쓰고 있던 것은 바뀌지 않습니다.
- **마이너**(1.x.0): 기존 코드·데이터·연결된 에이전트를 깨지 않는 새 기능.
- **메이저**(2.0.0): 아래 약속을 깨는 변경. `CHANGELOG.md`에 할 일과 함께 적습니다.

없앨 것은 먼저 마이너 릴리스에서 폐기 예정으로 표시하고(문서, 타입, `CHANGELOG.md`) 다음 메이저까지 그대로 동작하게 둡니다.

## 지키는 것

**라이브러리 API.** `package.json`의 진입점(`hkaimcp`, `hkaimcp/oauth`, `hkaimcp/notify`, `hkaimcp/mcp`, `hkaimcp/webhooks`,
`hkaimcp/signing`, `hkaimcp/providers`, `hkaimcp/events`, `hkaimcp/postgres`, `hkaimcp/check`)에서 내보내는 모든 것: 이름,
문서에 적힌 옵션과 기본값, 돌려주는 모양, 오류 코드(`HkaimcpError.code`). 새 옵션과 새 export는 마이너에서 생길 수 있습니다.

**저장소 인터페이스**(`OAuthStore`, `NotifyStore`). 마이너 릴리스는 **선택** 메서드만 더할 수 있고, 그 메서드가 없는
저장소로도 계속 동작합니다(지금의 `findCode`, `getReadPosition`, `getReader`, `claimDue`처럼). 메서드를 필수로 바꾸거나 기존
메서드가 할 일을 바꾸는 것은 메이저입니다. 저장소가 할 일의 기준은 `test/store-contract.test.ts`입니다.

**저장된 데이터.** SQLite·PostgreSQL 저장소가 만드는 표(`oauth_*`, `notify_*`). 새 버전은 열 때 스스로 표를 올리고
(SQLite 알림 저장소가 `dedupe`를 더한 것처럼), 마이너에서 손으로 옮길 일은 없습니다. 올린 뒤 예전 버전으로 되돌리는 것은
지원하지 않습니다.

**에이전트와 다른 서비스가 보는 것.** 메이저 안에서는 맞지 않게 바뀌지 않아서, 서비스를 올려도 이미 연결된 에이전트가
그대로 동작합니다.

- OAuth 서버의 주소와 동작: `/.well-known/oauth-protected-resource…`, `/.well-known/oauth-authorization-server`, `/register`,
  `/authorize`, `/token`, `/revoke`, 메타데이터 항목, OAuth 오류 코드, 토큰 형식(`tokenPrefix`, `tokenFormats`), PKCE S256,
  refresh 회전.
- `registerNotificationTools`의 MCP 알림 도구: 이름(`get_notification_webhook`, `set_notification_webhook`,
  `test_notification_webhook`, `remove_notification_webhook`, `prepare_grok_webhook`, `list_notification_webhook_failures`,
  `retry_notification_webhook_delivery`, `list_unread_activity`, `set_unread_activity_events`), 인자, 결과 항목,
  그리고 `events/list`, `events/subscribe`, `events/unsubscribe`. 선택 인자, 결과 항목, 새 도구는 마이너에서 생길 수 있습니다.
- 웹훅 형식: 공급자별 요청 본문과 헤더, Grok 서명(`X-Grokbot-Signature`), Standard Webhooks 서명, MCP events 확인 요청.
- `hkaimcp check`: 플래그, 종료 코드(0, 1, 2), JSON 보고서 모양, 검사 id(전체 목록은 [영어판](STABILITY.md#covered)).
  새 검사는 마이너에서 `should`로만 더하고, 새 `must` 검사는 메이저입니다.

**런타임.** Node.js 22.13 이상. Node.js 버전 지원을 끊는 것은 메이저입니다(Node.js 자체가 지원을 끝낸 버전은 예외).

## 지키지 않는 것

- 진입점에서 내보내지 않는 것(경로로 가져오는 `dist/` 파일, 내부 함수).
- 사람이 읽는 글: `error_description`과 로그, `hkaimcp check` 보고서의 제목과 설명, `NOTIFICATION_INSTRUCTIONS`와
  `pollRequest`의 문구. 글이 아니라 코드와 id로 판단하세요.
- 템플릿(`template/`). 복사해서 내 것으로 쓰는 시작점이라 자유롭게 바뀝니다.
- 보안 수정. 그대로 두면 사용자가 위험해지는 동작은 패치나 마이너에서 바꿀 수 있고, `CHANGELOG.md`에 그렇다고 적습니다.

## 올리기

새 버전을 GitHub Release 주소로 설치하고(npm에는 없습니다), 사이 버전들의 `CHANGELOG.md`를 읽고, 테스트와 `hkaimcp check`를
올린 서비스에 돌려 보세요.
