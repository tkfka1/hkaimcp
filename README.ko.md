# hkaimcp

[English](README.md) · **한국어**

MCP 서비스를 **Grok Bot, OpenAI dots, Meta Muse, Paseo Hub**, Codex, Claude Code에 연결하는 도구 모음과 서비스 템플릿입니다.

|                                        |                                                                                                                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`packages/hkaimcp`](packages/hkaimcp) | 라이브러리 ([Releases](https://github.com/tkfka1/hkaimcp/releases)의 tgz 주소로 설치). OAuth 2.1 인가 서버(Web 표준, 어느 프레임워크든), 서명된 웹훅 전송과 SSRF 방어, Grok·Standard Webhooks 서명, MCP events. 런타임 의존성 없음 |
| [`template`](template)                 | 바로 돌아가는 MCP 서비스. Hono + MCP SDK + hkaimcp + [hkaiservice](https://github.com/tkfka1/hkaiservice) 화면                                               |
| [`docs/stack.md`](docs/stack.md)       | 서비스 표준 스택                                                                                                                                                          |

```sh
npx degit tkfka1/hkaimcp/template my-service
```

kongroo-dot, hkwallet, 등용문이 각자 만들던 연결 코드를 모은 것입니다. 서명은 kongroo-dot 구현과 바이트 단위로 같은지,
OAuth는 공식 MCP SDK 클라이언트로 처음부터 끝까지 테스트합니다.

## 연결

| 쓰는 곳 | 필요한 것 |
| --- | --- |
| Codex, Claude Code (내 컴퓨터) | 없음. `http://localhost:8787/mcp` 그대로 연결 |
| Grok Bot, ChatGPT(dots), Meta Muse (클라우드에서 접속) | 밖에서 닿는 HTTPS 주소 하나 |

## 점검

돌고 있는 MCP 서비스가 클라이언트가 기대하는 대로 답하는지 봅니다. 어떤 언어로 만든 서비스든 됩니다.

```sh
npx -y --package https://github.com/tkfka1/hkaimcp/releases/download/v0.11.0/hkaimcp-0.11.0.tgz hkaimcp check https://내-서비스/mcp
HKAIMCP_TOKEN=<연결 키> npx -y --package https://github.com/tkfka1/hkaimcp/releases/download/v0.11.0/hkaimcp-0.11.0.tgz hkaimcp check http://localhost:8787/mcp --register
```

토큰을 주면 도구 목록까지, `--register`면 클라이언트 등록과 PKCE까지 봅니다. 자세한 항목은 [라이브러리 README](packages/hkaimcp/README.ko.md#서비스-점검-hkaimcp-check)에 있습니다.

## AI 에이전트에게 맡기기

Claude Code, Codex, Cursor 같은 코딩 에이전트에게 아래 문장을 그대로 붙여 넣고 `<...>`만 바꾸세요.
에이전트가 모르는 것(npm에 없다는 점, 템플릿 위치, 지켜야 할 부분)을 문장에 담아 두었습니다.
아래 문장은 Grok Build와 Claude Code에게 빈 상태에서 그대로 주어 시험했습니다. 둘 다 Release 주소로 설치했고,
지킬 부분(OAuth, 승인 화면, 알림)은 손대지 않았으며, 직접 돌린 `npm test`도 통과했습니다.

**새 서비스 만들기**

```text
tkfka1/hkaimcp 템플릿으로 <무엇을 하는> MCP 서비스를 만들어 줘.
- `npx degit tkfka1/hkaimcp/template <폴더 이름>`으로 시작하고, 복사된 AGENTS.md를 따라.
- 예시 기능인 메모(src/notes.ts, src/mcp.ts의 메모 도구, 화면의 메모 탭)를 <기능 설명>으로 바꿔.
- OAuth, 연결 키, 알림(Grok Bot·Paseo·Discord·OpenAI dots·Meta Muse)은 그대로 두고, 새 기능에서 생기는 일은 notifier.emit으로 알려.
- 테스트도 새 기능에 맞게 고치고, 끝나면 `npm run check`가 통과해야 해.
- 마지막으로 서버를 띄우고 화면에서 만든 연결 키로 `HKAIMCP_TOKEN=<키> npx -y --package https://github.com/tkfka1/hkaimcp/releases/download/v0.11.0/hkaimcp-0.11.0.tgz hkaimcp check http://localhost:8787/mcp --register`를 돌려 must 실패가 없어야 해.
```

**기존 서비스에 붙이기**

```text
이 서비스의 MCP 연결 부분을 hkaimcp로 바꿔 줘. 먼저 https://raw.githubusercontent.com/tkfka1/hkaimcp/main/llms.txt 를 읽어.
- hkaimcp는 npm에 없어. `npm i https://github.com/tkfka1/hkaimcp/releases/download/v0.11.0/hkaimcp-0.11.0.tgz`로 설치해.
- 직접 만든 OAuth, 웹훅 서명·전송, 내부 주소 차단 코드가 있으면 hkaimcp의 oauth, webhooks, providers, events로 바꿔. 없는 기능을 새로 넣지는 마.
- MCP 주소, 권한 이름, 토큰 형식, 알림 본문처럼 이미 연결된 에이전트가 기대하는 것은 바꾸지 마.
- 바꾸기 전과 후에 테스트를 돌려서 결과를 보여 줘. 서버를 띄우고 `npx -y --package https://github.com/tkfka1/hkaimcp/releases/download/v0.11.0/hkaimcp-0.11.0.tgz hkaimcp check <MCP 주소>`도 전후로 돌려서 must 실패가 없어야 해.
```

**알림 받을 곳 추가**

```text
<이벤트>가 생기면 연결된 에이전트에게 알려 줘. src/notify.ts의 EVENTS에 이벤트를 추가하고 notifier.emit으로 보내.
Grok Bot·Paseo·Discord·OpenAI dots·Meta Muse 모두 받는지 테스트로 확인해.
```

에이전트가 계속 이 규칙을 따르게 하려면:

- **기존 저장소**: [`agents/AGENTS.snippet.md`](agents/AGENTS.snippet.md)를 그 저장소의 `AGENTS.md`(또는 `CLAUDE.md`)에 붙여 넣습니다. 템플릿으로 만든 서비스에는 이미 들어 있습니다.
- **Claude Code 스킬**: [`skills/hkaimcp/`](skills/hkaimcp/SKILL.md) 폴더를 프로젝트의 `.claude/skills/hkaimcp/`로 복사합니다. "MCP 서비스", "OAuth", "웹훅 알림" 같은 요청에 자동으로 쓰입니다.
- **웹으로 읽는 에이전트**: [`llms.txt`](llms.txt)가 문서 색인입니다.

## 개발

```sh
npm ci
npm run check                        # lint, build, typecheck, test (라이브러리 + 릴리스된 라이브러리로 템플릿)
./scripts/template-check.sh          # degit 복사본을 이 체크아웃의 라이브러리로 테스트하고 실행
```

## 릴리스

1. `packages/hkaimcp/package.json`의 version과 `CHANGELOG.md`를 올립니다.
2. `git tag -a v0.3.0 -m "hkaimcp 0.3.0" && git push origin v0.3.0` — CI가 검사 후 GitHub Release에 tgz를 올립니다
   (저장소 Secret `NPM_TOKEN`이 있으면 npm에도 배포).
3. `template/package.json`의 hkaimcp 주소를 새 버전으로 바꿉니다.

## 라이선스

MIT
