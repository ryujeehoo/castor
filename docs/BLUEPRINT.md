# Gemini Scroll Lock — 청사진 (아키텍처)

## 1. 파일 구조

```
castor/
├── extension/                     ← 크롬에 로드하는 실제 확장 (이 폴더만 배포됨)
│   ├── manifest.json
│   ├── icons/icon{16,32,48,128}.png
│   └── src/
│       ├── common/defaults.js     ← 설정 기본값 (ISOLATED + popup 공용)
│       ├── main/scroll-guard.js   ← [MAIN world] 스크롤 API 후킹 + 상태 기계
│       ├── isolated/overlay.js    ← [ISOLATED] shadow DOM 인디케이터
│       ├── isolated/bridge.js     ← [ISOLATED] storage ↔ MAIN world 브리지
│       └── popup/popup.{html,css,js}
├── docs/{PLAN,BLUEPRINT}.md
├── test/{mock-gemini.html,serve.mjs,e2e.mjs}
└── tools/make-icons.mjs
```

## 2. 실행 컨텍스트와 데이터 흐름

```
┌────────────────────────── gemini.google.com 탭 ──────────────────────────┐
│                                                                          │
│  ┌── MAIN world (페이지와 같은 JS 힙) ───────────────────────────────┐   │
│  │  scroll-guard.js            document_start                        │   │
│  │  ┌──────────────────────────────────────────────────────────┐    │   │
│  │  │ 1. 네이티브 참조 보관 (scrollTo/scrollTop desc/focus ...)  │    │   │
│  │  │ 2. 프로토타입 패치 → shouldBlock() 게이트                  │    │   │
│  │  │ 3. 입력 이벤트 감시 → 사용자 의도 창                        │    │   │
│  │  │ 4. scroll 이벤트(capture) → 상태 기계 FOLLOW⇄LOCKED        │    │   │
│  │  │ 5. 300ms 워처 → 새 내용 감지 / 끊긴 요소 정리              │    │   │
│  │  └──────────────────────────────────────────────────────────┘    │   │
│  └───────────────▲──────────────────────────────┬───────────────────┘   │
│                  │ postMessage(toMain)          │ postMessage(toIso)     │
│                  │  settings / command          │  ready / state         │
│  ┌───────────────┴──────────────────────────────▼───────────────────┐   │
│  │  ISOLATED world (chrome.* 사용 가능)                              │   │
│  │  defaults.js → overlay.js → bridge.js                             │   │
│  │     · chrome.storage.sync 읽기 + onChanged 구독                    │   │
│  │     · closed shadow DOM 인디케이터 렌더                            │   │
│  └───────────────▲───────────────────────────────────────────────────┘   │
└──────────────────┼───────────────────────────────────────────────────────┘
                   │ chrome.storage.sync
          ┌────────┴─────────┐
          │  popup (설정 UI) │
          └──────────────────┘
```

> 서비스 워커는 두지 않는다. 필요한 기능이 전부 content script + popup으로 충분하고,
> 백그라운드가 없으면 그만큼 깨질 것이 줄어든다.

## 3. `scroll-guard.js` 내부 구조

### 3.1 모듈 구성

```
① 네이티브 캡처   native = { scrollTo, scroll, scrollBy, scrollIntoView,
                            scrollIntoViewIfNeeded, winScroll*, focus }
                  topDesc = getOwnPropertyDescriptor(Element.prototype,'scrollTop')
                  → 이후 내부에서 스크롤을 되돌릴 땐 반드시 네이티브를 쓴다
                    (패치된 함수를 다시 부르면 자기 자신에게 막힌다)

② 스크롤러 판정   isGuardable(el)  형태 기반(넘침/너비/높이) + 사이드바·메뉴
                                   제외 + 힌트 셀렉터, 2초 캐시

③ 상태 저장       states: WeakMap<Element, State>
                  State = { locked, anchor, last, height, newContent, selfScroll }
                  lockedEls: Set<Element>  (워처가 isConnected로 정리)

④ 제스처 추적     lastGesture / lastUpwardGesture 타임스탬프
                  userDriven()   = now - lastGesture       < gestureWindowMs
                  upwardIntent() = now - lastUpwardGesture < 300ms

⑤ 차단 판정       shouldBlock(el, targetTop)
⑥ 프로토타입 패치 ⑤를 게이트로 사용
⑦ 상태 기계       onScroll(e)
⑧ 워처            300ms 간격, 잠긴 것이 있을 때만 동작
⑨ 메시징          postMessage 기반 settings/command 수신, state/ready 송신
```

### 3.2 차단 판정 (핵심 로직)

