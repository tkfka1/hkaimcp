# MCP 서비스 템플릿

[English](README.md) · **한국어**

AI 에이전트가 MCP로 쓰는 서비스를 바로 시작하는 템플릿입니다. [hkaimcp](https://github.com/tkfka1/hkaimcp)와
[hkaiservice](https://github.com/tkfka1/hkaiservice)로 만들었습니다.

```sh
npx degit tkfka1/hkaimcp/template my-service
cd my-service
npm install
cp .env.example .env   # OWNER_PASSWORD를 바꾸세요
npm run dev            # http://localhost:8787
```

## 들어 있는 것

| | |
| --- | --- |
| **MCP** | `/mcp` (Streamable HTTP, 세션 없음, JSON 응답). 공식 MCP SDK |
| **OAuth 2.1** | Grok Bot, ChatGPT(dots), Meta Muse, Claude가 MCP 주소만으로 연결합니다. 등록(DCR), PKCE, 승인 화면, 권한(read/write) 선택, refresh 회전, 연결 끊기 |
| **연결 키** | OAuth가 없는 도구(Codex CLI, Claude Code, Paseo)용 고정 Bearer 키 |
| **알림** | Grok Bot 루틴(서명 키 교체 포함), Paseo Hub·Bearer 웹훅, Discord, OpenAI dots(MCP events 구독), Meta Muse(예약 작업이 `list_unread_activity` 호출). 재시도, 실패 목록, 다시 보내기 |
| **보안** | SSRF 방어(사설망·메타데이터 차단, DNS 고정), 토큰은 해시로만 저장, 승인·쓰기 요청은 같은 Origin만, CSP, IP별 횟수 제한(로그인, OAuth 등록·토큰) |
| **보관** | 30일 지난 이벤트·전송 기록과 만료된 dots 구독은 매시간 지웁니다 |
| **화면** | hkaiservice 셸(왼쪽 메뉴, 다크 모드, 모바일). 빌드 없는 HTML + JS |
| **저장소** | `node:sqlite` 파일 하나 (`DATA_DIR/app.db`) |
| **실행** | `npm start` 하나. Node 24가 TypeScript를 바로 실행(빌드 없음) |

예시 기능은 **메모**입니다. `src/notes.ts`, `src/mcp.ts`의 메모 도구, 화면의 메모 탭을 내 서비스 기능으로 바꾸세요.

## 구조

```
src/
  main.ts     서버 시작, 알림 전송 루프
  app.ts      라우트: OAuth, /mcp, 로그인, 승인 화면, /api
  mcp.ts      MCP 도구 (권한별로 보이는 도구가 다름)
  notes.ts    예시 기능 — 바꿀 곳
  notify.ts   알림: 이벤트 기록, 전송 큐, Grok·Paseo·Discord·dots·Muse
  auth.ts     관리자 로그인, 연결 키
  pages.ts    로그인·승인 화면 HTML
  config.ts   환경 변수
  db.ts       SQLite 테이블
public/       웹 화면 (index.html, app.js)
test/         실제 서버 + 공식 MCP SDK 클라이언트로 하는 테스트
```

## 에이전트 연결

| 쓰는 곳 | 필요한 것 |
| --- | --- |
| Codex, Claude Code (내 컴퓨터) | 없음. `http://localhost:8787/mcp` 그대로 연결 |
| Grok Bot, ChatGPT(dots), Meta Muse (클라우드에서 접속) | 밖에서 닿는 HTTPS 주소 하나 |

| 클라이언트 | 방법 |
| --- | --- |
| Grok Bot | 커넥터에 `https://<내 주소>/mcp`를 추가하면 승인 화면이 열립니다. 알림은 봇이 `prepare_grok_webhook` → 루틴 `set_sender_secret` → `test_notification_webhook` 순서로 직접 설정합니다 |
| OpenAI dots (ChatGPT) | 플러그인에 MCP 주소를 추가하고 승인합니다. dot이 `events/subscribe`로 `note.created`를 구독합니다 |
| Meta Muse | 커스텀 커넥터에 MCP 주소를 등록합니다. Muse는 안내문을 읽지 않으니, 승인 화면에 나오는 문장(「30분마다 … list_unread_activity로 새 알림을 확인하고, 있으면 알려 줘」)을 Muse에게 보내 반복 작업을 만들게 합니다. 안 읽은 알림은 연결마다 따로 셉니다 |
| Paseo Hub | `webhook.received` 트리거를 만들고 URL과 키를 `set_notification_webhook`(또는 화면)에 넣습니다 |
| Codex CLI | 화면 **에이전트 연결 → 키 만들기** 후 `codex mcp add my-service --url <MCP 주소> --bearer-token-env-var MCP_KEY` |
| Claude Code | `claude mcp add --transport http my-service <MCP 주소> --header "Authorization: Bearer <키>"` |

## 환경 변수

| 이름 | 기본값 | 설명 |
| --- | --- | --- |
| `PUBLIC_URL` | `http://localhost:8787` | 사람과 에이전트가 쓰는 주소(origin). OAuth와 MCP 주소가 여기서 만들어집니다 |
| `OWNER_PASSWORD` | (필수, 12자 이상) | 웹 로그인과 연결 승인에 쓰는 비밀번호 |
| `PORT` | `8787` | |
| `DATA_DIR` | `./data` | SQLite 파일 위치 |
| `SERVICE_NAME` | `내 MCP 서비스` | 화면과 에이전트에게 보이는 이름 |
| `TRUST_PROXY` | `false` | 프록시 뒤에서 실행할 때만 `true` (접속 IP를 프록시 헤더에서 읽음) |
| `WEBHOOK_POLICY` | `public` | `public`: 공개 HTTPS 웹훅만. `local`: 사설망 주소도 허용 — 내 컴퓨터에서 돌릴 때 |

토큰 앞글자(`app_at_…`, `app_key_…`)는 `src/config.ts`의 `tokenPrefix`에서 서비스 이름으로 바꾸세요.

## 확인

```sh
npm run check   # lint, typecheck, test
```

테스트는 실제 HTTP 서버를 띄우고 공식 MCP SDK 클라이언트로 OAuth 연결(승인 화면 포함), 권한별 도구, 연결 키,
각 공급자의 서명된 웹훅, dots 구독 검증, 재시도와 실패 처리를 확인합니다.
