# 로드맵

[English](roadmap.md) · **한국어**

세 서비스(kongroo-dot, hkwallet, 등용문)에 같은 기능이 따로 구현되어 있습니다. 공통 부분을 순서대로 이 패키지로 옮깁니다.

| 단계 | 내용 | 상태 |
| --- | --- | --- |
| 1 | 웹훅 전송, SSRF 방어, 재시도 판단, Grok·Standard Webhooks 서명, 공급자, MCP events | 0.1 완료 |
| 2 | OAuth 2.1 인가 서버(`hkaimcp/oauth`), SQLite 저장소, 주소별 횟수 제한(0.2.1), `offline_access`(0.3) | 완료 |
| 3 | 서비스 템플릿 | 완료 |
| 4 | 알림 엔진(`hkaimcp/notify`)과 MCP 도구(`hkaimcp/mcp`), 설정 화면용 기능(0.4) | 완료 |
| 5 | 등용문: OAuth·알림을 hkaimcp 0.4로 교체, 도구 이름 통일 | 완료 |
| 6 | hkwallet: OAuth 횟수 제한([PR #1](https://github.com/hkyo-lab/hkwallet/pull/1)), 알림 엔진을 `hkaimcp/notify` 0.6으로 교체([PR #2](https://github.com/hkyo-lab/hkwallet/pull/2)) | 완료 |
| 7 | kongroo-dot: 웹훅 전송·서명([PR #55](https://github.com/hkyo-lab/kongroo-dot/pull/55)), OAuth 서버를 hkaimcp 0.5로 교체([PR #56](https://github.com/hkyo-lab/kongroo-dot/pull/56)) | 완료 |
| 8 | 적합성 검사 `hkaimcp check`(0.7) | 완료 |
| 9 | OAuth Client ID Metadata Documents(0.8), Meta Muse 알아보기 | 완료 |
| 10 | PostgreSQL 저장소(0.9), 저장소 계약 시험, Meta Muse 정기 확인 도우미(`onPoll`, `pollRequest`) | 완료 |
| 11 | 세 서비스에 Muse 안내·CIMD 적용(kongroo-dot, hkwallet, 등용문) | 완료 |
| 12 | 안 읽은 알림을 연결마다 따로(0.10, 0.10.1), 받을 이벤트 저장(0.11): 한 앱이 읽어도 다른 앱 몫은 남고, Muse의 `markRead: false`로 같은 알림이 되풀이되지 않음. hkwallet·등용문 적용(콩그루닷은 봇마다 따로라 해당 없음) | 완료 |
| 13 | 여러 프로세스에서 알림 보내기(`claimDue`), 영어 문서, 공개 API 고정(1.0, [STABILITY.ko.md](../STABILITY.ko.md)) | 완료(1.0.0) |

Python 등 다른 언어로 만든 서비스도 `hkaimcp check`로 같은 동작을 확인할 수 있습니다. 표준 스택은 [stack.ko.md](stack.ko.md)입니다.

## 서비스 적용 메모

- **hkwallet 알림 엔진**(0.6): 장부 훑기·종류별 규칙은 서비스에 두고, 받는 곳·전송 큐·재시도·구독은 라이브러리로.
  웹훅에는 id만 싣는 본문은 `format`, 꺼 둔 종류는 `accept`, 중복 방지는 `emit(…, { dedupe })`, 활동 기록은 `onDelivery`.
  표는 `notify.db`에 두고 예전 표는 처음 한 번 옮깁니다(중복 방지 키·읽음 표시·보내는 중인 건 포함).
- **kongroo-dot OAuth**(0.5): `tokenFormats`로 기존 `ko_`·`kr_`·`kc_` 토큰을 그대로 받고, Oracle 저장소(`OAuthStore`)로
  MCP SDK 라우터가 저장한 클라이언트·연결을 그대로 씁니다. 연결된 봇은 다시 연결하지 않아도 됩니다.

## 공급자 메모

- **Grok Bot**: Cursor 에이전트 플랫폼에서 돌아서 OAuth redirect가 `cursor.com`으로 옵니다(`detectClient`).
  키를 바꿀 때는 새 키를 "교체 대기"로 두고, 테스트 웹훅이 2xx를 받으면 적용합니다. 그 전까지는 옛 루틴으로 보냅니다.
  Grok은 같은 URL의 키를 먼저 바꾸므로, 교체 대기 중의 401·403은 실패로 치지 않습니다. (템플릿의 `prepare_grok_webhook`)
- **OpenAI dots**: 구독은 7일 안에 다시 해야 유지됩니다. 키가 바뀌면 5분 동안 옛 키로도 함께 서명합니다(`previousSecret`).
- **Meta Muse**(2026-12-11, Muse에게 직접 물어 확인): 커스텀 커넥터는 OAuth 동적 등록(DCR)을 씁니다(client ID metadata document는 안 씀).
  MCP `instructions`는 읽지 않고, 도구 결과는 지시가 아니라 데이터로 다룹니다. 그래서 알림 설정 안내는 앱이 아니라 사람에게 보여야 합니다:
  사람이 Muse에게 "30분마다 `list_unread_activity`로 새 알림을 확인하고 알려 줘"라고 하면, 앱을 닫아도 도는 반복 작업(cron)이 생기고
  결과를 채팅과 푸시로 보냅니다. 밀어 넣기(웹훅, MCP events)는 없습니다. 한 번 호출에 45초가 넘으면 실패합니다.
  `readOnlyHint` 같은 표시와 상관없이 쓰기 도구는 실행 전에 사람에게 확인받습니다. (hkwallet이 이 방식)
  실제 연결(2026-12-11): DCR로 `Muse`라는 이름, 돌아가는 곳 `agent.meta.ai`로 등록합니다. MCP 호출은 Muse의 샌드박스에서
  Python urllib 기본 User-Agent로 나가서 Cloudflare Browser Integrity Check(오류 1010)에 막혔습니다. MCP 호스트만 그 검사에서 빼서 해결했습니다.
