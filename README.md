# hkaimcp

MCP 서비스를 **Grok Bot, OpenAI dots, Meta Muse, Paseo Hub**, Codex, Claude Code에 연결하는 도구 모음과 서비스 템플릿입니다.

|                                        |                                                                                                                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`packages/hkaimcp`](packages/hkaimcp) | 라이브러리 (`npm i hkaimcp`). OAuth 2.1 인가 서버(Web 표준, 어느 프레임워크든), 서명된 웹훅 전송과 SSRF 방어, Grok·Standard Webhooks 서명, MCP events. 런타임 의존성 없음 |
| [`template`](template)                 | 바로 돌아가는 MCP 서비스. Hono + MCP SDK + hkaimcp + [hkaiservice](https://github.com/tkfka1/hkaiservice) 화면 + Dockerfile                                               |
| [`docs/stack.md`](docs/stack.md)       | 서비스 표준 스택                                                                                                                                                          |

```sh
npx degit tkfka1/hkaimcp/template my-service
```

kongroo-dot, hkwallet, 등용문이 각자 만들던 연결 코드를 모은 것입니다. 서명은 kongroo-dot 구현과 바이트 단위로 같은지,
OAuth는 공식 MCP SDK 클라이언트로 처음부터 끝까지 테스트합니다.

## 개발

```sh
npm ci
npm run check   # lint, build, typecheck, test (라이브러리 + 템플릿)
```

## 라이선스

MIT
