[English](README.md) | 한국어 | [中文](README.zh.md) | [日本語](README.ja.md) | [Español](README.es.md) | [Tiếng Việt](README.vi.md) | [Português](README.pt.md) | [العربية](README.ar.md)

# oh-my-claudecode

[![npm version](https://img.shields.io/npm/v/oh-my-claude-sisyphus?color=cb3837)](https://www.npmjs.com/package/oh-my-claude-sisyphus)
[![npm downloads](https://img.shields.io/npm/dm/oh-my-claude-sisyphus?color=blue)](https://www.npmjs.com/package/oh-my-claude-sisyphus)
[![GitHub stars](https://img.shields.io/github/stars/Yeachan-Heo/oh-my-claudecode?style=flat&color=yellow)](https://github.com/Yeachan-Heo/oh-my-claudecode/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](https://opensource.org/licenses/MIT)
[![Sponsor](https://img.shields.io/badge/Sponsor-❤️-red?style=flat&logo=github)](https://github.com/sponsors/Yeachan-Heo)
[![Discord](https://img.shields.io/discord/1452487457085063218?color=5865F2&logo=discord&logoColor=white&label=Discord)](https://discord.gg/wSyUQYfhAw)

<p align="center">
 <a href="https://www.star-history.com/yeachan-heo/oh-my-claudecode">
  <picture><source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/badge?repo=Yeachan-Heo/oh-my-claudecode&type=rank&theme=dark" /><source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/badge?repo=Yeachan-Heo/oh-my-claudecode&type=rank" /><img alt="Star History Rank" src="https://api.star-history.com/badge?repo=Yeachan-Heo/oh-my-claudecode&type=rank" /></picture> <picture><source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/badge?repo=Yeachan-Heo/oh-my-claudecode&type=trending&theme=dark" /><source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/badge?repo=Yeachan-Heo/oh-my-claudecode&type=trending" /><img alt="GitHub Trending Repository of the Day" src="https://api.star-history.com/badge?repo=Yeachan-Heo/oh-my-claudecode&type=trending" /></picture>
 </a>
</p>

> **Codex 사용자분들께:** [oh-my-codex](https://github.com/Yeachan-Heo/oh-my-codex)를 확인해 보세요 — OpenAI Codex CLI에서 같은 오케스트레이션 경험을 제공합니다.

> **OmC가 마음에 들지만 조금 과하다고 느꼈다면 [gajae-code](https://github.com/Yeachan-Heo/gajae-code)를 써 보세요.**
> Claude OAuth는 그대로 쓰면서 더 빠르고, 저렴하고, 단순하고, 강력합니다. OpenClaw, Hermes, Grokbot 같은 에이전트 런타임을 위한 SDK 기반 연동 방식도 제공합니다.

> **OMC와 [gajae-way](https://github.com/Yeachan-Heo/gajae-way)를 같이 쓰세요.**
> 터미널에서는 OMC를, 팀 Slack·Discord·Telegram에서는 gajae-way를 쓰면 됩니다. gajae-way는 현재 Antigravity CLI와 gajae-code로 동작하며, Claude Code 지원은 예정되어 있습니다.

**Claude Code를 위한 멀티 에이전트 오케스트레이션. 학습 곡선 제로.**

*Claude Code를 배우지 마세요. 그냥 OMC를 쓰세요.*

[시작하기](#빠른-시작) • [문서](https://yeachan-heo.github.io/oh-my-claudecode-website) • [CLI 레퍼런스](https://yeachan-heo.github.io/oh-my-claudecode-website/docs/#cli-reference) • [워크플로우](https://yeachan-heo.github.io/oh-my-claudecode-website/docs/#workflows) • [마이그레이션 가이드](docs/MIGRATION.md) • [Discord](https://discord.gg/wSyUQYfhAw)

---

## 핵심 메인테이너

| 역할          | 이름        | GitHub                                         |
| ------------- | ----------- | ---------------------------------------------- |
| 창시자 & 리드 | Yeachan Heo | [@Yeachan-Heo](https://github.com/Yeachan-Heo) |

## 앰배서더

| 이름       | GitHub                                           |
| ---------- | ------------------------------------------------ |
| Sigrid Jin | [@sigridjineth](https://github.com/sigridjineth) |

## 문서 담당

| 이름    | GitHub                                 |
| ------- | -------------------------------------- |
| devswha | [@devswha](https://github.com/devswha) |

## 주요 협업자

| 이름           | GitHub                                         | 커밋 |
| -------------- | ---------------------------------------------- | ---- |
| JunghwanNA     | [@shaun0927](https://github.com/shaun0927)     | 65   |
| riftzen-bit    | [@riftzen-bit](https://github.com/riftzen-bit) | 52   |
| Seunggwan Song | [@Nathan-Song](https://github.com/Nathan-Song) | 20   |
| BLUE           | [@blue-int](https://github.com/blue-int)       | 20   |
| Junho Yeo      | [@junhoyeo](https://github.com/junhoyeo)       | 15   |

## 빠른 시작

**Step 1: 설치**

마켓플레이스/플러그인으로 설치합니다(대부분의 Claude Code 사용자에게 권장).
아래는 Claude Code 슬래시 명령어입니다. **한 줄씩** 입력하세요(두 줄을 한꺼번에 붙여 넣으면 실패합니다):

```bash
/plugin marketplace add https://github.com/Yeachan-Heo/oh-my-claudecode
```

그다음:

```bash
/plugin install oh-my-claudecode
```

마켓플레이스 대신 npm CLI/런타임 방식으로 설치하려면:

```bash
npm i -g oh-my-claude-sisyphus@latest
```

> **알려진 npm 경고:** CLI를 설치할 때 npm이 `deprecated prebuild-install@7.1.3` 경고를 출력할 수 있습니다.
> 이 경고는 업스트림 `better-sqlite3` 네이티브 애드온 의존성
> (`better-sqlite3 -> prebuild-install`)에서 나옵니다. `prebuild-install@7.1.3`이 아직 최신
> 배포 버전이라, 저장소 쪽에서 의존성 버전을 올리거나 override로 경고를 없앨 안전한 방법이
> 아직 없습니다. 이 경고는 [#2913](https://github.com/Yeachan-Heo/oh-my-claudecode/issues/2913)에서 추적하고 있으며,
> 경고가 떴다고 해서 OMC CLI 설치가 실패한 것은 아닙니다.

**Step 2: 설정**

```bash
# Claude Code / OMC 세션 안에서
/omc-setup

# 터미널에서
omc setup
```

OMC를 `omc --plugin-dir <path>`나 `claude --plugin-dir <path>`로 실행한다면 `omc setup`에 `--plugin-dir-mode`를 붙이세요(또는 실행 전에 `OMC_PLUGIN_ROOT`를 export하세요). 그래야 플러그인이 런타임에 이미 제공하는 스킬/에이전트를 설치 프로그램이 중복으로 설치하지 않습니다. 상황별로 어떤 플래그를 쓸지 정리한 표와 전체 플래그 목록은 [REFERENCE.md의 Plugin directory flags 섹션](./docs/REFERENCE.md#plugin-directory-flags)을 참고하세요.

**Step 3: 무언가 만들기** (기본 워크플로: Autopilot)

```bash
# Claude Code / OMC 세션 안에서
/autopilot "build a REST API for managing tasks"

# 세션 안에서 쓰는 자연어 단축 명령
autopilot: build a REST API for managing tasks
```

#### 이름 붙인 autopilot 단계 프로필 (v1)

설정해 둔 단계 프로필은 `/autopilot --workflow <name> <task>`로만 선택할 수 있습니다:

```text
/autopilot --workflow plan-build-qa "build a REST API for managing tasks"
```

프로필은 `.claude/omc.jsonc`(프로젝트) 또는 `~/.config/claude-omc/config.jsonc`(사용자)의 `autopilot.workflows` 아래에 설정합니다. v1 프로필에는 `version: 1`과 `stages`만 들어갑니다:

```jsonc
{
  "autopilot": {
    "workflows": {
      "plan-build-qa": {
        "version": 1,
        "stages": ["ralplan", "execution", "qa"]
      }
    }
  }
}
```

허용되는 순서는 `[ralplan, execution]`, `[ralplan, execution, ralph]`, `[ralplan, execution, qa]`, `[ralplan, execution, ralph, qa]` 네 가지입니다. 이름이 같은 프로젝트 프로필은 사용자 프로필을 통째로 대체하고, 이름이 다르면 둘 다 쓸 수 있습니다. 환경 변수로는 프로필을 정의할 수 없습니다. 프로필도 autopilot의 기존 상태, 취소, 재개, Stop, HUD 생명주기 안에서 동작하며, `--workflow` 없이 호출하던 기존 방식도 그대로 호환됩니다.

이름 붙인 프로필은 현재 `flock` 유틸리티가 있는 Linux에서만 쓸 수 있습니다. 트랜스크립트 증거 경계에는 Linux의 no-follow 파일 디스크립터 탐색을, 복구 가능한 변경 잠금에는 커널 advisory lock을 쓰기 때문입니다. 지원하지 않는 환경에서는 autopilot 상태를 만들거나 바꾸기 전에 명시적인 `--workflow` 호출을 거부하며, 기존 autopilot은 그대로 쓸 수 있습니다.

V1은 모델 필드나 라우팅(`stageModels`), 인라인 실행, 동적 명령/모드/상태, 임의의 단계나 플러그인, 그리고 별개 문제인 커스텀 스킬 frontmatter 파서 불일치를 의도적으로 다루지 않습니다. 자세한 내용은 [Named Autopilot Stage Profiles ADR](docs/adr/03487-named-autopilot-stage-profiles.md)과 [레퍼런스](docs/REFERENCE.md#named-autopilot-stage-profiles-v1)를 참고하세요.


끝입니다. 나머지는 모두 자동입니다.

### CLI 명령어와 세션 내 스킬

OMC는 서로 다른 두 가지 진입점을 제공합니다:

- **터미널 CLI 명령어**: npm/런타임 방식(`npm i -g oh-my-claude-sisyphus@latest`)으로 설치했거나 로컬 체크아웃을 쓸 때, 셸에서 `omc ...`를 실행합니다.
- **세션 내 스킬**: 플러그인 설치와 설정을 마친 뒤, Claude Code 세션 안에서 `/...`를 실행합니다.

| 기능                                         | 터미널 CLI                                    | 세션 내 스킬                                                            | 비고                                                                                                                                 |
| -------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 설정                                         | `omc setup`                                   | `/omc-setup`                                                            | 둘 다 실제로 쓰는 진입점입니다.                                                                                                      |
| 프로바이더에 질문                            | `omc ask codex "review this patch"`           | `/ask codex "review this patch"`                                        | 둘 다 같은 어드바이저 흐름을 거칩니다. 프로바이더: `claude`, `codex`, `gemini`, `antigravity`, `grok`, `cursor`, `muse`.              |
| Team 오케스트레이션                          | `omc team 2:codex "review auth flow"`         | `/team 3:executor "fix all TypeScript errors"`                          | 둘 다 있지만 런타임이 다릅니다. `omc team`은 tmux CLI 워커를 띄우고, `/team`은 세션 안에서 네이티브 팀 워크플로우를 실행합니다.      |
| 실행 전 위험 점검                            | `omc lookout scan --brief "..." [--json] [--strict]` | —                                                                | 권고용입니다. 무인 실행 전에 작업 브리핑과 워크스페이스를 훑어 위험 요소를 보고합니다(findings/severity 규약). 종료 코드: strict가 아닌 스캔이 성공하면 0(고위험 신호가 없는 strict 스캔도 0), `--strict`에서 고위험 신호가 있으면 1, 사용법/스캔 오류는 2. |
| Autopilot / Ralph / Execute / Deep Interview | —                                             | `/autopilot ...`, `/ralph ...`, `/execute ...`, `/deep-interview ...`   | 세션 내 스킬입니다. 이 저장소에는 `omc autopilot` / `omc ralph` / `omc execute` CLI 하위 명령이 없습니다.                             |
| Autoresearch                                 | `omc autoresearch` (**강제 지원 중단된 shim**) | `/deep-interview --autoresearch ...` + `/oh-my-claudecode:autoresearch` | 설정은 deep-interview에서 하고, 실행은 이제 상태 저장 스킬이 맡습니다.                                                              |

### VS Code, Agent SDK, 자동화 지원 범위

- **VS Code / IDE 확장**: OMC는 VS Code 확장을 제공하지 않으며, 확장 전용 설치나 자동화 방법도 문서화하지 않습니다. 위에서 설명한 Claude Code 플러그인이나 터미널 CLI를 쓰세요. IDE 연동은 Claude Code 자체를 쓰는 선택적인 방법일 뿐입니다.
- **Agent SDK / 프로그래밍 방식 사용**: npm 패키지는 `@anthropic-ai/claude-agent-sdk`를 쓰는 로컬 Node.js 프로그램용으로 `createOmcSession()` 같은 TypeScript 헬퍼와 프롬프트 확장 유틸리티를 export합니다. 라이브러리로 쓰는 인터페이스이며, Claude Code 플러그인 UI를 대체하지는 않습니다.
- **CI/CD와 헤드리스 자동화**: 결과가 결정적인 터미널 명령어(`omc setup`, `omc ask`, `omc session search`, `npm run sync-metadata:verify` 같은 저장소 스크립트)를 쓰고, 러너 환경에 `ANTHROPIC_API_KEY`나 프로바이더별 CLI 인증을 설정하세요. 대화형 슬래시 명령어(`/autopilot`, `/ralph`, `/execute`, `/team`)는 활성 Claude Code 세션이 필요하므로 CI에서 의존하면 안 됩니다.

### 어디서 시작해야 할지 모르겠다면?

요구사항이 불확실하거나, 막연한 아이디어만 있거나, 설계를 세밀하게 관리하고 싶다면:

```
/deep-interview "I want to build a task management app"
```

딥 인터뷰는 소크라테스식 질문으로 코드를 쓰기 전에 생각을 명확하게 정리해 줍니다. 숨은 가정을 드러내고 가중치를 둔 여러 기준으로 명확도를 측정해, 실행에 들어가기 전에 무엇을 만들어야 하는지 정확히 알 수 있게 합니다.

## Team 모드 (권장)

**v4.1.7**부터 **Team**이 OMC의 표준 오케스트레이션 방식입니다. 레거시 `swarm` 키워드/스킬은 제거되었으니 `team`을 직접 사용하세요.

```bash
/team 3:executor "fix all TypeScript errors"
```

Claude Code 세션 안에서 네이티브 팀 워크플로우를 쓰려면 `/team ...`을, 터미널에서 띄우는 tmux CLI 워커(`claude` / `codex` / `gemini` 창)를 쓰려면 `omc team ...`을 사용하세요.

Team은 단계별 파이프라인으로 실행됩니다:

`team-plan → team-prd → team-exec → team-verify → team-fix (loop)`

`~/.claude/settings.json`에서 Claude Code 네이티브 팀을 활성화하세요:

```json
{
  "env": {
    "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS": "1"
  }
}
```

### tmux CLI 워커 — Codex, Gemini & Antigravity (v4.4.0+)

**v4.4.0에서 Codex/Gemini MCP 서버(`x`, `g` 프로바이더)가 제거되었습니다.** CLI 우선 Team 런타임(`omc team ...`)으로 실제 tmux 워커 창을 띄우세요:

```bash
omc team 2:codex "review auth module for security issues"
omc team 2:gemini "redesign UI components for accessibility"
omc team 2:antigravity "redesign UI components for accessibility"
omc team 1:claude "implement the payment flow"
omc team 1:cursor "implement the payment flow"
omc team status auth-review
omc team shutdown auth-review
```

Codex와 Antigravity가 함께 필요한 작업을 한 번에 처리하려면 `/ask codex`와 `/ask antigravity`를 실행한 뒤 Claude가 결과를 종합하게 하세요(Gemini는 엔터프라이즈/API 키 사용자를 위한 대안으로 계속 쓸 수 있습니다):

```bash
/ask codex "Review this PR — architecture"
/ask antigravity "Review this PR — UI components"
```

| 진입점                            | 워커                          | 적합한 작업                                            |
| --------------------------------- | ----------------------------- | ------------------------------------------------------ |
| `omc team N:codex "..."`          | Codex CLI 창 N개              | 코드 리뷰, 보안 분석, 아키텍처                         |
| `omc team N:gemini "..."`         | Gemini CLI 창 N개             | UI/UX 디자인, 문서, 대용량 컨텍스트 작업 (엔터프라이즈/API 키) |
| `omc team N:antigravity "..."`    | Antigravity(`agy`) 창 N개     | UI/UX 디자인, 문서, 대용량 컨텍스트 작업               |
| `omc team N:grok "..."`           | Grok Build CLI 창 N개         | 코드 리뷰, 분석 교차 검증                              |
| `omc team N:cursor "..."`         | Cursor 에이전트 창 N개        | 구현, 리뷰어 역할 작업                                 |
| `omc team N:claude "..."`         | Claude CLI 창 N개             | tmux에서 Claude CLI로 처리하는 일반 작업               |
| `/ask codex` + `/ask antigravity` | 트라이 모델 어드바이저 종합   | Codex + Antigravity 리뷰를 한 번에                     |

워커는 필요할 때 생성되고 작업이 끝나면 종료되므로 유휴 리소스를 쓰지 않습니다. 선택한 CLI(`codex`, `gemini`, `agy`(antigravity), `grok`, `cursor-agent`)가 설치·인증되어 있어야 하고, 활성 tmux 세션이 필요합니다.

`.claude/omc.jsonc`에서 설정하면 autopilot이 팀 실행 중에 Cursor executor 워커를 우선 쓰게 할 수 있습니다:

```jsonc
{
  "autopilot": {
    "execution": "team",
    "team": { "agentTypes": ["cursor"] }
  }
}
```

이 설정을 쓰면 autopilot 실행 단계가 구현 작업에 `omc team 1:cursor "..."`나 `/team 1:cursor "..."`를 사용합니다. Cursor는 리뷰어 역할(`critic`, `code-reviewer`, `security-reviewer`, `test-engineer`)도 지원합니다. 이 워커들은 팀 리더가 작업 상태를 넘길 때 읽는 구조화된 판정 파일을 만들고, 최종 승인은 여전히 리드 세션이 맡습니다. Cursor를 쓰려면 `cursor-agent`가 설치·인증되어 있어야 합니다.

Cursor 모델을 고정하려면 `OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL` 환경 변수를 쓰거나, 역할별로 `team.roleRouting.<role>.model`을 지정하세요. `externalModels.defaults.cursorModel`은 `team.roleRouting`으로 라우팅되는 워커에 적용됩니다. 모델 ID는 `cursor-agent --list-models`에서 확인할 수 있습니다(예: `cursor-grok-4.6-high`, `composer-2.5`). 지정하지 않으면 `cursor-agent`가 알아서 모델을 고릅니다.

네이티브 팀 워커용 워크트리는 옵트인입니다. `team.ops.worktreeMode` 또는 `OMC_TEAM_WORKTREE_MODE`로 켭니다. 워크스페이스 규약, 표준 상태 루트 규칙, 커밋하지 않은 변경이 있는 워크트리의 보존 정책, 검증 체크리스트는 [Native Team Worktree Mode](docs/TEAM-WORKTREE-MODE.md)를 참고하세요.

> **참고: 패키지 이름** — 프로젝트 브랜드명은 **oh-my-claudecode** (저장소, 플러그인, 명령어)이지만, npm 패키지는 [`oh-my-claude-sisyphus`](https://www.npmjs.com/package/oh-my-claude-sisyphus)로 배포됩니다. npm/bun으로 CLI 도구를 설치하거나 업그레이드할 때는 `npm i -g oh-my-claude-sisyphus@latest`를 사용하세요. 이 패키지를 설치하면 `oh-my-claudecode`와 짧은 `omc` 명령어 별칭이 함께 설치됩니다.

### 업데이트

npm으로 OMC를 설치했다면 배포된 패키지 이름으로 업그레이드하세요:

```bash
npm i -g oh-my-claude-sisyphus@latest
```

> **패키지 이름 참고:** 저장소, 플러그인, 명령어의 브랜드명은 **oh-my-claudecode**이지만, 배포되는 npm 패키지 이름은 여전히 `oh-my-claude-sisyphus`입니다. npm으로 설치하면 `oh-my-claudecode`와 `omc`를 둘 다 쓸 수 있으며, 예제에서는 짧은 `omc`를 사용합니다.

Claude Code 마켓플레이스/플러그인으로 설치했다면 다음과 같이 업데이트하세요:

```bash
# 1. 마켓플레이스 클론 업데이트
/plugin marketplace update omc

# 2. 셋업을 다시 실행하여 설정 갱신
/omc-setup
```

로컬 체크아웃이나 git 워크트리에서 개발 중이라면 먼저 체크아웃을 업데이트한 뒤, 그 워크트리에서 셋업을 다시 실행하세요. 그래야 실제로 동작하는 런타임이 테스트 중인 코드와 일치합니다.

> **참고:** 마켓플레이스 auto-update가 활성화되어 있지 않은 경우, 셋업 실행 전에 `/plugin marketplace update omc`를 수동으로 실행하여 최신 버전을 동기화해야 합니다.

업데이트 후 문제가 발생하면, 이전 플러그인 캐시를 정리하세요:

```bash
/omc-doctor
```

<h1 align="center">당신의 Claude가 스테로이드를 맞았습니다.</h1>

<p align="center">
  <img src="assets/omc-character.jpg" alt="oh-my-claudecode" width="400" />
</p>

---

## 왜 oh-my-claudecode인가?

- **설정 불필요** - 똑똑한 기본값으로 바로 작동합니다
- **Team 우선 오케스트레이션** - Team이 표준 멀티 에이전트 인터페이스입니다
- **자연어 인터페이스** - 외울 명령어 없이, 원하는 것만 설명하세요
- **자동 병렬화** - 복잡한 작업을 전문 에이전트들에게 분산합니다
- **지속적 실행** - 작업이 완전히 검증될 때까지 포기하지 않습니다
- **비용 최적화** - 똑똑한 모델 라우팅으로 토큰을 30-50% 절약합니다
- **경험으로부터 학습** - 문제 해결 패턴을 자동으로 추출하고 재사용합니다
- **실시간 가시성** - HUD 상태바에서 내부에서 무슨 일이 일어나는지 확인하세요

---

## 기능

### 오케스트레이션 모드

용도에 따라 고를 수 있는 여러 전략 — Team 기반 오케스트레이션부터 토큰 효율적인 리팩토링까지. [자세히 보기 →](https://yeachan-heo.github.io/oh-my-claudecode-website/docs/#execution-modes)

| 모드                        | 설명                                                                                     | 용도                                                                    |
| --------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| **Team (권장)**             | 표준 단계별 파이프라인 (`team-plan → team-prd → team-exec → team-verify → team-fix`)     | 공유 작업 목록에서 협업하는 Claude 에이전트                             |
| **omc team (CLI)**          | tmux CLI 워커 — 분할 창에서 실제 `claude`/`codex`/`gemini`/`antigravity`/`grok`/`cursor-agent` 프로세스 실행 | Codex/Gemini/Antigravity/Grok/Cursor CLI 작업. 필요할 때 생성되고 끝나면 종료 |
| **트라이 모델 어드바이저 (`/ask codex` + `/ask antigravity`)** | 두 어드바이저의 결과를 Claude가 종합                                 | Codex와 Antigravity가 모두 필요한 백엔드+UI 혼합 작업                   |
| **Autopilot (기본)**               | 자율 실행 (단일 리드 에이전트)                                                           | 번거로운 절차 없이 end-to-end 기능 개발                                 |
| **Execute**                 | 계획부터 동작하는 코드까지, 검증/수정 루프를 돌며 끝까지 실행                            | 반드시 끝까지 완료해야 하는 작업 (일부만 하고 조용히 끝내지 않음)       |
| **Verify**                  | 테스트/빌드/린트/타입 체크 목표를 통과할 때까지 증거 기반으로 완료 여부 확인             | 진단/수정을 반복해야 하는 품질 게이트                                   |
| **Claude Code `/goal`**     | Claude Code 네이티브의 턴 간 목표 루프                                                   | 측정 가능한 세션 완료 조건 하나. OMC의 증거 기록(evidence ledger)은 아님 |
| **Artifact-only Ultragoal** | 루프를 시작하지 않고 목표/체크포인트/증거 아티팩트만 남김                                | 인수인계, 감사, 루프 런타임을 쓸 수 없거나 충돌할 때                    |

### 목표 워크플로우 가이드

한 세션에서는 주도권을 가진 루프를 하나만 쓰세요. Claude Code `/goal`은 턴을 넘나드는 네이티브 완료 조건을 걸 때 유용하고, Execute는 단일 에이전트의 검증된 완료를, Team은 병렬 단계 실행을, Verify는 품질 게이트 반복을 맡습니다. 루프를 하나 더 띄우지 않고 목표 아티팩트와 증거만 남기고 싶다면 Artifact-only Ultragoal이 안전한 대안입니다.

`/goal`의 동작은 Claude Code/Anthropic 공식 자료를 기준으로 삼으세요: [Claude Code `/goal` 문서](https://code.claude.com/docs/en/goal), [Anthropic Claude Code 변경 로그](https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md). `/goal` 평가기가 직접 명령을 실행하거나 파일을 읽는다고 주장하지 **마세요**. 목표가 달성됐다고 보기 전에 테스트 출력, diff, 리뷰 근거를 대화에 직접 보여 주어야 합니다.

### 지능형 오케스트레이션

- **19개의 전문 에이전트** (티어별 변형 포함) - 아키텍처, 리서치, 디자인, 테스트, 데이터 분석
- **똑똑한 모델 라우팅** - 간단한 작업엔 Haiku, 복잡한 추론엔 Opus
- **자동 위임** - 매번 작업에 맞는 에이전트 선택
- **[모델 × 에이전트 호환성 매트릭스](docs/agents/model-compatibility.md)** - 에이전트마다 어떤 모델을 짝지을지 premium/balanced/budget 프리셋과 함께 안내

### 개발자 경험

- **프롬프트 트리거** - `ralph`, `ralplan`. Team은 `/team`으로 명시적으로 호출합니다
- **HUD 상태바** - 상태바에서 실시간 오케스트레이션 메트릭 확인
  - Claude Code를 `claude --plugin-dir <path>`로 직접 실행한다면(`omc` shim을 거치지 않는 경우) 셸에서 `OMC_PLUGIN_ROOT=<path>`를 export하세요. 그래야 HUD 번들이 플러그인 로더와 같은 체크아웃을 가리킵니다. 자세한 내용은 [REFERENCE.md의 Plugin directory flags 섹션](./docs/REFERENCE.md#plugin-directory-flags)을 참고하세요.
- **스킬 학습** - 세션에서 재사용 가능한 패턴 추출
- **분석 및 비용 추적** - 모든 세션의 토큰 사용량 파악

### 기여

OMC에 기여하고 싶다면 [CONTRIBUTING.md](./CONTRIBUTING.md)를 참고하세요. 포크, 로컬 체크아웃 설정, 활성 플러그인으로 연결, 테스트 실행, PR 제출까지 담은 전체 개발자 가이드가 있습니다.

### 커스텀 스킬

한 번 배운 것을 영원히 재사용합니다. OMC는 디버깅 과정에서 얻은 실전 지식을 이식 가능한 스킬 파일로 추출하고, 관련 상황에서 자동으로 주입합니다.

|                 | 프로젝트 스코프                                          | 사용자 스코프      |
| --------------- | -------------------------------------------------------- | ------------------ |
| **경로**        | `.omc/skills/`                                           | `~/.omc/skills/`   |
| **공유 대상**   | 팀 (워크트리가 바뀌어도 유지하려면 스킬 파일을 커밋)     | 내 모든 프로젝트   |
| **우선순위**    | 높음 (사용자 스코프를 오버라이드)                        | 낮음 (폴백)        |

```yaml
# .omc/skills/fix-proxy-crash.md
---
name: Fix Proxy Crash
description: aiohttp proxy crashes on ClientDisconnectedError
triggers: ["proxy", "aiohttp", "disconnected"]
source: extracted
---
server.py:42의 핸들러를 try/except ClientDisconnectedError로 감싸세요...
```

**스킬 관리:** `/skill list | add | remove | edit | search`
**Skillify:** `/skillify`가 엄격한 품질 기준으로 재사용 가능한 패턴을 추출합니다
**자동 주입:** 조건에 맞는 스킬이 컨텍스트에 자동으로 로드됩니다 — 수동으로 불러올 필요 없음

OMC가 만든 프로젝트 스코프 스킬은 `.omc/skills/`에 저장되며, 공유하려면 커밋하는 것을 전제로 합니다. 슬래시 명령/스킬을 실행할 때 OMC는 `.claude/skills/`의 Claude Code 워크스페이스 스킬과 `.agents/skills/`의 호환 스킬도 읽습니다. 그래서 워크스페이스에 이미 있는 `SKILL.md` 패키지를 사용자 전역 스킬로 복사하지 않아도 그대로 호출할 수 있습니다. 연결된 git 워크트리 안에서 프로젝트 로컬 스킬을 만들고 커밋하지 않으면, 그 워크트리를 삭제할 때 스킬도 함께 사라집니다.

### `.omc/` 상태와 git

OMC는 기본적으로 런타임 상태, 세션 데이터, 계획, 로그, 인수인계 문서, 리서치 노트, 로컬 아티팩트를 `.omc/` 아래에 씁니다. 저장소의 `.gitignore`는 이런 런타임 데이터를 로컬에만 두되, 한 가지를 의도적으로 예외로 둡니다. 팀과 공유할 프로젝트 스코프 스킬을 위해 `.omc/skills/**`는 커밋할 수 있습니다. `.omc/` 아래의 나머지는 프롬프트, 트랜스크립트, 머신별 경로가 들어 있을 수 있는 로컬 운영 상태로 다루세요.

연결된 git 워크트리에서는 기본 `.omc/` 디렉터리가 그 워크트리 안에 있으므로, 워크트리를 지우면 로컬 OMC 상태도 함께 지워집니다. 워크트리를 지워도 상태를 남기고 싶다면 `OMC_STATE_DIR`를 설정하고, 서로 독립된 여러 저장소가 상위 디렉터리의 상태 루트 하나를 함께 써야 한다면 `.omc-workspace` 마커를 추가하세요. 자세한 내용은 [OMC 상태, gitignore, 워크트리, 워크스페이스 규약](docs/REFERENCE.md#omc-state-gitignore-worktree-and-workspace-contract)을 참고하세요.

git 저장소 밖에서는 OMC가 `~/.omc/`(중앙 상태 디렉터리를 설정했다면 `$OMC_STATE_DIR/non-git`)라는 표준 안전 상태 루트 하나만 씁니다. cwd마다 새 상태 루트를 만들지 않으며, `~/.ssh`, `~/Downloads`, 시스템 임시 디렉터리 하위 같은 민감한 위치에는 상태를 쓰지 않습니다. 예전 방식으로 cwd에 저장된 상태는 `state_migrate_non_git`으로 직접 마이그레이션하기 전까지 건드리지 않습니다. State MCP 도구는 명시적으로 지정한 `workingDirectory`를 따르되, git 기반 세션에서는 저장소 경계 검사를 유지합니다.

[전체 기능 목록 →](docs/REFERENCE.md)

### 멀티 저장소 워크스페이스

서로 독립된 여러 git 저장소가 한 상위 디렉터리 아래에 있다면, 상위 디렉터리에 `.omc-workspace` 마커를 두어 모든 하위 저장소가 `.omc/` 상태 루트 하나를 함께 쓰게 할 수 있습니다:

```bash
cd /path/to/parent-dir-with-many-repos
echo '{"id":"my-workspace"}' > .omc-workspace
# 이제 어느 하위 저장소의 세션이든 /path/.omc/를 공유합니다
# ultragoal을 병렬로 실행할 때:
cd repo-A && omc ultragoal create-goals --auto-plan-id --brief "..."
cd ../repo-B && omc ultragoal create-goals --auto-plan-id --brief "..."
```

상태 루트를 찾는 순서, `OMC_STATE_DIR`, 워크스페이스 식별자 옵션은 [REFERENCE.md의 Multi-repo workspaces 섹션](docs/REFERENCE.md#multi-repo-workspaces-with-omc-workspace)을 참고하세요.

---

## 세션 내 단축 명령

이 단축 명령은 터미널 CLI 명령어가 아니라 **Claude Code / OMC 세션 안에서** 실행합니다. 셸에서는 위에 나온 `omc ...` 형태를 쓰세요. Team 모드는 명시적으로 호출해야 합니다. `team`이라는 단어만으로 실행되길 기대하지 말고, 세션 안에서는 `/team ...`을, 셸에서는 `omc team ...`을 사용하세요.

| 세션 내 형태               | 종류                    | 효과                                       | 예시                                           |
| -------------------------- | ----------------------- | ------------------------------------------ | ---------------------------------------------- |
| `/team`                    | 슬래시 스킬             | 표준 Team 오케스트레이션                   | `/team 3:executor "fix all TypeScript errors"` |
| `/autopilot` / `autopilot` | 스킬 / 프롬프트 트리거  | 완전 자율 실행                             | `/autopilot "build a todo app"`                |
| `/execute`                 | 슬래시 스킬             | 승인된 작업을 검증된 코드까지 끝까지 진행  | `/execute "refactor auth"`                     |
| `/ralph` / `ralph`         | 스킬 / 프롬프트 트리거  | 지속 모드                                  | `/ralph "refactor auth"`                       |
| `/ralplan` / `ralplan`     | 스킬 / 프롬프트 트리거  | 반복적 계획 합의                           | `/ralplan "plan this feature"`                 |
| `/deep-interview`          | 슬래시 스킬             | 소크라테스식 요구사항 명확화               | `/deep-interview "vague idea"`                 |
| `deepsearch`               | 프롬프트 트리거         | 코드베이스 중심 검색 라우팅                | `deepsearch for auth middleware`               |
| `cancelomc`, `stopomc`     | 프롬프트 트리거         | 실행 중인 OMC 모드 중지                    | `stopomc`                                      |

**참고:**

- **병렬 작업은 Team 또는 executor 위임으로**: 여러 갈래를 조율하려면 `/team`을 쓰고, 구현 작업은 executor에게 위임하세요. 검증된 완료까지 끈질기게 이어 가는 것이 우선이라면 Ralph를 쓰세요.
- `swarm` 호환 별칭은 제거되었습니다. 기존 프롬프트는 `/team` 구문으로 옮기세요.
- `plan this` / `plan the` 키워드 트리거는 제거되었습니다. `ralplan`이나 명시적인 `/oh-my-claudecode:plan`을 사용하세요.

## 유틸리티

### 프로바이더 어드바이저 (`omc ask` / `/ask`)

로컬에 설치된 프로바이더 CLI를 실행하고, 결과를 `.omc/artifacts/ask/` 아래에 마크다운 아티팩트로 저장합니다.

```bash
# 터미널 CLI
omc ask claude "review this migration plan"
omc ask codex --prompt "identify architecture risks"
omc ask gemini --prompt "propose UI polish ideas"
omc ask antigravity --prompt "propose UI polish ideas"
omc ask grok --prompt "cross-check this code review"
omc ask cursor --prompt "apply this implementation plan"
omc ask muse --agent-prompt critic --prompt "review this plan"
omc ask claude --agent-prompt executor --prompt "draft implementation steps"

# Claude Code / OMC 세션 안에서
/ask claude "review this migration plan"
/ask codex "identify architecture risks"
/ask antigravity "propose UI polish ideas"
/ask cursor "apply this implementation plan"
/ask muse --agent-prompt critic "review this plan"
```

표준 환경 변수:

- `OMC_ASK_ADVISOR_SCRIPT`
- `OMC_ASK_ORIGINAL_TASK`

Phase-1 별칭인 `OMX_ASK_ADVISOR_SCRIPT`와 `OMX_ASK_ORIGINAL_TASK`도 받지만, 지원 중단 경고가 출력됩니다.

### Autoresearch (상태 저장 스킬)

`omc autoresearch`는 이제 **강제 지원 중단(hard-deprecated)된 shim**입니다. 공식 워크플로우는 다음과 같습니다:

```bash
/deep-interview --autoresearch improve startup performance
/oh-my-claudecode:autoresearch
```

- `deep-interview --autoresearch`가 미션과 평가기를 만들고 설정합니다
- `autoresearch`는 범위가 정해진 단일 미션 상태 저장 루프를 실행합니다
- 반복마다 평가 JSON과 마크다운 결정 로그를 기록합니다
- 통과하지 못한 반복이 있어도 계속 진행합니다
- 엄격한 중단은 명시적인 최대 실행 시간 상한으로 제어합니다

### Rate Limit Wait

속도 제한이 리셋될 때 Claude Code 세션을 자동 재개합니다.

```bash
omc wait          # 상태 확인, 가이드 받기
omc wait --start  # 자동 재개 데몬 활성화
omc wait --stop   # 데몬 비활성화
```

**요구사항:** tmux (세션 감지용)

### 모니터링과 관측성

실시간으로 보려면 HUD를, 세션이 끝난 뒤 살펴보려면 현재 세션/리플레이 아티팩트를 사용하세요:

- HUD 프리셋: `/oh-my-claudecode:hud setup`을 실행한 뒤 `"omcHud": { "preset": "focused" }` 같은 지원 프리셋을 사용
- 세션 요약: `.omc/sessions/*.json`
- 리플레이 로그: `.omc/state/agent-replay-*.jsonl`
- 실시간 HUD 렌더링: `omc hud`
- 로컬 마찰 리포트: `omc session friction report --since 24h`는 원본 프롬프트나 도구 출력을 찍지 않고, 로컬 세션 아티팩트에서 컨텍스트 비대(context-bloat)와 운영 마찰(operator-friction) 신호를 요약합니다. 자동화에 쓰려면 `--json`을 붙이세요.

### Jev 판단 설정

**Jev**는 OMC 오케스트레이션에 보정된(calibrated) 의사결정을 더합니다. 환경 변수로 켤 수 있습니다:

```bash
export TYPESAFE_API_KEY="sk-..."              # Jev API 키 (OMC_JEV_ENDPOINT가 127.0.0.1 또는 [::1]이 아니면 필수)
export OMC_JEV="all:active"                    # 모든 판단 지점 활성화
export OMC_JEV_TIMEOUT_MS="2000"               # 호출당 타임아웃 (기본값: 2000ms)
```

**모드:**
- `shadow` (기본값): Jev에 질의하지만 결정은 휴리스틱이 내립니다. 응답은 분석용으로 기록됩니다
- `active`: Jev의 답이 휴리스틱보다 우선합니다. 지연이 늘어납니다(`OMC_JEV_TIMEOUT_MS`로 상한 설정)
- `off`: Jev에 질의를 보내지 않습니다(외부 전송 없음)

Jev는 모델 라우팅, 루프 계속 여부, 컨텍스트 정리를 결정합니다. 타임아웃, HTTP 오류, 파싱 실패가 생기면 active 모드도 멈추지 않고 휴리스틱으로 돌아갑니다. 기본값은 외부 전송 없음이므로, `OMC_JEV`와 `OMC_JEV_PROFILE`을 설정하지 않으면 키가 있어도 API로 아무것도 보내지 않습니다. 전체 설정 레퍼런스와 판단 지점 목록은 JEV.md의 **[Jev Judgment Points](docs/JEV.md#jev-judgment-points)** 섹션을 참고하세요.

### 알림 태그 설정 (Telegram/Discord/Slack)

stop 콜백이 세션 요약을 보낼 때 태그할 대상을 설정할 수 있습니다.

```bash
# 태그 목록 설정/교체
omc config-stop-callback telegram --enable --token <bot_token> --chat <chat_id> --tag-list "@alice,bob"
omc config-stop-callback discord --enable --webhook <url> --tag-list "@here,123456789012345678,role:987654321098765432"
omc config-stop-callback slack --enable --webhook <url> --tag-list "<!here>,<@U1234567890>"

# 점진적 수정
omc config-stop-callback telegram --add-tag charlie
omc config-stop-callback discord --remove-tag @here
omc config-stop-callback discord --clear-tags
```

태그 동작:

- Telegram: `alice`는 `@alice`로 정규화됩니다
- Discord: `@here`, `@everyone`, 숫자 사용자 ID, `role:<id>` 지원
- Slack: `<@MEMBER_ID>`, `<!channel>`, `<!here>`, `<!everyone>`, `<!subteam^GROUP_ID>` 지원
- `file` 콜백은 태그 옵션을 무시합니다

### OpenClaw 연동

Claude Code 세션 이벤트를 [OpenClaw](https://openclaw.ai/) 게이트웨이로 전달해, OpenClaw 에이전트로 응답과 워크플로우를 자동화할 수 있습니다.

**수동 설정:** `~/.claude/omc_config.openclaw.json` 파일을 만듭니다:

```json
{
  "enabled": true,
  "gateways": {
    "my-gateway": {
      "url": "https://your-gateway.example.com/wake",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" },
      "method": "POST",
      "timeout": 10000
    }
  },
  "hooks": {
    "session-start": {
      "gateway": "my-gateway",
      "instruction": "Session started for {{projectName}}",
      "enabled": true
    },
    "stop": {
      "gateway": "my-gateway",
      "instruction": "Session stopping for {{projectName}}",
      "enabled": true
    }
  }
}
```

**환경 변수:**

| 변수                                       | 설명                  |
| ------------------------------------------ | --------------------- |
| `OMC_OPENCLAW=1`                           | OpenClaw 활성화       |
| `OMC_OPENCLAW_DEBUG=1`                     | 디버그 로그 활성화    |
| `OMC_OPENCLAW_CONFIG=/path/to/config.json` | 설정 파일 경로 변경   |

**지원되는 훅 이벤트 (bridge.ts에서 6개 활성):**

| 이벤트              | 트리거 시점                    | 주요 템플릿 변수                                      |
| ------------------- | ------------------------------ | ----------------------------------------------------- |
| `session-start`     | 세션 시작 시                   | `{{sessionId}}`, `{{projectName}}`, `{{projectPath}}` |
| `stop`              | Claude 응답 완료 시            | `{{sessionId}}`, `{{projectName}}`                    |
| `keyword-detector`  | 프롬프트 제출마다              | `{{prompt}}`, `{{sessionId}}`                         |
| `ask-user-question` | Claude가 사용자 입력 요청 시   | `{{question}}`, `{{sessionId}}`                       |
| `pre-tool-use`      | 도구 호출 전 (빈도 높음)       | `{{toolName}}`, `{{sessionId}}`                       |
| `post-tool-use`     | 도구 호출 후 (빈도 높음)       | `{{toolName}}`, `{{sessionId}}`                       |

**응답 채널 환경 변수:**

| 변수                     | 설명                      |
| ------------------------ | ------------------------- |
| `OPENCLAW_REPLY_CHANNEL` | 응답 채널 (예: `discord`) |
| `OPENCLAW_REPLY_TARGET`  | 채널 ID                   |
| `OPENCLAW_REPLY_THREAD`  | 스레드 ID                 |

OpenClaw 페이로드를 사용자 지정 HTTPS 자동화 엔드포인트로 전달하는 레퍼런스 게이트웨이는 `scripts/openclaw-gateway-demo.mjs`를 참고하세요.

---

## 문서

- **[전체 레퍼런스](docs/REFERENCE.md)** - 전체 기능 문서
- **[CLI 레퍼런스](https://yeachan-heo.github.io/oh-my-claudecode-website/docs/#cli-reference)** - 모든 `omc` 명령어, 플래그, 도구
- **[알림 가이드](https://yeachan-heo.github.io/oh-my-claudecode-website/docs/#notifications)** - Discord, Telegram, Slack, webhook 설정
- **[추천 워크플로우](https://yeachan-heo.github.io/oh-my-claudecode-website/docs/#workflows)** - 자주 하는 작업을 위한 검증된 스킬 체인
- **[릴리스 노트](https://yeachan-heo.github.io/oh-my-claudecode-website/docs/#release-notes)** - 버전별 새 기능
- **[웹사이트](https://yeachan-heo.github.io/oh-my-claudecode-website)** - 인터랙티브 가이드와 예제
- **[5시간 한도 가드](tools/five-hour-guard/README.md)** - Claude 구독 하나로 여러 세션을 돌릴 때 쓰는 옵트인 도구. 5시간 한도에 가까워지면 도구 호출을 멈추고 한도가 초기화되면 다시 이어 갑니다(기본으로 설치되지 않음)
- **[마이그레이션 가이드](docs/MIGRATION.md)** - v4.x에서 업그레이드
- **[아키텍처](docs/ARCHITECTURE.md)** - 내부 작동 원리
- **[성능 모니터링](docs/PERFORMANCE-MONITORING.md)** - 에이전트 추적, 디버깅, 최적화
- **[모델 × 에이전트 호환성 매트릭스](docs/agents/model-compatibility.md)** - 에이전트마다 어떤 모델을 짝지을지 안내 (premium / balanced / budget 프리셋)
- **[보안 가이드](SECURITY.md)** - 엔터프라이즈 배포와 보안 강화

---

## 요구사항

- [Claude Code](https://docs.anthropic.com/claude-code) CLI
- Claude Max/Pro 구독 또는 Anthropic API 키

### 플랫폼과 tmux

`omc team`, 속도 제한 감지 같은 OMC 기능에는 **tmux**가 필요합니다:

| 플랫폼         | tmux 제공                                                 | 설치                    |
| -------------- | --------------------------------------------------------- | ----------------------- |
| macOS          | [tmux](https://github.com/tmux/tmux)                      | `brew install tmux`     |
| Ubuntu/Debian  | tmux                                                      | `sudo apt install tmux` |
| Fedora         | tmux                                                      | `sudo dnf install tmux` |
| Arch           | tmux                                                      | `sudo pacman -S tmux`   |
| Windows        | [psmux](https://github.com/marlocarlo/psmux) (네이티브)   | `winget install psmux`  |
| Windows (WSL2) | tmux (WSL 내부)                                           | `sudo apt install tmux` |

> **Windows 사용자:** [psmux](https://github.com/marlocarlo/psmux)는 tmux 호환 명령 76개를 지원하는 Windows용 네이티브 `tmux` 바이너리입니다. WSL이 필요 없습니다.
>
> **Windows Node.js 버전 (프로바이더 실행):** Windows에서 프로바이더 프로세스를 실행할 때는 **Node 22 이상(또는 21.7 이상)** 버전을 권장합니다. Node 20의 libuv 1.46은 이름만 적힌 자식 프로세스 실행 파일을 현재 작업 디렉터리에서 찾을 수 있어, 예상치 못한 동작이 생길 수 있습니다. 자세한 내용은 [#4746](https://github.com/Yeachan-Heo/oh-my-claudecode/issues/4746)을 참고하세요.

### 선택사항: 멀티 AI 오케스트레이션

OMC는 교차 검증과 디자인 일관성을 위해 외부 AI 제공자를 선택적으로 활용할 수 있습니다. **필수가 아닙니다** — OMC는 이것들 없이도 완벽하게 작동합니다.

| 제공자                                                                  | 설치                                                         | 활용                                                                      |
| ----------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------- |
| [Antigravity CLI](https://antigravity.google) (`agy`)                   | [공식 안내](https://antigravity.google)에 따라 설치 (`agy` 바이너리 제공) | 디자인 리뷰, UI 일관성 — Gemini CLI의 후속으로 Google이 내놓은 도구 |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli)               | `npm install -g @google/gemini-cli`                          | 디자인 리뷰, UI 일관성 (1M 토큰 컨텍스트) — 엔터프라이즈/API 키 접근은 영향 없음 |
| [Codex CLI](https://github.com/openai/codex)                            | `npm install -g @openai/codex`                               | 아키텍처 검증, 코드 리뷰 교차 확인                                        |
| [Grok Build](https://build.grok.com)                                    | build.grok.com에서 다운로드 (`~/.grok/bin/grok`에 `grok` 설치) | 코드 리뷰, 분석 교차 검증                                               |

> **Gemini CLI에서 옮겨 오는 경우:** Google 발표에 따르면 Gemini CLI는 Antigravity CLI(`agy`)로 대체되고 있습니다. [공식 Antigravity 문서](https://antigravity.google)를 참고하세요. 예전에 `gemini`를 쓰던 곳에는 `omc team N:antigravity`와 `omc ask antigravity`를 쓰면 됩니다. 헤드리스 `agy`는 macOS, Linux, Windows에서 지원됩니다.

**비용:** 3개 Pro 플랜 (Claude + Antigravity/Gemini + ChatGPT)으로 월 ~$60에 모든 것을 커버합니다.

---

## 문의

문의, 협업, 취재: [contact@layofflabs.com](mailto:contact@layofflabs.com)

## 라이선스

MIT

---

<div align="center">

**영감을 받은 프로젝트:** [oh-my-opencode](https://github.com/code-yeongyu/oh-my-opencode) • [claude-hud](https://github.com/ryanjoachim/claude-hud) • [Superpowers](https://github.com/obra/superpowers) • [everything-claude-code](https://github.com/affaan-m/everything-claude-code) • [Ouroboros](https://github.com/Q00/ouroboros)

**학습 곡선 제로. 최대 파워.**

</div>

<!-- OMC:FEATURED-CONTRIBUTORS:START -->
## OmC 기여자들의 주요 프로젝트

역대 OMC 기여자의 개인 저장소 중 포크·보관(archived) 저장소를 제외하고 GitHub 스타 100개 이상인 상위 저장소입니다.

- [@Yeachan-Heo](https://github.com/Yeachan-Heo) — [oh-my-claudecode](https://github.com/Yeachan-Heo/oh-my-claudecode) (⭐ 40k)
- [@junhoyeo](https://github.com/junhoyeo) — [tokscale](https://github.com/junhoyeo/tokscale) (⭐ 5.8k)
- [@psmux](https://github.com/psmux) — [psmux](https://github.com/psmux/psmux) (⭐ 3.8k)
- [@devswha](https://github.com/devswha) — [ovis](https://github.com/devswha/ovis) (⭐ 1.6k)
- [@MeroZemory](https://github.com/MeroZemory) — [ida-multi-mcp](https://github.com/MeroZemory/ida-multi-mcp) (⭐ 467)
- [@GeiserX](https://github.com/GeiserX) — [awesome-spain](https://github.com/GeiserX/awesome-spain) (⭐ 362)
- [@BowTiedSwan](https://github.com/BowTiedSwan) — [buildflow](https://github.com/BowTiedSwan/buildflow) (⭐ 296)
- [@J-Pster](https://github.com/J-Pster) — [Psters_AI_Workflow](https://github.com/J-Pster/Psters_AI_Workflow) (⭐ 289)
- [@alohays](https://github.com/alohays) — [awesome-visual-representation-learning-with-transformers](https://github.com/alohays/awesome-visual-representation-learning-with-transformers) (⭐ 271)
- [@HaD0Yun](https://github.com/HaD0Yun) — [Doyunha-Gopeak](https://github.com/HaD0Yun/Doyunha-Gopeak) (⭐ 270)
- [@changeroa](https://github.com/changeroa) — [StyleGallery](https://github.com/changeroa/StyleGallery) (⭐ 265)
- [@jcwleo](https://github.com/jcwleo) — [random-network-distillation-pytorch](https://github.com/jcwleo/random-network-distillation-pytorch) (⭐ 264)
- [@HwangTaehyun](https://github.com/HwangTaehyun) — [github-repository-contribution-stats](https://github.com/HwangTaehyun/github-repository-contribution-stats) (⭐ 241)
- [@shaun0927](https://github.com/shaun0927) — [openchrome](https://github.com/shaun0927/openchrome) (⭐ 235)
- [@emgeee](https://github.com/emgeee) — [mean-tutorial](https://github.com/emgeee/mean-tutorial) (⭐ 199)
- [@anduinnn](https://github.com/anduinnn) — [HiFiNi-Auto-CheckIn](https://github.com/anduinnn/HiFiNi-Auto-CheckIn) (⭐ 172)
- [@Znuff](https://github.com/Znuff) — [consolas-powerline](https://github.com/Znuff/consolas-powerline) (⭐ 146)

<!-- OMC:FEATURED-CONTRIBUTORS:END -->

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Yeachan-Heo/oh-my-claudecode&type=date&legend=top-left)](https://www.star-history.com/#Yeachan-Heo/oh-my-claudecode&type=date&legend=top-left)

## 💖 이 프로젝트 후원하기

Oh-My-ClaudeCode가 당신의 워크플로우에 도움이 된다면, 후원을 고려해주세요:

[![Sponsor on GitHub](https://img.shields.io/badge/Sponsor-❤️-red?style=for-the-badge&logo=github)](https://github.com/sponsors/Yeachan-Heo)

### 왜 후원해야 하나요?

- 활발한 개발 유지
- 후원자를 위한 우선 지원
- 로드맵 및 기능에 영향력 행사
- 무료 오픈소스 유지 지원

### 다른 도움 방법

- ⭐ 리포지토리에 Star 주기
- 🐛 버그 리포트
- 💡 기능 제안
- 📝 코드 기여

## GEO 가시성 벤치마크

OmC에는 LLM 적중률(hit rate), MRR, 점유율(share of voice), 인용을 측정하는 [`geobench`](https://github.com/NomaDamas/geobench) 제품 스펙이 들어 있습니다.

- 스펙: [`geobench/oh-my-claudecode.yaml`](geobench/oh-my-claudecode.yaml)
- 실행 가이드(runbook): [`docs/geobench.md`](docs/geobench.md)
