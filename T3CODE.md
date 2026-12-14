# T3 Code에서 Antigravity ACP 쓰기

T3 Code는 Google 공식 Antigravity ACP 에이전트를 바로 쓸 수 있습니다. 별도 ACP 어댑터나 프록시는 필요 없습니다. 이 프로젝트(`omp-antigravity-acp-provider`)는 OMP(Oh My Pi)용 어댑터이고, T3 Code는 공식 `agy acp`를 ACP 클라이언트로 직접 구동합니다.

## 설치

1. 에이전트가 돌 장비에 T3 Code를 설치합니다.
   - CLI: `curl -fsSL https://t3.codes/install.sh | sh` (이후 `t3` 명령)
   - 데스크톱 앱: https://t3.codes/download
2. `agy`가 그 장비 `PATH`에 있어야 합니다. 현재 기준(2026-12 실측) `agy 1.5.30`이 확인됐고, T3 Code는 1.5.1 이상(1.5.22+ 권장)을요구합니다.
   - `PATH`에 없으면 T3 Code 설정에서 managed runtime을 설치하거나, Provider 설정의 **Binary path**에 `agy` 실행 파일 경로를 지정하세요.
3. T3 Code 웹/데스크톱에서 **Settings → Providers**를 열고 환경을 골라 **Antigravity**를 활성화합니다.

## 로그인

- Provider 카드에서 **Sign in**을 눌러 Google 브라우저 로그인을 완료합니다. 원격이면 완료 페이지의 코드/URL을 T3 Code 코드 필드에 붙여넣습니다.
- 대안 인증: Gemini API key, Gemini Enterprise, Agent Platform/Vertex AI. key는 `settings.json` 밖에 저장되며, 환경변수 `GEMINI_API_KEY`가 인스턴스 설정을 덮어쓰지 않습니다.
- 모델 목록(Claude/GPT 포함 여부와 thinking level)은 로그인 계정의 플랜에 따라 자동으로 채워집니다. 목록에 없는 모델 ID는 **Custom models**로 추가할 수 있습니다.

## 다계정

계정마다 Antigravity 인스턴스를 하나씩 추가합니다. 런타임은 디스크를 공유하고, 로그인/히스토리는 인스턴스별로 유지됩니다. firebat의 cliproxy-antigravity 플러그인이 쓰는 `~/.agy-accounts` 다계정 홈과는 별개이므로, 두 경로를 같은 홈으로 쓰지 마세요.

## 주의: 긴 세션의 502 (`invalid client tool call`)

긴 도구 세션(수백 KB 프롬프트, 도구 수십~수백 개)에서 다음 502가 반복될 수 있습니다.

```
The model returned an invalid client tool call. No tool call was sent. Try the request again.
```

- 이 문구는 cliproxy-antigravity 플러그인이 `invalid_invoke`로 거부한 도구 호출에 붙습니다(로그: `rejected malformed client tool call (reason=invalid_invoke)`).
- firebat 실측(2026-12-14)에서는 502 6건 전부가 기본 `max_prompt_bytes`를 초과한 oversized 프롬프트 직후에 발생했습니다. 캡처된 실패 요청(541,290 bytes, 도구 94개)을 `max_prompt_bytes: 16777216`으로 상향한 뒤 재실행하면 HTTP 200으로 정상 응답했습니다.
- 완화: 프록시 설정에서 `max_prompt_bytes`를 실제 프롬프트 크기보다 크게 두세요(`0`이면 무제한이지만 agy가 꼬리를 잘라낼 수 있어 권장하지 않습니다). 클라이언트 쪽에서는 `/compact`로 히스토리를 줄이는 것도 도움이 됩니다.
- 이 502는 시작한 뒤 몇 분이 지나서야 나타나는 경우가 있어 타임아웃으로 보일 수 있습니다. 모델명이 `muse-ember-1.1`이어도 실제 경로는 다를 수 있으니, 게이트웨이 로그의 모델명을 먼저 확인하세요(해당 스레드의 실측에서는 hydrogen 경로 6건, muse-ember 0건).

## 참고

- T3 Code 공식 문서: https://github.com/pingdotgg/t3code (Antigravity / ACP provider)
- 이 저장소는 OMP 전용 어댑터입니다. T3 Code에서는 공식 `agy acp`를 ACP provider로 직접 등록하는 경로를 쓰세요.
