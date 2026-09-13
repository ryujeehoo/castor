/**
 * Gemini Scroll Lock — E2E 회귀 테스트.
 *
 *   npm test          (xvfb-run 으로 감싸서 실행)
 *
 * 실제 Chromium에 확장을 언팩 로드하고, 강제 자동 스크롤을 재현하는 목업 페이지에서
 * 대조군(확장 없음)과 실험군(확장 있음)의 동작 차이를 검증한다.
 */
import { chromium } from 'playwright';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './serve.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const EXTENSION_SRC = join(ROOT, 'extension');
const CHROME =
  process.env.CHROME_PATH || '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';

const HOLD_TOLERANCE_PX = 8; // 고정 중 허용 흔들림
const AT_BOTTOM_PX = 120; // "바닥에 붙어 있다"고 볼 거리 (스트리밍 중 한두 줄 오차 허용)
const STREAM_MS = 2500;

// ------------------------------------------------------------------ harness
const results = [];
let failures = 0;

function check(name, ok, detail) {
  results.push({ name, ok, detail });
  if (!ok) failures++;
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------- extension build
/**
 * 배포 매니페스트는 gemini.google.com만 가리킨다. 테스트에서는 localhost에서도
 * 돌아가야 하므로 임시 복사본을 만들어 matches를 넓히고, 확장 ID를 알아내기 위한
 * 빈 서비스 워커를 하나 붙인다.
 */
async function buildTestExtension() {
  const dir = await mkdtemp(join(tmpdir(), 'gsl-ext-'));
  await cp(EXTENSION_SRC, dir, { recursive: true });

  const manifestPath = join(dir, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const extra = ['http://127.0.0.1/*', 'http://localhost/*'];

  manifest.host_permissions = [...manifest.host_permissions, ...extra];
  for (const entry of manifest.content_scripts) entry.matches = [...entry.matches, ...extra];
  manifest.background = { service_worker: 'test-sw.js' };

  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  await writeFile(join(dir, 'test-sw.js'), '// 테스트에서 확장 ID를 알아내기 위한 빈 워커\n');
  return dir;
}

async function launch({ withExtension }) {
  const userDataDir = await mkdtemp(join(tmpdir(), 'gsl-profile-'));
  const extensionDir = withExtension ? await buildTestExtension() : null;

  const args = ['--no-sandbox', '--disable-gpu', '--window-size=1280,900'];
  if (extensionDir) {
    args.push(`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`);
  }

  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: CHROME,
    headless: false,
    args,
    viewport: { width: 1280, height: 900 },
  });

  let extensionId = null;
  if (extensionDir) {
    const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
    extensionId = new URL(worker.url()).hostname;
  }

  return {
    context,
    extensionId,
    async close() {
      await context.close();
      await rm(userDataDir, { recursive: true, force: true });
      if (extensionDir) await rm(extensionDir, { recursive: true, force: true });
    },
  };
}

// ------------------------------------------------------------------ helpers
const metrics = (page) =>
  page.evaluate(() => ({
    top: window.__mock.scroller.scrollTop,
    distance: window.__mock.distanceFromBottom(),
    height: window.__mock.scroller.scrollHeight,
  }));

async function openMock(context, origin, extraQuery = '') {
  const page = await context.newPage();
  const errors = [];
  const logs = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    logs.push(m.text());
    if (m.type() === 'error') errors.push(m.text());
  });
  // turns=8: 스크롤백을 충분히 길게 만들어, 고정 지점이 최상단(0)이 아닌
  // 문서 중간이 되도록 한다 — "0에 머무는 것"과 "실제로 버티는 것"을 구분하기 위함.
  await page.goto(`${origin}/test/mock-gemini.html?turns=8${extraQuery}`);
  await page.waitForFunction(() => Boolean(window.__mock));
  // content script(document_start)가 자리를 잡을 시간
  await sleep(300);
  return { page, errors, logs };
}

