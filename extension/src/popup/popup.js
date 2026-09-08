/** Gemini Scroll Lock — 설정 팝업. 값이 바뀌면 즉시 저장되고, 열린 탭에 바로 반영된다. */
(() => {
  'use strict';

  const DEFAULTS = self.GSL_DEFAULTS;
  const AREA = self.GSL_STORAGE_AREA;

  const RANGES = {
    bottomThreshold: (v) => `${v}px`,
    gestureWindowMs: (v) => `${v}ms`,
  };
  const CHECKS = [
    'enabled',
    'releaseOnSubmit',
    'showIndicator',
    'preventFocusScroll',
    'hotkey',
    'debug',
  ];

  const $ = (id) => document.getElementById(id);
  const statusEl = $('status');

  function paint(settings) {
    for (const key of CHECKS) $(key).checked = Boolean(settings[key]);
    for (const key of Object.keys(RANGES)) {
      $(key).value = settings[key];
      $(`${key}Out`).textContent = RANGES[key](settings[key]);
    }
    document.body.classList.toggle('off', !settings.enabled);
    statusEl.textContent = settings.enabled
      ? '켜짐 · gemini.google.com'
      : '꺼짐 · 원래 동작으로 실행됩니다';
  }

  function save(patch) {
    chrome.storage[AREA].set(patch);
  }

  chrome.storage[AREA].get(DEFAULTS).then((stored) => {
    const settings = { ...DEFAULTS, ...stored };
    paint(settings);

    for (const key of CHECKS) {
      $(key).addEventListener('change', (e) => {
        const value = e.target.checked;
        settings[key] = value;
        save({ [key]: value });
        if (key === 'enabled') paint(settings);
      });
    }

    for (const key of Object.keys(RANGES)) {
      const input = $(key);
      input.addEventListener('input', () => {
        $(`${key}Out`).textContent = RANGES[key](input.value);
      });
      input.addEventListener('change', () => {
        const value = Number(input.value);
        settings[key] = value;
        save({ [key]: value });
      });
    }

    $('reset').addEventListener('click', () => {
      Object.assign(settings, DEFAULTS);
      save({ ...DEFAULTS });
      paint(settings);
    });
  });
})();
