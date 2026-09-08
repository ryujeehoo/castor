/**
 * Gemini Scroll Lock — ISOLATED world 브리지.
 *
 * MAIN world 스크립트는 chrome.* 을 쓸 수 없다. 그래서 설정을 읽고/구독하는 일과
 * 오버레이 UI를 여기서 맡고, 둘 사이는 window.postMessage로 연결한다.
 * 주고받는 내용은 설정값과 잠금 상태뿐이라 민감 정보가 없다.
 */
(() => {
  'use strict';

  const DEFAULTS = self.GSL_DEFAULTS;
  const AREA = self.GSL_STORAGE_AREA;
  const overlay = window.__GSL_OVERLAY__ || null;
  const ORIGIN = location.origin && location.origin !== 'null' ? location.origin : '*';

  let settings = { ...DEFAULTS };

  function toMain(message) {
    try {
      window.postMessage({ __gsl: 'toMain', ...message }, ORIGIN);
    } catch { /* 페이지가 닫히는 중 */ }
  }

  function pushSettings() {
    toMain({ type: 'settings', payload: settings });
    if (overlay) overlay.configure(settings);
  }

  // 설정 로드 — 실패해도 기본값으로 계속 동작한다.
  chrome.storage[AREA]
    .get(DEFAULTS)
    .then((stored) => {
      settings = { ...DEFAULTS, ...stored };
      pushSettings();
    })
    .catch(() => pushSettings());

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== AREA) return;
    let touched = false;
    for (const [key, { newValue }] of Object.entries(changes)) {
      if (!(key in DEFAULTS)) continue;
      settings[key] = newValue === undefined ? DEFAULTS[key] : newValue;
      touched = true;
    }
    if (touched) pushSettings();
  });

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const data = e.data;
    if (!data || data.__gsl !== 'toIso') return;

    if (data.type === 'ready') {
      // MAIN world가 우리보다 늦게 떴다 → 설정을 다시 보낸다
      pushSettings();
    } else if (data.type === 'state' && overlay) {
      overlay.update(data.payload);
    }
  });

  if (overlay) {
    overlay.onAction((mode) => {
      toMain({ type: 'command', action: mode === 'new' ? 'jumpToBottom' : 'toggleLock' });
    });
  }
})();
