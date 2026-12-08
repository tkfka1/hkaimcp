# 서비스 표준 스택

hkyo 서비스(kongroo-dot, hkwallet, 등용문 등)를 새로 만들거나 크게 고칠 때 따르는 기준입니다.
같은 문제를 서비스마다 다르게 풀지 않도록, AI 에이전트가 프로젝트를 시작할 때 이 문서를 따릅니다.

## 기본

| 영역        | 표준                                                                                                | 이유                                                                             |
| ----------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 언어·런타임 | **TypeScript, Node 24** (타입 제거로 바로 실행)                                                     | 화면과 서버가 같은 언어. MCP 공식 SDK가 가장 먼저 나옴                           |
| HTTP        | **Hono**                                                                                            | Web 표준 Request/Response. MCP SDK의 Web 표준 transport, hkaimcp와 그대로 맞물림 |
| MCP         | `@modelcontextprotocol/sdk` + **hkaimcp**                                                           | OAuth, 웹훅, 서명, SSRF 방어를 다시 만들지 않음                                  |
| 화면        | **hkaiservice** (작은 화면은 빌드 없는 HTML+JS, 큰 화면은 React + Vite)                             | 같은 셸, 같은 디자인 토큰                                                        |
| 검증        | zod                                                                                                 |                                                                                  |
| DB          | 혼자 쓰거나 내 컴퓨터에서 도는 앱: `node:sqlite` / 여러 사용자가 쓰는 호스팅 서비스: **PostgreSQL** |                                                                                  |
| lint·format | **Biome** 하나                                                                                      | ESLint + Prettier 둘을 하나로                                                    |
| 테스트      | `node --test`, 실제 서버와 공식 MCP 클라이언트로                                                    |                                                                                  |
| 배포        | `node:24-bookworm-slim` Dockerfile, 기존 helm chart                                                 |                                                                                  |

## 예외

- 플랫폼이 언어를 정하는 프로젝트는 그대로 둡니다: Roblox(Luau), Jellyfin 플러그인(C#), 게임 세이브 도구 등.
- Python은 numpy, pandas, PyTorch 같은 수치·ML 라이브러리가 꼭 필요할 때만 씁니다. 그때도 웹·MCP·OAuth는 TS 서비스가 맡고
  Python은 계산 작업만 합니다.
- 이미 Oracle을 쓰는 서비스는 크게 손볼 때 PostgreSQL로 옮깁니다. 새 서비스는 Oracle을 쓰지 않습니다.

## 시작

```sh
npx degit tkfka1/hkaimcp/template my-service
```

템플릿의 `AGENTS.md`가 이 기준을 담고 있습니다. 기존 저장소에는 아래를 AGENTS.md에 붙여 넣으세요.

```md
## Stack

Follow https://github.com/tkfka1/hkaimcp/blob/main/docs/stack.md: Node 24 + TypeScript, Hono, MCP SDK + hkaimcp,
hkaiservice UI, zod, node:sqlite or PostgreSQL, Biome, node --test. Do not add another HTTP framework, linter or language.
```
