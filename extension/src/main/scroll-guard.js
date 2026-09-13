/**
 * Gemini Scroll Lock — MAIN world guard.
 *
 * 페이지와 같은 JS 힙에서 실행된다(manifest의 "world": "MAIN"). 그래야 Gemini 자신이
 * 부르는 스크롤 API를 실제로 가로챌 수 있다. chrome.* API는 여기서 쓸 수 없으므로
 * 설정값은 ISOLATED world 브리지가 postMessage로 넣어준다.
 *
 * 한 줄 요약: "사용자가 위로 올라가 있는 동안, 아래로 끌어내리는 프로그램적 스크롤만 막는다."
 */
(() => {
  'use strict';

  const INSTALL_FLAG = '__geminiScrollLockInstalled__';
  if (window[INSTALL_FLAG]) return;
  Object.defineProperty(window, INSTALL_FLAG, { value: true, configurable: true });

  // ---------------------------------------------------------------- settings
  // 브리지가 실제 설정을 보내주기 전까지 쓰는 폴백. common/defaults.js와 값을 맞출 것.
  const FALLBACK = {
    enabled: true,
    bottomThreshold: 80,
    gestureWindowMs: 500,
    releaseOnSubmit: true,
    showIndicator: true,
    preventFocusScroll: true,
    hotkey: true,
    debug: false,
  };
  let settings = { ...FALLBACK };

  const log = (...args) => {
    if (settings.debug) console.debug('%c[scroll-lock]', 'color:#7c6cf0', ...args);
  };

  // ------------------------------------------------------- native references
  // 되돌리기/강제 이동은 반드시 네이티브를 통해야 한다. 패치된 함수를 다시 부르면
  // 우리 자신의 차단 로직에 막힌다.
  const EP = Element.prototype;
  const HP = HTMLElement.prototype;
  const native = {
    scrollTo: EP.scrollTo,
    scroll: EP.scroll,
    scrollBy: EP.scrollBy,
    scrollIntoView: EP.scrollIntoView,
    scrollIntoViewIfNeeded: EP.scrollIntoViewIfNeeded,
    winScrollTo: window.scrollTo,
    winScroll: window.scroll,
    winScrollBy: window.scrollBy,
    focus: HP.focus,
  };
  const topDesc = Object.getOwnPropertyDescriptor(EP, 'scrollTop');
  const getTop = (el) => topDesc.get.call(el);
  const setTop = (el, value) => topDesc.set.call(el, value);

  // ----------------------------------------------------- scroller detection
  // Gemini 내부 태그명은 힌트로만 쓴다. 기본 판정은 "생김새"다 — DOM이 바뀌어도 살아남게.
  const SCROLLER_HINTS = [
    'infinite-scroller',
    '.chat-window',
    '.chat-history',
    '#chat-history',
    '[role="log"]',
    'main',
  ].join(',');
  // 대화 로그가 아닌 스크롤 영역. 여기 걸리면 감시하지 않는다.
  // 특히 대화 목록 사이드바 — 페이지가 사이드바를 아래로 밀어내는 일은 없으므로
  // 잠가봐야 얻는 게 없고, 현재 대화를 scrollIntoView로 보여주는 동작만 막게 된다.
  const NON_CONTENT_SCROLLERS = [
    'nav',
    'aside',
    '[role="navigation"]',
    '[role="complementary"]',
    '[role="listbox"]',
    '[role="menu"]',
    '[role="menubar"]',
    '[role="tree"]',
    'mat-sidenav',
    'bard-sidenav',
    'side-navigation',
  ].join(',');

  const MIN_OVERFLOW = 64; // 이만큼은 넘쳐야 "스크롤되는 영역"으로 본다
  const MIN_WIDTH_PX = 400; // 사이드바(보통 280~320px)보다는 확실히 넓어야 한다
  const MIN_WIDTH_RATIO = 0.6; // 창이 좁을 땐 절대값 대신 비율로 낮춰 잡는다
  const MIN_HEIGHT_PX = 320; // 작은 드롭다운/자동완성 목록 제외
  const MIN_HEIGHT_RATIO = 0.35;
  const GUARD_CACHE_MS = 2000;
  const guardCache = new WeakMap();

  function isGuardable(el) {
    if (!(el instanceof Element)) return false;

    const now = performance.now();
    const cached = guardCache.get(el);
    if (cached && now - cached.at < GUARD_CACHE_MS) return cached.value;

    const value = evaluateGuardable(el);
    guardCache.set(el, { value, at: now });
    return value;
  }

  /**
   * 감시할 가치가 있는 스크롤러인가.
   *
   * 오탐(사이드바를 잠금)은 성가신 정도지만, 누락(대화 로그를 못 알아봄)은 확장이
   * 통째로 무용지물이 된다는 뜻이다. 그래서 제외 조건은 대화 로그가 걸릴 일이
   * 없는 것들로만 좁게 잡는다.
   */
  function evaluateGuardable(el) {
    if (el.scrollHeight - el.clientHeight <= MIN_OVERFLOW) return false;
    if (isNavigationChrome(el)) return false;

    // 대화 로그는 화면에서 가장 넓은 스크롤 영역이다. 좁고 긴 세로 목록은 사이드바다.
    if (el.clientWidth < Math.min(MIN_WIDTH_PX, window.innerWidth * MIN_WIDTH_RATIO)) return false;
    if (el.clientHeight < Math.min(MIN_HEIGHT_PX, window.innerHeight * MIN_HEIGHT_RATIO)) return false;

    if (
      el === document.scrollingElement ||
      el === document.documentElement ||
      el === document.body
    ) {
      return true;
    }
    if (/auto|scroll|overlay/.test(getComputedStyle(el).overflowY)) return true;

    try {
      return el.matches(SCROLLER_HINTS);
    } catch {
      return false; // 셀렉터를 못 쓰는 요소
    }
  }

  function isNavigationChrome(el) {
    try {
      return Boolean(el.closest(NON_CONTENT_SCROLLERS));
    } catch {
      return false;
    }
  }

  const distanceFromBottom = (el) => el.scrollHeight - el.clientHeight - getTop(el);

  // -------------------------------------------------------------- lock state
  /** @type {WeakMap<Element, {locked:boolean,anchor:number,last:number,height:number,newContent:boolean,selfScroll:boolean}>} */
  const states = new WeakMap();
  /** 잠긴 요소들. 워처가 isConnected로 정리하므로 누수되지 않는다. */
  const lockedEls = new Set();

  function stateOf(el) {
    let st = states.get(el);
    if (!st) {
      st = {
        locked: false,
        anchor: getTop(el),
        last: getTop(el),
        height: el.scrollHeight,
        newContent: false,
        selfScroll: false,
      };
      states.set(el, st);
    }
    return st;
  }

  // ---------------------------------------------------------- user gestures
  // scroll 이벤트만으로는 사용자/프로그램을 구분할 수 없다. 입력 이벤트로 시간 창을 만든다.
  const UPWARD_INTENT_MS = 300;
  let lastGesture = -Infinity;
  let lastUpwardGesture = -Infinity;

  function markGesture(upward) {
    const now = performance.now();
    lastGesture = now;
    if (upward) lastUpwardGesture = now;
  }
  const userDriven = () => performance.now() - lastGesture < settings.gestureWindowMs;
  const upwardIntent = () => performance.now() - lastUpwardGesture < UPWARD_INTENT_MS;

  const UP_KEYS = new Set(['ArrowUp', 'PageUp', 'Home']);
  const DOWN_KEYS = new Set(['ArrowDown', 'PageDown', 'End', ' ', 'Spacebar']);

  const listen = (type, fn) =>
    window.addEventListener(type, fn, { capture: true, passive: true });

  listen('wheel', (e) => markGesture(e.deltaY < 0));
  listen('keydown', (e) => {
    if (UP_KEYS.has(e.key)) markGesture(true);
    else if (DOWN_KEYS.has(e.key)) markGesture(false);
  });

  // touchstart는 기준 좌표만 잡는다. 단순 탭까지 "사용자 스크롤"로 세면 안 된다.
  let touchY = 0;
  listen('touchstart', (e) => {
    touchY = e.touches[0] ? e.touches[0].clientY : 0;
  });
  listen('touchmove', (e) => {
    const y = e.touches[0] ? e.touches[0].clientY : touchY;
    markGesture(y > touchY); // 손가락이 아래로 = 내용은 위로
    touchY = y;
  });

  // 스크롤바 클릭/드래그, 선택 드래그 오토스크롤.
  // 평범한 버튼 클릭까지 "사용자 스크롤"로 오인하지 않도록 스크롤바 영역만 인정한다.
  let dragY = 0;
  listen('mousedown', (e) => {
    dragY = e.clientY;
    const t = e.target;
    if (t instanceof Element && (e.offsetX > t.clientWidth || e.offsetY > t.clientHeight)) {
      markGesture(false);
    }
  });
  listen('mousemove', (e) => {
    if (!e.buttons) return;
    markGesture(e.clientY < dragY);
    dragY = e.clientY;
  });

  // ------------------------------------------------------------ block gate
  /**
   * 이 스크롤 요청을 막아야 하는가.
   * 잠겨 있거나(또는 방금 위로 올리는 제스처가 있었고 감시 대상이거나),
   * 그리고 요청이 "아래로" 가는 것일 때만 막는다.
   */
  function shouldBlock(el, targetTop) {
    if (!settings.enabled) return false;
    if (!(el instanceof Element)) return false;

    const st = states.get(el);
    if (!st || !st.locked) {
      if (!upwardIntent() || !isGuardable(el)) return false;
    }
    return targetTop > getTop(el) + 1;
  }

  /** scrollTo/scrollBy 인자를 절대 목표 scrollTop으로 환산. 알 수 없으면 null. */
  function targetTopOf(el, args, relative) {
    let top;
    const first = args[0];
    if (first !== null && typeof first === 'object') {
      if (!('top' in first)) return null;
      top = Number(first.top);
    } else if (args.length >= 2) {
      top = Number(args[1]);
    } else {
      return null;
    }
    if (!Number.isFinite(top)) return null;
    return relative ? getTop(el) + top : top;
  }

  /** scrollIntoView: 조상 중 잠긴 스크롤러가 있고, 대상이 그 아래로 벗어나 있으면 차단. */
  function intoViewBlocked(el) {
    if (!settings.enabled) return false;
    let node = parentOf(el);
    const targetRect = el.getBoundingClientRect();

    while (node) {
      const st = states.get(node);
      const active = (st && st.locked) || (upwardIntent() && isGuardable(node));
      if (active) {
        const bottom =
          node === document.scrollingElement || node === document.documentElement
            ? window.innerHeight
            : node.getBoundingClientRect().bottom;
        if (targetRect.bottom > bottom - 1) return true; // 보이려면 아래로 내려야 함
      }
      node = parentOf(node);
    }
    return false;
  }

  function parentOf(node) {
    if (node.parentElement) return node.parentElement;
    const root = node.getRootNode();
    return root instanceof ShadowRoot ? root.host : null;
  }

  // ------------------------------------------------------- prototype patches
  let patched = false;

  function installPatches() {
    if (patched) return;
    patched = true;

    EP.scrollTo = function (...args) {
      const target = targetTopOf(this, args, false);
      if (target !== null && shouldBlock(this, target)) return log('blocked scrollTo', target);
      return native.scrollTo.apply(this, args);
    };
    EP.scroll = function (...args) {
      const target = targetTopOf(this, args, false);
      if (target !== null && shouldBlock(this, target)) return log('blocked scroll', target);
      return native.scroll.apply(this, args);
    };
    EP.scrollBy = function (...args) {
      const target = targetTopOf(this, args, true);
      if (target !== null && shouldBlock(this, target)) return log('blocked scrollBy', target);
      return native.scrollBy.apply(this, args);
    };
    EP.scrollIntoView = function (...args) {
      if (intoViewBlocked(this)) return log('blocked scrollIntoView');
      return native.scrollIntoView.apply(this, args);
    };
    if (native.scrollIntoViewIfNeeded) {
      EP.scrollIntoViewIfNeeded = function (...args) {
        if (intoViewBlocked(this)) return log('blocked scrollIntoViewIfNeeded');
        return native.scrollIntoViewIfNeeded.apply(this, args);
      };
    }

    Object.defineProperty(EP, 'scrollTop', {
      configurable: true,
      enumerable: topDesc.enumerable,
      get() {
        return topDesc.get.call(this);
      },
      set(value) {
        const target = Number(value);
        if (Number.isFinite(target) && shouldBlock(this, target)) return log('blocked scrollTop=', target);
        topDesc.set.call(this, value);
      },
    });

    const winGuard = (nativeFn, relative) =>
      function (...args) {
        const el = document.scrollingElement;
        if (el) {
          const target = targetTopOf(el, args, relative);
          if (target !== null && shouldBlock(el, target)) return log('blocked window scroll', target);
        }
        return nativeFn.apply(window, args);
      };
    window.scrollTo = winGuard(native.winScrollTo, false);
    window.scroll = winGuard(native.winScroll, false);
    window.scrollBy = winGuard(native.winScrollBy, true);

    // focus()는 대상 요소를 화면에 보이게 하려고 스크롤을 유발한다. 잠금 중에는 막는다.
    HP.focus = function (options) {
      if (settings.enabled && settings.preventFocusScroll && lockedEls.size > 0) {
        return native.focus.call(this, { ...(options || {}), preventScroll: true });
      }
      return native.focus.apply(this, arguments);
    };

    log('patches installed');
  }

  function uninstallPatches() {
    if (!patched) return;
    patched = false;

    EP.scrollTo = native.scrollTo;
    EP.scroll = native.scroll;
    EP.scrollBy = native.scrollBy;
    EP.scrollIntoView = native.scrollIntoView;
    if (native.scrollIntoViewIfNeeded) EP.scrollIntoViewIfNeeded = native.scrollIntoViewIfNeeded;
    Object.defineProperty(EP, 'scrollTop', topDesc);
    window.scrollTo = native.winScrollTo;
    window.scroll = native.winScroll;
    window.scrollBy = native.winScrollBy;
    HP.focus = native.focus;

    log('patches removed');
  }

  // ------------------------------------------------------------ state machine
  function engage(el, st, top) {
    if (st.locked) return;
    st.locked = true;
    st.anchor = top;
    st.height = el.scrollHeight;
    st.newContent = false;
    lockedEls.add(el);
    startWatcher();
    publishState();
    log('locked at', top);
  }

  function release(el, { toBottom = false } = {}) {
    const st = states.get(el);
    if (st) {
      st.locked = false;
      st.newContent = false;
      st.last = getTop(el);
    }
    lockedEls.delete(el);
    if (toBottom) scrollToBottom(el);
    publishState();
    log('released');
  }

  function releaseAll(options) {
    for (const el of [...lockedEls]) release(el, options);
    publishState();
  }

  function restore(el, st) {
    const before = getTop(el);
    st.selfScroll = true;
    setTop(el, st.anchor);
    // 위치가 실제로 바뀌지 않았다면 scroll 이벤트도 안 온다 → 플래그를 물고 있지 않게 해제
    if (getTop(el) === before) st.selfScroll = false;
    log('restored to anchor', st.anchor);
  }

  function scrollToBottom(el) {
    const st = stateOf(el);
    st.selfScroll = true;
    native.scrollTo.call(el, { top: el.scrollHeight, behavior: 'smooth' });
  }

  function onScroll(event) {
    if (!settings.enabled) return;
    const el = event.target === document ? document.scrollingElement : event.target;
    if (!(el instanceof Element)) return;

    let st = states.get(el);
    if (st && st.selfScroll) {
      // 우리가 되돌린 스크롤 — 재진입 방지
      st.selfScroll = false;
      st.last = getTop(el);
      return;
    }
    if (!st && !isGuardable(el)) return;
    if (!st) st = stateOf(el);

    const top = getTop(el);
    const distance = distanceFromBottom(el);
    const wentUp = top < st.last - 1;

    if (st.locked) {
      if (userDriven()) {
        if (distance <= settings.bottomThreshold) release(el);
        else st.anchor = top; // 잠긴 채로 사용자가 더 움직임 → 앵커 갱신
      } else if (top > st.anchor + 1) {
        restore(el, st); // 패치를 뚫고 들어온 강제 스크롤 → 안전망
      } else {
        st.anchor = top;
      }
    } else if (wentUp && distance > settings.bottomThreshold && userDriven()) {
      engage(el, st, top);
    }

    st.last = getTop(el);
  }
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });

  // ------------------------------------------------------------- new content
  // 잠긴 동안 내용이 늘어나는지만 보면 되므로 MutationObserver 없이 높이만 폴링한다.
  const WATCH_INTERVAL_MS = 300;
  let watcher = 0;

  function startWatcher() {
    if (watcher) return;
    watcher = setInterval(() => {
      if (!lockedEls.size) {
        clearInterval(watcher);
        watcher = 0;
        return;
      }
      let changed = false;
      for (const el of [...lockedEls]) {
        const st = states.get(el);
        if (!st || !el.isConnected) {
          lockedEls.delete(el);
          if (st) st.locked = false;
          changed = true;
          continue;
        }
        const height = el.scrollHeight;
        if (height > st.height + 4) {
          st.height = height;
          if (!st.newContent) {
            st.newContent = true;
            changed = true;
          }
        }
      }
      if (changed) publishState();
    }, WATCH_INTERVAL_MS);
  }

  // ------------------------------------------------------------- primary el
  function primaryScroller() {
    let best = null;
    for (const el of lockedEls) {
      if (!best || el.clientHeight > best.clientHeight) best = el;
    }
    if (best) return best;

    let candidates;
    try {
      candidates = document.querySelectorAll(SCROLLER_HINTS);
    } catch {
      candidates = [];
    }
    for (const el of candidates) {
      if (isGuardable(el) && (!best || el.clientHeight > best.clientHeight)) best = el;
    }
    return best || document.scrollingElement;
  }

  function jumpToBottom() {
    const el = primaryScroller();
    releaseAll();
    if (el) scrollToBottom(el);
  }

  function toggleLock() {
    if (lockedEls.size) {
      releaseAll();
      return;
    }
    const el = primaryScroller();
    if (el) engage(el, stateOf(el), getTop(el));
  }

  // -------------------------------------------------------- release triggers
  // 새 질문을 보내면 사용자는 보통 맨 아래를 보고 싶어 한다.
  const SEND_SELECTORS = [
    '[aria-label*="send" i]',
    '[aria-label*="보내기"]',
    '[aria-label*="전송"]',
    '[data-test-id*="send" i]',
    '[data-testid*="send" i]',
    '[fonticon="send"]',
    '[data-mat-icon-name="send"]',
    'button[type="submit"]',
    'button.send-button',
  ].join(',');

  const COMPOSER_SELECTOR = 'textarea, input[type="text"], [contenteditable="true"], [contenteditable=""]';
  const SUBMIT_WINDOW_MS = 1000; // 클릭 후 입력창이 비워지기를 기다리는 시간
  const SUBMIT_POLL_MS = 50;

  /** 사용자가 마지막으로 글자를 입력한 입력창. 전송 감지의 기준점이 된다. */
  let composer = null;

  function isComposer(el) {
    if (!(el instanceof Element)) return false;
    return el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT';
  }

  function composerLength(el) {
    const raw = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : el.textContent;
    return (raw || '').trim().length;
  }

  listen('input', (e) => {
    if (isComposer(e.target)) composer = e.target;
  });

  /**
   * 전송 버튼의 aria-label은 UI 언어와 DOM 변경에 따라 얼마든지 달라진다.
   * 반면 "보냈으면 입력창이 비워진다"는 건 어떤 챗 UI에서도 변하지 않는다.
   * 그래서 셀렉터가 빗나가도 이쪽이 잡아준다.
   *
   * 입력창은 보통 페이지 스크립트가 비우므로 input 이벤트가 오지 않는다. 짧게 폴링한다.
   */
  function releaseWhenComposerClears() {
    const el = composer;
    if (!el || !el.isConnected || composerLength(el) === 0) return;

    const deadline = performance.now() + SUBMIT_WINDOW_MS;
    const tick = () => {
      if (!settings.enabled || !settings.releaseOnSubmit || !lockedEls.size) return;
      // 전송하면서 입력창 자체가 새로 그려지는 UI도 있다 → 그것도 비워진 것으로 본다
      if (!el.isConnected || composerLength(el) === 0) {
        log('composer cleared → release');
        releaseAll({ toBottom: true });
        return;
      }
      if (performance.now() < deadline) setTimeout(tick, SUBMIT_POLL_MS);
    };
    setTimeout(tick, SUBMIT_POLL_MS);
  }

  function looksLikeSendTarget(node) {
    if (!(node instanceof Element)) return false;
    try {
      if (node.matches(SEND_SELECTORS)) return true;
    } catch { /* 셀렉터를 못 쓰는 요소 */ }
    // Material 아이콘 폰트는 글자 그대로 <mat-icon>send</mat-icon> 로 쓴다
    return node.tagName === 'MAT-ICON' && node.textContent.trim() === 'send';
  }

  window.addEventListener(
    'click',
    (e) => {
      if (!settings.enabled || !settings.releaseOnSubmit || !lockedEls.size) return;

      const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
      for (const node of path) {
        if (looksLikeSendTarget(node)) {
          log('send button → release');
          releaseAll({ toBottom: true });
          return;
        }
      }

      // 셀렉터가 못 알아본 버튼일 수 있다. 입력창이 비워지는지 지켜본다.
      // 입력창 안을 클릭한 것은 전송이 아니다.
      const target = e.target;
      if (target instanceof Element && target.closest(COMPOSER_SELECTOR)) return;
      releaseWhenComposerClears();
    },
    true
  );

  window.addEventListener(
    'keydown',
    (e) => {
      if (!settings.enabled) return;

      if (settings.hotkey && e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyL') {
        e.preventDefault();
        toggleLock();
        return;
      }

      if (!settings.releaseOnSubmit || !lockedEls.size) return;
      if (e.key !== 'Enter' || e.shiftKey) return;
      // 한글 IME 조합 확정용 Enter는 전송이 아니다
      if (e.isComposing || e.keyCode === 229) return;

      const target = e.target;
      if (!(target instanceof Element)) return;
      const field = target.closest(COMPOSER_SELECTOR) || (target.isContentEditable ? target : null);
      if (!field) return;

      // 빈 입력창에서의 Enter는 전송이 아니다
      if (composerLength(field) === 0) return;
      log('submit → release');
      releaseAll({ toBottom: true });
    },
    true
  );

  // ---------------------------------------------------------------- messaging
  const ORIGIN = location.origin && location.origin !== 'null' ? location.origin : '*';
  const post = (type, extra) => {
    try {
      window.postMessage({ __gsl: 'toIso', type, ...extra }, ORIGIN);
    } catch { /* 페이지가 닫히는 중일 수 있다 */ }
  };

  let lastPublished = '';
  function publishState() {
    let newContent = false;
    for (const el of lockedEls) {
      const st = states.get(el);
      if (st && st.newContent) newContent = true;
    }
    const payload = {
      enabled: settings.enabled,
      locked: lockedEls.size > 0,
      newContent,
    };
    const signature = JSON.stringify(payload);
    if (signature === lastPublished) return;
    lastPublished = signature;
    post('state', { payload });
  }

  function applySettings(incoming) {
    if (!incoming || typeof incoming !== 'object') return;
    settings = { ...FALLBACK, ...incoming };
    if (settings.enabled) installPatches();
    else {
      releaseAll();
      uninstallPatches();
    }
    publishState();
    log('settings', settings);
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const data = e.data;
    if (!data || data.__gsl !== 'toMain') return;
    if (data.type === 'settings') applySettings(data.payload);
    else if (data.type === 'command') {
      if (data.action === 'jumpToBottom') jumpToBottom();
      else if (data.action === 'toggleLock') toggleLock();
    }
  });

  // ------------------------------------------------------------------ start
  installPatches();
  // 브리지가 우리보다 먼저 떴을 수 있다 → 준비됐다고 알려 설정을 (다시) 받는다.
  post('ready');
  publishState();
})();