/** 팝업 페이지 컨텍스트에서 설정을 바꾼다 (chrome.storage 경로까지 함께 검증). */
async function updateSettings(context, extensionId, patch) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/src/popup/popup.html`);
  await page.evaluate((value) => chrome.storage.sync.set(value), patch);
  await page.close();
  await sleep(200);
}

/** 스트리밍을 시작하고 위로 휠 스크롤한 뒤, 유지되는지 측정한다. */
async function scrollUpDuringStream(page) {
  await page.evaluate(() => window.__mock.stream({ words: 900, intervalMs: 15 }));
  await sleep(400);

  await page.mouse.move(640, 450);
  await page.mouse.wheel(0, -900);
  await sleep(350);

  const afterWheel = await metrics(page);
  await sleep(STREAM_MS);
  const afterStream = await metrics(page);
  return { afterWheel, afterStream };
}

/** 사이드바를 위로 스크롤한다. 대화 로그가 아니므로 잠기면 안 된다. */
async function scrollSidebarDuringStream(page) {
  await page.evaluate(() => window.__mock.stream({ words: 900, intervalMs: 15 }));
  await sleep(400);

  await page.mouse.move(140, 450); // 사이드바(0~280px) 위
  await page.mouse.wheel(0, 600);  // 일단 내렸다가
  await sleep(250);
  await page.mouse.wheel(0, -400); // 다시 올린다 → 예전 코드라면 여기서 잠긴다
  await sleep(500);

  return page.evaluate(() => ({
    sidebarTop: window.__mock.sidebar.scrollTop,
    chatDistance: window.__mock.distanceFromBottom(),
  }));
}

/** 고정된 상태에서 새 질문을 전송한다. 고정이 풀리고 바닥으로 가야 한다. */
async function submitWhileLocked(page) {
  await scrollUpDuringStream(page);
  const locked = await page
    .locator('#gemini-scroll-lock-indicator')
    .isVisible()
    .catch(() => false);

  // 실제 타이핑이어야 확장이 "이게 입력창이다"를 알 수 있다
  await page.locator('textarea').fill('고정된 상태에서 보내는 새 질문');
  await page.locator('footer button').click();
  await sleep(1200);

  return { locked, distance: (await metrics(page)).distance };
}

// -------------------------------------------------------------------- tests
async function main() {
  if (!existsSync(CHROME)) {
    console.error(`Chromium을 찾을 수 없습니다: ${CHROME}\nCHROME_PATH 환경변수로 지정하세요.`);
    process.exit(2);
  }

  const { server, origin } = await startServer(0);
  console.log(`mock server: ${origin}\n`);

  // ── 1. 대조군: 확장 없이는 반드시 끌려 내려가야 한다 ──────────────────────
  console.log('대조군 (확장 없음)');
  {
    const browser = await launch({ withExtension: false });
    const { page } = await openMock(browser.context, origin);
    const { afterStream } = await scrollUpDuringStream(page);
    check(
      '확장이 없으면 위로 올려도 바닥으로 끌려 내려간다',
      afterStream.distance < AT_BOTTOM_PX,
      `distance=${Math.round(afterStream.distance)}px`
    );
    await browser.close();
  }

  // ── 2~5. 실험군 ───────────────────────────────────────────────────────────
  console.log('\n실험군 (확장 로드)');
  {
    const browser = await launch({ withExtension: true });

    // 2. 고정 유지
    {
      const { page, errors } = await openMock(browser.context, origin);
      const { afterWheel, afterStream } = await scrollUpDuringStream(page);
      const drift = Math.abs(afterStream.top - afterWheel.top);

      check(
        '스트리밍 중에도 스크롤 위치가 유지된다',
        drift <= HOLD_TOLERANCE_PX,
        `drift=${Math.round(drift)}px (top ${Math.round(afterWheel.top)} → ${Math.round(afterStream.top)})`
      );
      check(
        '고정 지점이 문서 중간이다 (최상단에 걸려 못 내려간 것이 아님)',
        afterWheel.top > 50,
        `top=${Math.round(afterWheel.top)}px`
      );
      check(
        '내용이 늘어나 바닥과의 거리가 벌어진다 (실제로 스트리밍 중)',
        afterStream.distance > afterWheel.distance + 100,
        `distance=${Math.round(afterWheel.distance)} → ${Math.round(afterStream.distance)}px`
      );

      // 3. 인디케이터
      const indicator = page.locator('#gemini-scroll-lock-indicator');
      const indicatorVisible = await indicator.isVisible().catch(() => false);
      check('고정 중 인디케이터가 표시된다', indicatorVisible);

      if (indicatorVisible) {
        await indicator.click();
        await sleep(900);
        const after = await metrics(page);
        check(
          '인디케이터를 누르면 맨 아래로 이동하고 고정이 풀린다',
          after.distance < AT_BOTTOM_PX,
          `distance=${Math.round(after.distance)}px`
        );
        check('고정이 풀리면 인디케이터가 사라진다', !(await indicator.isVisible()));
      }

      check('콘솔 에러 없음', errors.length === 0, errors.slice(0, 3).join(' | '));
      await page.close();
    }

    // 4. 사용자가 직접 바닥으로 내려가면 따라가기 복귀
    {
      const { page } = await openMock(browser.context, origin);
      await scrollUpDuringStream(page);

      await page.mouse.move(640, 450);
      for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 8000);
      await sleep(1200);

      const after = await metrics(page);
      check(
        '직접 바닥까지 내려가면 자동 따라가기로 복귀한다',
        after.distance < AT_BOTTOM_PX,
        `distance=${Math.round(after.distance)}px`
      );
      await page.close();
    }

    // 5. 사이드바 오탐 — 좁고 긴 목록은 대화 로그가 아니다
    {
      const { page } = await openMock(browser.context, origin);
      const { sidebarTop, chatDistance } = await scrollSidebarDuringStream(page);
      const indicator = page.locator('#gemini-scroll-lock-indicator');

      check(
        '사이드바를 위로 올려도 고정되지 않는다 (인디케이터 안 뜸)',
        !(await indicator.isVisible().catch(() => false)),
        `sidebarTop=${Math.round(sidebarTop)}px`
      );
      check(
        '사이드바를 만져도 대화 로그는 계속 따라간다',
        chatDistance < AT_BOTTOM_PX,
        `distance=${Math.round(chatDistance)}px`
      );
      await page.close();
    }

    // 6. 새 질문 전송 → 고정 해제
    {
      // (a) 전송 버튼을 셀렉터로 알아보는 경우
      const { page } = await openMock(browser.context, origin);
      const { locked, distance } = await submitWhileLocked(page);
      check('전송 전에 고정되어 있었다 (전제 확인)', locked);
      check(
        '새 질문을 보내면 고정이 풀리고 바닥으로 간다',
        distance < AT_BOTTOM_PX,
        `distance=${Math.round(distance)}px`
      );
      await page.close();

      // (b) aria-label도 클래스도 없어 셀렉터로는 못 알아보는 버튼
      //     → "입력창이 비워졌는가" 폴백만으로 잡아내야 한다
      const opaque = await openMock(browser.context, origin, '&sendbutton=opaque');
      const result = await submitWhileLocked(opaque.page);
      check('전송 전에 고정되어 있었다 (전제 확인, 익명 버튼)', result.locked);
      check(
        '셀렉터로 못 알아보는 전송 버튼도 입력창이 비워지는 것으로 잡아낸다',
        result.distance < AT_BOTTOM_PX,
        `distance=${Math.round(result.distance)}px`
      );
      await opaque.page.close();
    }

    // 7. 가로채기 경로별 확인 — 목업은 네 가지 방법을 전부 쓴다
    {
      await updateSettings(browser.context, browser.extensionId, { debug: true });
      const { page, logs } = await openMock(browser.context, origin);
      await scrollUpDuringStream(page);
      const text = logs.join('\n');

      // window.scrollTo는 문서 자체가 스크롤되지 않아 차단할 대상이 없다 — 정상.
      check('scrollTop 대입을 차단한다', text.includes('blocked scrollTop='));
      check('scrollTo() 를 차단한다', text.includes('blocked scrollTo'));
      check('scrollIntoView() 를 차단한다', text.includes('blocked scrollIntoView'));
      check(
        '안전망(앵커 복원)에 의존하지 않고 동기적으로 막는다',
        !text.includes('restored to anchor'),
        text.includes('restored to anchor') ? '복원이 발생했다 = 덮지 못한 경로 있음' : ''
      );
      await page.close();
      await updateSettings(browser.context, browser.extensionId, { debug: false });
    }

    // 8. 확장을 끄면 원래 동작
    {
      await updateSettings(browser.context, browser.extensionId, { enabled: false });
      const { page } = await openMock(browser.context, origin);
      const { afterStream } = await scrollUpDuringStream(page);
      check(
        '확장을 끄면 대조군과 동일하게 동작한다',
        afterStream.distance < AT_BOTTOM_PX,
        `distance=${Math.round(afterStream.distance)}px`
      );
      await page.close();
    }

    await browser.close();
  }

  server.close();

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
