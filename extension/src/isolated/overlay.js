/**
 * Gemini Scroll Lock — 인디케이터 오버레이 (ISOLATED world).
 *
 * closed shadow DOM 안에 그리므로 Gemini의 CSS와 서로 간섭하지 않는다.
 * 이 파일은 UI만 담당하고, 실제 통신은 bridge.js가 한다.
 * (window.__GSL_OVERLAY__는 isolated world 전역이라 페이지 스크립트에서 보이지 않는다.)
 */
(() => {
  'use strict';

  if (window.top !== window) return; // 인디케이터는 최상위 프레임에만

  // 호스트 자체를 고정 위치 요소로 둔다 — 페이지 레이아웃에 영향이 없고,
  // 바깥에서 위치/크기를 잡을 수 있어 접근성 도구와 자동화 테스트에서도 다룰 수 있다.
  const HOST_STYLE =
    'all:initial;position:fixed;right:24px;bottom:132px;z-index:2147483000;display:none;';

  const STYLE = `
    .wrap {
      font: 500 13px/1.35 "Google Sans", Roboto, -apple-system, "Segoe UI",
            "Apple SD Gothic Neo", "Malgun Gothic", sans-serif;
    }
    button {
      all: unset;
      box-sizing: border-box;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 9px 15px;
      border-radius: 999px;
      color: #fff;
      background: #1f1f22;
      border: 1px solid rgba(255, 255, 255, .14);
      box-shadow: 0 6px 20px rgba(0, 0, 0, .28);
      transition: transform .12s ease, background .12s ease, opacity .12s ease;
      user-select: none;
      white-space: nowrap;
    }
    button:hover { transform: translateY(-1px); }
    button:active { transform: translateY(0); }
    button:focus-visible { outline: 2px solid #8ab4f8; outline-offset: 2px; }
    .wrap[data-mode="new"] button {
      background: linear-gradient(135deg, #4f6bed, #8b5cf6);
      border-color: transparent;
    }
    .dot {
      width: 7px; height: 7px; border-radius: 50%;
      background: #fff; flex: none;
      animation: pulse 1.4s ease-in-out infinite;
    }
    .lock { font-size: 12px; line-height: 1; flex: none; }
    .hint { opacity: .62; font-weight: 400; }
    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50%      { opacity: .35; transform: scale(.72); }
    }
    @media (prefers-reduced-motion: reduce) {
      .dot { animation: none; }
      button { transition: none; }
    }
    @media (prefers-color-scheme: light) {
      button { background: #fff; color: #1f1f22; border-color: rgba(0, 0, 0, .12); }
      .wrap[data-mode="new"] button { color: #fff; }
      .dot { background: currentColor; }
    }
  `;

  let host = null;
  let wrap = null;
  let button = null;
  let onAction = () => {};

  let visible = false;
  let state = { enabled: true, locked: false, newContent: false };
  let showIndicator = true;

  function build() {
    if (host) return true;
    const parent = document.body || document.documentElement;
    if (!parent) return false;

    host = document.createElement('div');
    host.id = 'gemini-scroll-lock-indicator';
    host.style.cssText = HOST_STYLE;

    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = STYLE;

    wrap = document.createElement('div');
    wrap.className = 'wrap';
    button = document.createElement('button');
    button.type = 'button';
    button.addEventListener('click', () => onAction(wrap.dataset.mode));

    wrap.appendChild(button);
    root.append(style, wrap);
    parent.appendChild(host);
    return true;
  }

  const text = (value) => document.createTextNode(value);

  function render() {
    const show = showIndicator && state.enabled && state.locked;
    if (!show && !host) return; // 보여줄 게 없으면 DOM도 만들지 않는다
    if (!build()) return;

    host.style.display = show ? 'block' : 'none';
    if (!show) {
      visible = false;
      return;
    }

    const mode = state.newContent ? 'new' : 'held';
    wrap.dataset.mode = mode;
    button.textContent = '';

    if (mode === 'new') {
      const dot = document.createElement('span');
      dot.className = 'dot';
      button.append(dot, text('새 답변 생성 중 · 맨 아래로'));
      button.title = '잠금을 풀고 맨 아래로 이동합니다';
      button.setAttribute('aria-label', '새 답변이 생성 중입니다. 맨 아래로 이동');
    } else {
      const lock = document.createElement('span');
      lock.className = 'lock';
      lock.textContent = '🔒';
      const hint = document.createElement('span');
      hint.className = 'hint';
      hint.textContent = '해제';
      button.append(lock, text('스크롤 고정됨'), hint);
      button.title = '스크롤 고정을 해제합니다 (Alt+L)';
      button.setAttribute('aria-label', '스크롤 고정 해제');
    }
    visible = true;
  }

  function mount() {
    if (!host && (state.locked || visible)) render();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  }

  window.__GSL_OVERLAY__ = {
    /** MAIN world가 보내온 잠금 상태 반영 */
    update(next) {
      state = { ...state, ...next };
      render();
    },
    /** 사용자 설정 반영 */
    configure(settings) {
      showIndicator = settings.showIndicator !== false;
      render();
    },
    /** 클릭 핸들러 등록: mode === 'new' | 'held' */
    onAction(handler) {
      onAction = handler;
    },
  };
})();
