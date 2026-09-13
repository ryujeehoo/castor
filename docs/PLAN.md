# Gemini Scroll Lock — 개발 계획

## 1. 문제 정의

Gemini 웹(`gemini.google.com`)은 답변을 스트리밍하는 동안 대화 스크롤 컨테이너를
계속 맨 아래로 강제 이동시킨다. 그래서 다음 상황에서 읽기가 불가능해진다.

1. 질문 A를 던진다 → 답변이 오래 걸린다.
2. 답변을 안 읽고 질문 B를 던진다.
3. 질문 A의 답변을 읽으려고 위로 스크롤한다.
4. 질문 B의 답변이 생성되는 동안 **화면이 계속 맨 아래로 끌려 내려간다.**

즉, "사용자가 의도적으로 위로 올라간 상태"에서 발생하는 **프로그램적(programmatic)
아래 방향 스크롤**만 선택적으로 차단하면 문제가 해결된다.

## 2. 목표 / 비목표

### 목표
- 사용자가 위로 스크롤하면 스트리밍 중에도 그 위치가 **고정**된다.
- 고정 중에도 새 답변이 생성되고 있음을 알 수 있고, 한 번의 클릭으로 맨 아래로 복귀한다.
- 사용자가 직접 맨 아래까지 스크롤하면 다시 원래의 "따라가기" 동작으로 자동 복귀한다.
- Gemini의 DOM 구조가 바뀌어도 쉽게 깨지지 않는다(셀렉터 의존 최소화).
- 켜고/끄기, 민감도 조절이 가능하다.

### 비목표
- Gemini의 내부 API 후킹, 네트워크 가로채기, 응답 내용 수정 — 하지 않는다.
- 데이터 수집/전송 — 하지 않는다. 저장하는 것은 사용자의 설정값뿐이다.
- Firefox/Safari 동시 지원 — 1차 목표는 Chrome/Edge(Chromium MV3). 코드 구조는
  포팅 가능하게 두되 이번 범위 밖.

## 3. 핵심 기술 판단

### 3.1 왜 MAIN world 인가
Chrome 확장의 content script는 기본적으로 **isolated world**에서 실행된다.
거기서 `Element.prototype.scrollTo`를 바꿔도 **페이지 자신의 JS에는 아무 영향이 없다.**
따라서 스크롤 API를 실제로 가로채려면 MV3의 `"world": "MAIN"` content script가 필요하다
(Chrome 111+). 그리고 페이지 스크립트보다 먼저 패치해야 하므로 `"run_at": "document_start"`.

MAIN world 스크립트는 `chrome.*` API를 쓸 수 없다. 그래서 설정값 전달과 UI를 담당하는
**isolated world 브리지**를 따로 두고 `window.postMessage`로 연결한다.

### 3.2 무엇을 가로채는가
Gemini가 바닥으로 끌어내리는 데 쓸 수 있는 경로를 모두 덮는다.

| 경로 | 처리 |
| --- | --- |
| `el.scrollTop = N` | `Element.prototype.scrollTop` setter 패치 |
| `el.scrollTo(...)` / `el.scroll(...)` | 프로토타입 메서드 패치 |
| `el.scrollBy(...)` | 상대 이동 → 절대 목표로 환산 후 판정 |
| `el.scrollIntoView(...)` / `scrollIntoViewIfNeeded` | 조상 중 잠긴 스크롤러가 있고 대상이 화면 아래면 차단 |
| `window.scrollTo/scrollBy/scroll` | `document.scrollingElement` 기준으로 동일 판정 |
| `focus()`로 인한 자동 스크롤 | 잠금 중에는 `preventScroll: true` 강제 |
| 위 어느 것도 아닌 경로 | `scroll` 이벤트 감시 → 앵커 위치로 되돌리는 안전망 |

**차단 조건은 항상 "아래 방향 이동"만이다.** 위로 가는 프로그램적 스크롤(예: 인용
클릭)은 그대로 통과시킨다.

