# 로드맵

세 서비스(kongroo-dot, hkwallet, 등용문)에 같은 기능이 따로 구현되어 있습니다. 공통 부분을 순서대로 이 패키지로 옮깁니다.

| 단계 | 내용 | 상태 |
| --- | --- | --- |
| 1 | 웹훅 전송, SSRF 방어, 재시도 판단, Grok·Standard Webhooks 서명, 공급자, MCP events | 0.1 완료 |
| 2 | OAuth 2.1 인가 서버(`hkaimcp/oauth`), SQLite 저장소, 주소별 횟수 제한(0.2.1), `offline_access`(0.3) | 완료 |
| 3 | 서비스 템플릿 | 완료 |
| 4 | 알림 엔진(`hkaimcp/notify`)과 MCP 도구(`hkaimcp/mcp`), 설정 화면용 기능(0.4) | 완료 |
| 5 | 등용문: OAuth·알림을 hkaimcp 0.4로 교체, 도구 이름 통일 | 완료 |
| 6 | hkwallet: 0.4로 올리고 OAuth 횟수 제한 ([PR #1](https://github.com/hkyo-lab/hkwallet/pull/1)). 알림 엔진 교체는 아래 메모 | 진행 중 |
| 7 | kongroo-dot: Oracle용 `OAuthStore`·`NotifyStore`, Express에서 `oauth.handle` 연결 | 예정 |
| 8 | 적합성 검사 CLI, OAuth Client ID Metadata Documents, PostgreSQL 저장소 | 예정 |

Python 서비스는 7단계의 적합성 검사로 같은 동작을 확인할 수 있습니다. 표준 스택은 [stack.md](stack.md)입니다.

## 서비스 적용 메모

- **hkwallet 알림 엔진**: `notify.ts`에 hkwallet만의 기능이 있습니다. 중복 방지(같은 달 예산 알림 한 번), 규칙(큰 지출 기준),
  장부 훑기, 금융 정보를 웹훅 본문에 넣지 않는 id-only 본문과 `get_notification`. 옮기려면 라이브러리에 `emit`의 중복 방지 키가
  필요하고, 저장소 표 이름이 hkwallet의 예전 표와 겹치므로 OAuth처럼 별도 DB 파일을 씁니다. 운영 데이터 이전이 있어 따로 진행합니다.
- **kongroo-dot**: 도구 계약의 기준입니다. Oracle용 저장소 두 개와 기존 토큰 형식(`ko_`) 유지 여부를 정해야 하고,
  테스트는 Oracle 컨테이너로 돌립니다.

## 공급자 메모

- **Grok Bot**: Cursor 에이전트 플랫폼에서 돌아서 OAuth redirect가 `cursor.com`으로 옵니다(`detectClient`).
  키를 바꿀 때는 새 키를 "교체 대기"로 두고, 테스트 웹훅이 2xx를 받으면 적용합니다. 그 전까지는 옛 루틴으로 보냅니다.
  Grok은 같은 URL의 키를 먼저 바꾸므로, 교체 대기 중의 401·403은 실패로 치지 않습니다. (템플릿의 `prepare_grok_webhook`)
- **OpenAI dots**: 구독은 7일 안에 다시 해야 유지됩니다. 키가 바뀌면 5분 동안 옛 키로도 함께 서명합니다(`previousSecret`).
- **Meta Muse**: 밀어 넣기가 없습니다. 예약 작업이 `list_unread_activity` 같은 도구를 부르게 안내합니다.