```js
shouldBlock(el, targetTop):
    if (!settings.enabled)             return false
    locked = states.get(el)?.locked
    if (!locked):
        // 아직 잠기진 않았지만 방금 위로 올리는 제스처가 있었다 → 선제 차단
        if (!upwardIntent() || !isGuardable(el)) return false
    if (targetTop <= el.scrollTop + 1)  return false   // 위로 가는 건 허용
    return true                                         // 아래로 끌어내리기 → 차단
```

두 줄 요약: **잠겨 있거나 방금 위로 올렸다면, 아래로 내리는 프로그램적 스크롤만 막는다.**

### 3.3 상태 기계 (`onScroll`)

```js
onScroll(el):
    if (state.selfScroll) { state.selfScroll = false; return }   // 되돌리기 재진입 방지

    top  = el.scrollTop
    dist = el.scrollHeight - el.clientHeight - top
    up   = top < state.last - 1

    if (state.locked):
        if (userDriven()):
            dist <= threshold ?  release(el)      // 사용자가 직접 바닥 복귀 → 해제
                              :  state.anchor = top
        else:
            top > state.anchor + 1 ? restore(el)  // 새어 들어온 강제 스크롤 → 되돌림
                                   : state.anchor = top
    else if (up && dist > threshold && userDriven()):
        engage(el, top)                            // 잠금

    state.last = el.scrollTop
```

`restore()`는 안전망이다. 정상 동작에서는 ⑥의 프로토타입 패치가 **동기적으로** 막기
때문에 화면이 흔들리지 않는다. `restore()`가 자주 찍히면(=debug 로그) 아직 덮지 못한
스크롤 경로가 있다는 신호다.

### 3.4 해제 트리거

| 트리거 | 감지 방법 |
| --- | --- |
| 사용자가 바닥 근처로 복귀 | `onScroll`에서 `dist <= threshold && userDriven()` |
| 인디케이터 클릭 | overlay → bridge → MAIN `command: jumpToBottom` |
| 새 질문 전송 | 아래 3경로 중 하나 (셀렉터 추측이 빗나가도 살아남게) |
| &nbsp;&nbsp;① 셀렉터 | 클릭 경로(`composedPath`)에 전송 버튼처럼 생긴 것이 있음 |
| &nbsp;&nbsp;② 입력창 Enter | 내용이 있는 입력창에서 Enter (IME 조합 제외) |
| &nbsp;&nbsp;③ 입력창 비워짐 | 클릭 후 1초 안에 입력창이 비면 전송으로 본다 |
| `Alt+L` | MAIN world keydown 캡처 |
| 확장 off | `settings.enabled=false` 수신 시 `releaseAll()` |
| 요소가 DOM에서 제거 | 워처의 `isConnected` 검사 |

## 4. 메시지 프로토콜

`window.postMessage`, `targetOrigin`은 `location.origin`(불가 시 `*`).
전달 내용은 설정값과 잠금 상태뿐이라 민감 정보가 없다.

```
ISOLATED → MAIN   { __gsl:'toMain', type:'settings', payload:{...} }
                  { __gsl:'toMain', type:'command',  action:'jumpToBottom'|'toggleLock' }

MAIN → ISOLATED   { __gsl:'toIso',  type:'ready' }
                  { __gsl:'toIso',  type:'state', payload:{enabled,locked,newContent} }
```

로드 순서 경합 대응: MAIN은 설치 직후 `ready`를 보내고, 브리지는 `ready`를 받으면
현재 설정을 (다시) 보낸다. 브리지가 먼저 떠도 MAIN이 뒤에 `ready`로 재요청하므로 안전.

## 5. 권한 최소화

```json
"permissions":      ["storage"]
"host_permissions": ["https://gemini.google.com/*"]
```

- 탭/네트워크/클립보드 권한 없음, 원격 코드 없음, 외부 전송 없음.
- 저장하는 것은 8개 설정값뿐.

## 6. 테스트 전략

| 층 | 대상 | 방법 |
| --- | --- | --- |
| 재현 | 강제 스크롤 4종(`scrollTop=`, `scrollTo`, `scrollIntoView`, `window.scrollTo`) | `test/mock-gemini.html` |
| 대조군 | 확장 없이 → 반드시 끌려 내려가야 함 | Playwright, 확장 미로드 |
| 실험군 | 확장 로드 → 위치 유지 | Playwright + `--load-extension` (xvfb) |
| 복귀 | 인디케이터 클릭 → 바닥 이동 + 해제 | Playwright |
| 무해성 | 확장 off → 대조군과 동일 | Playwright |

Playwright는 사전 설치된 Chromium(`/opt/pw-browsers/chromium-1194/chrome-linux/chrome`)을
`executablePath`로 직접 지정하고, 확장 로드를 위해 `launchPersistentContext` + `xvfb-run`을 쓴다.
테스트용으로 `matches`에 `http://localhost/*`를 추가한 **임시 복사본**을 만들어 로드하므로
배포 매니페스트는 `gemini.google.com`만 가리킨 채로 유지된다.