### 3.3 사용자 스크롤 vs 프로그램 스크롤 구분
`scroll` 이벤트만으로는 구분이 안 된다. 그래서 입력 이벤트로 "사용자 의도 창(window)"을 만든다.

- `wheel`, `touchmove`, 스크롤 키(`ArrowUp/Down`, `PageUp/Down`, `Home/End`, `Space`),
  드래그 중 `mousemove`(스크롤바 드래그) → 최근 사용자 입력 시각 기록
- 최근 입력이 `gestureWindowMs`(기본 500ms) 이내면 그 스크롤은 사용자 것으로 본다
- 위 방향 제스처는 따로 기록해서, **잠금이 걸리기 전이라도 300ms 동안 아래 방향
  자동 스크롤을 선제 차단**한다 (휠을 올린 직후의 한 프레임 경합 방지)

### 3.4 잠금 상태 기계

```
                 사용자가 위로 스크롤 + 바닥과의 거리 > threshold
   [FOLLOW] ───────────────────────────────────────────────▶ [LOCKED]
      ▲                                                         │
      │  사용자가 직접 바닥 근처로 복귀 / FAB 클릭 /              │
      │  새 질문 전송 / Alt+L / 확장 끄기                        │
      └─────────────────────────────────────────────────────────┘
```

- **FOLLOW**: 아무것도 안 한다. Gemini의 기본 자동 따라가기 그대로.
- **LOCKED**: 아래 방향 프로그램 스크롤 차단 + 앵커(`anchorTop`) 유지.

잠금 **진입**은 "스크롤 위치가 감소했고 + 바닥에서 threshold 이상 떨어졌고 + 사용자
입력에 기인" 세 조건을 모두 만족할 때만. (smooth 스크롤 애니메이션 중간 프레임에
잘못 잠기는 것을 막기 위함)

잠금 **해제**는 사용자가 직접 바닥 근처로 내려온 경우에만 자동으로. 프로그램이
바닥으로 끌어내린 것은 해제 사유가 되지 않는다 — 그게 바로 우리가 막으려는 동작이다.

### 3.5 어떤 요소를 감시하는가 (셀렉터 비의존)
`infinite-scroller` 같은 Gemini 내부 태그명은 힌트로만 쓰고, 기본 판정은 형태 기반이다.

```
scrollHeight > clientHeight + 64                     넘치는가
  AND NOT closest(nav, aside, [role=navigation], …)  사이드바/메뉴가 아닌가
  AND clientWidth  >= min(400px, 뷰포트 너비의 60%)   충분히 넓은가
  AND clientHeight >= min(320px, 뷰포트 높이의 35%)   충분히 높은가
  AND 스크롤 가능(overflow-y: auto|scroll|overlay)
```

- **높이** 조건이 작은 드롭다운/자동완성 목록을 거른다.
- **너비** 조건이 대화 목록 사이드바를 거른다. 사이드바는 보통 280~320px로
  좁고 길다. 대화 로그는 화면에서 가장 넓은 스크롤 영역이다.
- **역할** 조건은 `nav`/`aside`/`[role=navigation]` 등을 이름과 무관하게 거른다.
  너비 조건이 통하지 않는 레이아웃(좁은 창의 오버레이 서랍)에 대한 보험이다.

사이드바를 잠그면 인디케이터가 엉뚱하게 뜰 뿐 아니라, 현재 대화를
`scrollIntoView`로 보여주는 동작까지 막게 된다.

오탐(사이드바를 잠금)은 성가신 정도지만 **누락(대화 로그를 못 알아봄)은 확장이
통째로 무용지물**이 된다. 그래서 제외 조건은 대화 로그가 걸릴 일이 없는 것들로만
좁게 잡는다. 판정 결과는 2초 캐시해서 `getComputedStyle` 호출 비용을 줄인다.

## 4. UX 설계

- **잠금 중 + 새 내용 생성됨** → 우측 하단에 `↓ 새 답변` 알약 버튼(맥동 점). 클릭하면
  잠금 해제 + 맨 아래로 부드럽게 이동.
