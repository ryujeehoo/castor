/**
 * 설정 기본값. ISOLATED world content script와 popup에서 공유한다.
 * (MAIN world 스크립트는 브리지가 실제 값을 보내주기 전까지 쓸 자체 폴백을 갖고 있다 —
 *  두 곳의 값이 어긋나지 않도록 변경 시 scroll-guard.js의 FALLBACK도 같이 고칠 것.)
 */
self.GSL_DEFAULTS = Object.freeze({
  /** 확장 전체 on/off */
  enabled: true,
  /** 바닥으로 간주할 여유 픽셀. 클수록 잠금이 덜 민감해진다. */
  bottomThreshold: 80,
  /** 직전 입력을 "사용자가 한 스크롤"로 인정할 시간 창(ms) */
  gestureWindowMs: 500,
  /** 새 질문을 전송하면 잠금을 푼다 */
  releaseOnSubmit: true,
  /** 우측 하단 인디케이터 표시 */
  showIndicator: true,
  /** 잠금 중 focus()로 인한 자동 스크롤 방지 */
  preventFocusScroll: true,
  /** Alt+L 수동 토글 */
  hotkey: true,
  /** 콘솔 디버그 로그 */
  debug: false,
});

self.GSL_STORAGE_AREA = 'sync';
