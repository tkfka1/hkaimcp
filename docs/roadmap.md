# 로드맵

세 서비스(kongroo-dot, hkwallet, 등용문)에 같은 기능이 따로 구현되어 있습니다. 공통 부분을 순서대로 이 패키지로 옮깁니다.

| 단계 | 내용                                                                                                             | 상태          |
| ---- | ---------------------------------------------------------------------------------------------------------------- | ------------- |
| 1    | 웹훅 전송, SSRF 방어, 재시도 판단, Grok·Standard Webhooks 서명, 공급자, MCP events                               | 0.1 완료      |
| 2    | OAuth 2.1 인가 서버(`hkaimcp/oauth`): 메타데이터, DCR, PKCE, refresh 회전, 폐기, SQLite 저장소                   | 0.2 완료      |
| 3    | 서비스 템플릿: Hono + MCP + OAuth 승인 화면 + 알림(Grok·Paseo·Discord·dots·Muse) + hkaiservice 화면 + Dockerfile | 0.2 완료      |
| 4    | 각 서비스에 적용: 등용문 → donot → hkwallet(TS 이전) → kongroo-dot                                               | 서비스별 진행 |
| 5    | 템플릿의 알림 도구를 라이브러리로 (`registerNotificationTools(server, …)`)                                       | 예정          |
| 6    | OAuth Client ID Metadata Documents (MCP 2025-11-25), PostgreSQL 저장소                                           | 예정          |
| 7    | 적합성 검사 CLI: `npx hkaimcp check https://my-mcp/mcp` (401, 메타데이터, 등록, PKCE, scope, 웹훅 서명)          | 예정          |

Python 서비스는 7단계의 적합성 검사로 같은 동작을 확인할 수 있습니다. 표준 스택은 [stack.md](stack.md)입니다.

## 공급자 메모

- **Grok Bot**: Cursor 에이전트 플랫폼에서 돌아서 OAuth redirect가 `cursor.com`으로 옵니다(`detectClient`).
  키를 바꿀 때는 새 키를 "교체 대기"로 두고, 테스트 웹훅이 2xx를 받으면 적용합니다. 그 전까지는 옛 루틴으로 보냅니다.
  Grok은 같은 URL의 키를 먼저 바꾸므로, 교체 대기 중의 401·403은 실패로 치지 않습니다. (템플릿의 `prepare_grok_webhook`)
- **OpenAI dots**: 구독은 7일 안에 다시 해야 유지됩니다. 키가 바뀌면 5분 동안 옛 키로도 함께 서명합니다(`previousSecret`).
- **Meta Muse**: 밀어 넣기가 없습니다. 예약 작업이 `list_unread_activity` 같은 도구를 부르게 안내합니다.