- **잠금 중 + 새 내용 없음** → `🔒 스크롤 고정됨 · 해제` 작은 칩. 클릭하면 해제.
- **FOLLOW** → 아무것도 표시하지 않음.
- 오버레이는 **closed shadow DOM**에 넣어 페이지 CSS와 충돌하지 않게 한다.
- `Alt+L`로 수동 고정/해제 토글(현재 위치에 핀 고정).

## 5. 설정 항목 (`chrome.storage.sync`)

| 키 | 기본값 | 설명 |
| --- | --- | --- |
| `enabled` | `true` | 확장 전체 on/off |
| `bottomThreshold` | `80` | 바닥으로 간주할 여유 픽셀. 클수록 덜 민감 |
| `gestureWindowMs` | `500` | 사용자 입력으로 인정할 시간 창 |
| `releaseOnSubmit` | `true` | 새 질문을 보내면 고정 해제 |
| `showIndicator` | `true` | 우측 하단 인디케이터 표시 |
| `preventFocusScroll` | `true` | 고정 중 `focus()`로 인한 스크롤 방지 |
| `hotkey` | `true` | `Alt+L` 단축키 사용 |
| `debug` | `false` | 콘솔 디버그 로그 |

## 6. 작업 순서

1. 리포지터리 스캐폴딩 (`extension/`, `docs/`, `test/`, `tools/`)
2. `manifest.json` — MV3, `storage` 권한, host 권한은 `gemini.google.com`만
3. `src/main/scroll-guard.js` — 핵심 후킹 + 상태 기계 (가장 중요)
4. `src/isolated/overlay.js` — shadow DOM 인디케이터
5. `src/isolated/bridge.js` — 설정 로드/구독 + MAIN↔ISOLATED 메시징
6. `src/popup/*` — 설정 UI
7. `tools/make-icons.mjs` — 아이콘 PNG 생성 (외부 의존성 없이 zlib로 인코딩)
8. `test/mock-gemini.html` — 4가지 강제 스크롤 기법을 모두 쓰는 재현용 목업
9. `test/e2e.mjs` — Playwright로 확장을 실제 로드해 회귀 검증
10. `README.md` — 설치/사용/문제 해결

## 7. 검증 기준 (Definition of Done)

- [ ] 목업 페이지에서 확장 **없이는** 위로 올려도 3초 안에 바닥으로 끌려 내려간다(대조군).
- [ ] 확장 **있으면** 스트리밍 3초 동안 스크롤 위치가 ±8px 이내로 유지된다.
- [ ] 인디케이터 클릭 시 맨 아래로 이동하고 잠금이 풀린다.
- [ ] 사용자가 직접 바닥까지 내리면 다시 자동 따라가기로 복귀한다.
- [ ] 확장을 끄면 원래 동작과 100% 동일하다.
- [ ] 콘솔 에러 0건.

## 8. 위험 요소와 대응

| 위험 | 대응 |
| --- | --- |
| Gemini가 DOM/클래스명을 바꿈 | 셀렉터 의존을 힌트로만. 기본 판정은 형태 기반 |
| 프로토타입 패치가 다른 UI를 깨뜨림 | 차단 범위를 "잠긴 스크롤러의 아래 방향 이동"으로 한정. 팝업에서 즉시 off 가능 |
| smooth 스크롤 중간 프레임 오탐 | 잠금 진입에 "위로 이동 + 사용자 입력" 조건 요구 |
| 한글 IME 조합 중 Enter 오인식 | `isComposing` / `keyCode 229` 확인 |
| 전송 버튼 셀렉터가 빗나감 | 셀렉터는 빠른 길일 뿐. "클릭 후 입력창이 비워졌는가"로 폴백 |
| 잠긴 요소가 DOM에서 제거되어 누수 | 감시 타이머에서 `isConnected` 확인 후 정리 |
| MAIN/ISOLATED 로드 순서 경합 | MAIN이 `ready`를 쏘고, 브리지가 그때 설정을 재전송 |
