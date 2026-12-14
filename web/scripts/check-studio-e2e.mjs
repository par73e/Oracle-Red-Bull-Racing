import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodeSnapshot } from '../src/experiments.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '..');
const DEFAULT_PORT = Number(process.env.E2E_PORT || 59444);
const EXTERNAL_URL = process.env.E2E_BASE_URL || '';
const STORAGE_KEY = 'aero-studio:config:v3';

function parseArgs(argv) {
  const opts = { only: null, playwright: process.env.PLAYWRIGHT_MODULE || '' };
  for (const arg of argv) {
    if (arg.startsWith('--only=')) opts.only = arg.slice('--only='.length).split(',').filter(Boolean);
    else if (arg.startsWith('--playwright=')) opts.playwright = arg.slice('--playwright='.length);
  }
  return opts;
}

async function loadPlaywright(spec) {
  if (!spec) {
    console.error(
      'Missing PLAYWRIGHT_MODULE env var (or --playwright=<path>).\n'
      + 'Example: PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs npm run validate:e2e',
    );
    process.exit(2);
  }
  const resolved = path.isAbsolute(spec) || spec.startsWith('.') ? path.resolve(spec) : spec;
  const target = fs.existsSync(resolved) ? pathToFileURL(resolved).href : spec;
  const mod = await import(target);
  const chromium = mod.chromium || mod.default?.chromium;
  if (!chromium) throw new Error(`Playwright module "${spec}" does not export chromium`);
  return { chromium };
}

async function waitForHttp(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for local server at ${url}`);
}

async function startIsolatedServer(port) {
  const viteBin = path.join(WEB_DIR, 'node_modules', '.bin', 'vite');
  const child = spawn(viteBin, ['--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: WEB_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, BROWSER: 'none' },
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const exitPromise = new Promise((_, reject) => {
    child.once('exit', (code, signal) => {
      reject(new Error(`Vite exited early (code=${code}, signal=${signal}): ${stderr.trim()}`));
    });
  });
  const baseUrl = `http://127.0.0.1:${port}/`;
  await Promise.race([waitForHttp(baseUrl), exitPromise]);
  return {
    baseUrl,
    async stop() {
      if (child.exitCode !== null || child.killed) return;
      child.kill('SIGTERM');
      await new Promise(resolve => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          resolve();
        }, 4000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    },
  };
}

async function waitForStudioReady(page, { requireFlow = true, timeout = 30000, pageErrors = [] } = {}) {
  const failFast = new Promise((_, reject) => {
    if (pageErrors.length) return reject(new Error(`Boot pageerror: ${pageErrors.join(' | ')}`));
    page.once('pageerror', err => reject(new Error(`Boot pageerror: ${err.message || String(err)}`)));
  });
  const readyWork = (async () => {
    await page.waitForFunction(() => Boolean(window.aeroStudio?.ready), null, { timeout });
    await page.waitForFunction(() => {
      const loading = document.getElementById('loading');
      const veil = document.getElementById('first-load-veil');
      const loadingDone = !loading || loading.hidden || loading.classList.contains('is-hidden')
        || getComputedStyle(loading).opacity === '0' || getComputedStyle(loading).pointerEvents === 'none';
      const veilDone = !veil || veil.hidden || veil.classList.contains('is-hidden');
      return loadingDone && veilDone;
    }, null, { timeout });
    if (requireFlow) {
      await page.waitForFunction(() => {
        const af = window.aeroStudio?.airflow;
        const f = window.aeroStudio?.forces;
        return Boolean(af && !af.workerPending && af.visible && f && Number.isFinite(f.downforceN));
      }, null, { timeout });
    }
  })();
  await Promise.race([readyWork, failFast]);
}

async function setRangeValue(page, selector, value) {
  await page.locator(selector).evaluate((el, v) => {
    el.value = String(v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
}

async function openPanel(page, panelName) {
  const btn = page.locator(`.rail-button[data-panel="${panelName}"]`);
  const expanded = await btn.getAttribute('aria-expanded');
  if (expanded !== 'true') await btn.click();
  await page.locator(`#panel-${panelName}`).waitFor({ state: 'visible', timeout: 5000 });
}

async function closePanel(page, panelName) {
  const closeBtn = page.locator(`#panel-${panelName} [data-close-panel]`);
  if (await closeBtn.isVisible()) await closeBtn.click();
}

async function runInContext(browser, baseUrl, { viewport = { width: 1280, height: 800 }, ignoreRequestErrors = false }, fn) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message || String(err)));
  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await fn(page, context, pageErrors);
    if (!ignoreRequestErrors && pageErrors.length) {
      throw new Error(`Uncaught pageerror(s): ${pageErrors.join(' | ')}`);
    }
  } finally {
    await context.close();
  }
}

const CASES = [
  {
    name: 'smoke-180-repeat',
    async run(browser, baseUrl) {
      await runInContext(browser, baseUrl, {}, async (page, _ctx, pageErrors) => {
        await waitForStudioReady(page, { pageErrors });
        await openPanel(page, 'flow');
        await page.locator('[data-flow-style="smoke"]').click();
        await page.waitForFunction(() => {
          const af = window.aeroStudio?.airflow;
          return Boolean(af && !af.workerPending && af.smokeVisible && af.smokeLines >= 7);
        }, null, { timeout: 15000 });

        // Repeat trigger at 180 km/h (preset click + lines -> smoke roundtrip)
        await page.locator('[data-flow-preset="cruise"]').click();
        await page.waitForTimeout(400);
        await page.waitForFunction(() => {
          const af = window.aeroStudio?.airflow;
          return Boolean(af && !af.workerPending && af.smokeVisible && af.smokeLines >= 7);
        }, null, { timeout: 15000 });

        await page.locator('[data-flow-style="lines"]').click();
        await page.waitForFunction(() => Boolean(window.aeroStudio?.airflow?.visible && !window.aeroStudio?.airflow?.smokeVisible), null, { timeout: 10000 });

        await page.locator('[data-flow-style="smoke"]').click();
        await page.waitForFunction(() => {
          const af = window.aeroStudio?.airflow;
          return Boolean(af && !af.workerPending && af.smokeVisible && af.smokeLines >= 7);
        }, null, { timeout: 15000 });

        const snap = await page.evaluate(() => ({
          speed: window.aeroStudio.airflow.state.groundSpeed,
          smokeVisible: window.aeroStudio.airflow.smokeVisible,
          smokeLines: window.aeroStudio.airflow.smokeLines,
        }));
        assert.equal(snap.speed, 180);
        assert.equal(snap.smokeVisible, true);
        assert(snap.smokeLines >= 7, `Expected >=7 smoke ribbons after repeat, got ${snap.smokeLines}`);
      });
    },
  },

  {
    name: 'probe-pin-180-0-180',
    async run(browser, baseUrl) {
      await runInContext(browser, baseUrl, {}, async (page, _ctx, pageErrors) => {
        await waitForStudioReady(page, { pageErrors });
        await openPanel(page, 'analysis');
        await page.locator('#probe-toggle').click();
        await page.waitForFunction(() => window.aeroStudio?.extensions?.probeEnabled === true, null, { timeout: 5000 });
        await closePanel(page, 'analysis');

        // Locate a point on the car mesh to hover & pin
        const hitPoint = await page.evaluate(() => {
          const vp = document.getElementById('viewport');
          const r = vp.getBoundingClientRect();
          for (const fy of [0.52, 0.48, 0.56, 0.44]) {
            for (const fx of [0.50, 0.46, 0.54, 0.42, 0.58]) {
              const x = Math.round(r.width * fx);
              const y = Math.round(r.height * fy);
              const hits = window.aeroStudio.pickAt(x, y);
              if (hits && hits.length > 0) return { x: r.left + x, y: r.top + y };
            }
          }
          return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.52 };
        });

        await page.mouse.move(hitPoint.x, hitPoint.y);
        await page.waitForFunction(() => Boolean(window.aeroStudio?.airflow?.probeResult?.valid), null, { timeout: 10000 });
        await page.mouse.click(hitPoint.x, hitPoint.y);
        await page.waitForFunction(() => (
          window.aeroStudio?.extensions?.probePinned === true
          && window.aeroStudio?.airflow?.probeResult?.valid === true
          && window.aeroStudio.airflow.probeResult.speedKmh > 10
        ), null, { timeout: 10000 });

        // Drop speed 180 -> 0
        await openPanel(page, 'conditions');
        await setRangeValue(page, '#ground-speed', 0);
        await page.waitForFunction(() => window.aeroStudio?.airflow?.state?.groundSpeed === 0, null, { timeout: 10000 });
        const pinnedAtZero = await page.evaluate(() => window.aeroStudio.extensions.probePinned);
        assert.equal(pinnedAtZero, true, 'Probe must remain pinned when speed drops to 0 km/h');

        // Restore speed 0 -> 180 and verify pinned probe recovers valid reading
        await setRangeValue(page, '#ground-speed', 180);
        await page.waitForFunction(() => {
          const af = window.aeroStudio?.airflow;
          const ext = window.aeroStudio?.extensions;
          const readout = document.getElementById('probe-readout');
          return Boolean(
            af && !af.workerPending && af.state.groundSpeed === 180
            && ext?.probePinned === true
            && af.probeResult?.valid === true
            && af.probeResult.speedKmh > 10
            && readout && !readout.hidden,
          );
        }, null, { timeout: 15000 });
      });
    },
  },

  {
    name: 'switch-car-blocked-rb19',
    async run(browser, baseUrl) {
      await runInContext(browser, baseUrl, { ignoreRequestErrors: true }, async (page, _ctx, pageErrors) => {
        await waitForStudioReady(page, { pageErrors });
        const before = await page.evaluate(() => ({
          modelId: window.aeroStudio.modelId,
          downforceN: Math.round(window.aeroStudio.forces.downforceN),
          dragN: Math.round(window.aeroStudio.forces.dragN),
        }));
        assert.equal(before.modelId, 'rb16b');
        assert.equal(before.downforceN, 5895);

        let aborted = false;
        await page.route('**/rb19.web.glb*', route => {
          aborted = true;
          route.abort('failed');
        });

        await page.locator('[data-model="rb19"]').click();
        await page.waitForFunction(() => {
          const err = document.getElementById('error');
          const loading = document.getElementById('loading');
          const errShown = err && !err.hidden;
          const loadingDone = !loading || loading.hidden || getComputedStyle(loading).opacity === '0';
          return errShown || loadingDone;
        }, null, { timeout: 15000 });
        await page.waitForTimeout(500);
        assert.equal(aborted, true, 'Expected rb19.web.glb request to be intercepted and aborted');

        const after = await page.evaluate(key => {
          let stored = null;
          try { stored = JSON.parse(localStorage.getItem(key) || 'null'); } catch {}
          return {
            modelId: window.aeroStudio.modelId,
            stateModel: window.aeroStudio.airflow.state.model,
            downforceN: Math.round(window.aeroStudio.forces.downforceN),
            dragN: Math.round(window.aeroStudio.forces.dragN),
            storedModel: stored?.model ?? null,
            rb16bPressed: document.querySelector('[data-model="rb16b"]')?.getAttribute('aria-pressed'),
            rb19Pressed: document.querySelector('[data-model="rb19"]')?.getAttribute('aria-pressed'),
          };
        }, STORAGE_KEY);

        assert.equal(after.modelId, 'rb16b', `modelId should remain rb16b, got ${after.modelId}`);
        assert.equal(after.stateModel, 'rb16b', `state.model should remain rb16b, got ${after.stateModel}`);
        assert.equal(after.downforceN, 5895, `forces.downforceN should remain RB16B (5895 N), got ${after.downforceN}`);
        assert.equal(after.dragN, 1860, `forces.dragN should remain RB16B (1860 N), got ${after.dragN}`);
        assert(after.storedModel === null || after.storedModel === 'rb16b', `localStorage model should remain rb16b, got ${after.storedModel}`);
        assert.equal(after.rb16bPressed, 'true', 'RB16B button aria-pressed should remain true');
        assert.equal(after.rb19Pressed, 'false', 'RB19 button aria-pressed should remain false');
      });
    },
  },

  {
    name: 'mobile-button-centers-390-320',
    async run(browser, baseUrl) {
      for (const viewport of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) {
        await runInContext(browser, baseUrl, { viewport }, async (page, _ctx, pageErrors) => {
          await waitForStudioReady(page, { requireFlow: false, pageErrors });
          const failures = await page.evaluate(() => {
            const buttons = [...document.querySelectorAll('.topbar button, .top-right > .downforce-dock > .telemetry-item > button, .top-right .interface-controls button, .rail button, .hud .telemetry-item > button, .hud .view-switch button')];
            const bad = [];
            for (const btn of buttons) {
              const style = getComputedStyle(btn);
              if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
              const r = btn.getBoundingClientRect();
              if (r.width < 2 || r.height < 2) continue;
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const label = btn.id || btn.dataset.panel || btn.dataset.model || btn.dataset.view || btn.textContent?.trim().slice(0, 24) || btn.className;
              if (cx < 0 || cx > window.innerWidth || cy < 0 || cy > window.innerHeight) {
                bad.push(`${label}: center (${cx.toFixed(1)}, ${cy.toFixed(1)}) outside viewport ${window.innerWidth}x${window.innerHeight}`);
                continue;
              }
              const hit = document.elementFromPoint(cx, cy);
              if (!hit || !(hit === btn || btn.contains(hit))) {
                const hitDesc = hit ? `${hit.tagName.toLowerCase()}#${hit.id || ''}.${String(hit.className || '').trim().split(/\s+/).join('.')}` : 'null';
                bad.push(`${label}: center (${cx.toFixed(1)}, ${cy.toFixed(1)}) occluded by ${hitDesc}`);
              }
            }
            return bad;
          });
          assert.equal(
            failures.length,
            0,
            `Viewport ${viewport.width}x${viewport.height} unclickable button centers:\n  - ${failures.join('\n  - ')}`,
          );
        });
      }
    },
  },

  {
    name: 'density-zero-idle',
    async run(browser, baseUrl) {
      await runInContext(browser, baseUrl, {}, async (page, _ctx, pageErrors) => {
        await waitForStudioReady(page, { pageErrors });
        await openPanel(page, 'flow');
        await setRangeValue(page, '#flow-density', 0);

        await page.waitForFunction(() => {
          const dot = document.getElementById('flow-dot');
          const af = window.aeroStudio?.airflow;
          return dot?.dataset.tone === 'idle' && af && af.visible === false;
        }, null, { timeout: 10000 });

        await setRangeValue(page, '#flow-density', 100);
        await page.waitForFunction(() => {
          const dot = document.getElementById('flow-dot');
          const af = window.aeroStudio?.airflow;
          return dot && (dot.dataset.tone === 'ready' || dot.dataset.tone === 'approx') && af && af.visible === true;
        }, null, { timeout: 15000 });
      });
    },
  },

  {
    name: 'curtain-enter-exit',
    async run(browser, baseUrl) {
      await runInContext(browser, baseUrl, {}, async (page, _ctx, pageErrors) => {
        await waitForStudioReady(page, { pageErrors });
        await openPanel(page, 'analysis');
        await page.locator('#compare-curtain-btn').click();

        await page.waitForFunction(() => {
          const ext = window.aeroStudio?.extensions;
          const overlay = document.getElementById('compare-curtain');
          return Boolean(ext?.curtainActive && ext?.curtainPeerReady && overlay && !overlay.hidden);
        }, null, { timeout: 30000 });

        await page.locator('#compare-curtain-exit').click();
        await page.waitForFunction(() => {
          const ext = window.aeroStudio?.extensions;
          const overlay = document.getElementById('compare-curtain');
          return Boolean(ext && ext.curtainActive === false && overlay && overlay.hidden);
        }, null, { timeout: 10000 });
      });
    },
  },

  {
    name: 'compare-chart-negative-and-interactive',
    async run(browser, baseUrl) {
      await runInContext(browser, baseUrl, {}, async (page, _ctx, pageErrors) => {
        await waitForStudioReady(page, { pageErrors });

        const openCompareTab = async () => {
          const isPopoverOpen = await page.evaluate(() => {
            const item = document.querySelector('[data-telemetry="downforce"]');
            return Boolean(item && (item.classList.contains('is-open') || item.classList.contains('is-pinned')));
          });
          if (!isPopoverOpen) {
            await page.locator('.aero-readout').click();
          }
          const isCompareHidden = await page.evaluate(() => Boolean(document.getElementById('forces-tab-compare')?.hidden));
          if (isCompareHidden) {
            await page.locator('[data-forces-tab="compare"]').click();
          }
          await page.locator('#compare-chart svg.polar-svg').waitFor({ state: 'visible', timeout: 10000 });
        };

        await openCompareTab();

        const speedBox = await page.locator('#compare-chart svg.polar-svg').boundingBox();
        assert(speedBox && speedBox.width > 100, 'Compare speed chart SVG should have non-trivial size');
        await page.mouse.click(speedBox.x + speedBox.width * 0.78, speedBox.y + speedBox.height * 0.5);
        await page.waitForFunction(() => window.aeroStudio?.airflow?.state?.groundSpeed > 200, null, { timeout: 5000 });

        const speedBeforeKey = await page.evaluate(() => window.aeroStudio.airflow.state.groundSpeed);
        await page.locator('#compare-chart svg.polar-svg').focus();
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(
          prevSpeed => window.aeroStudio?.airflow?.state?.groundSpeed === Math.min(350, prevSpeed + 5),
          speedBeforeKey,
          { timeout: 5000 },
        );

        await openPanel(page, 'conditions');
        await setRangeValue(page, '#wind-angle', 90);
        await page.waitForFunction(() => window.aeroStudio?.airflow?.state?.windAngle === 90, null, { timeout: 5000 });
        await closePanel(page, 'conditions');

        await openCompareTab();
        await page.waitForFunction(() => {
          const chartSvg = document.querySelector('#compare-chart svg.polar-svg');
          const zeroLine = chartSvg?.querySelector('line.p-zero');
          if (!chartSvg || !zeroLine) return false;
          const zeroY = Number(zeroLine.getAttribute('y1'));
          const hasNegTick = [...chartSvg.querySelectorAll('text.p-axis')]
            .some(el => /^-\d/.test(el.textContent?.trim() || ''));
          return Number.isFinite(zeroY) && zeroY < 110 && hasNegTick;
        }, null, { timeout: 5000 });

        const speedNegCheck = await page.evaluate(() => {
          const chartSvg = document.querySelector('#compare-chart svg.polar-svg');
          const zeroLine = chartSvg.querySelector('line.p-zero');
          const zeroY = Number(zeroLine.getAttribute('y1'));
          const allPaths = [...chartSvg.querySelectorAll('path.p-line')].map(el => el.getAttribute('d') || '');
          const hasNaN = allPaths.some(pathData => pathData.includes('NaN'));
          const downforcePaths = [...chartSvg.querySelectorAll('path.p-line.p-16:not(.p-drag), path.p-line.p-19:not(.p-drag):not(.p-drs)')]
            .map(el => el.getAttribute('d') || '');
          const yCoords = downforcePaths.flatMap(pathData => (
            [...pathData.matchAll(/[ML][^,]+,(-?\d+(?:\.\d+)?)/g)].map(match => Number(match[1]))
          ));
          const axisTexts = [...chartSvg.querySelectorAll('text.p-axis')].map(el => el.textContent?.trim() || '');
          return {
            hasNaN,
            zeroY,
            minY: Math.min(...yCoords),
            maxY: Math.max(...yCoords),
            hasNegativeTick: axisTexts.some(label => /^-\d/.test(label)),
          };
        });
        assert.equal(speedNegCheck.hasNaN, false, 'Speed chart SVG paths must not contain NaN');
        assert(
          speedNegCheck.maxY > speedNegCheck.zeroY + 4,
          `Negative speed curve must cross below zero line (maxY=${speedNegCheck.maxY}, zeroY=${speedNegCheck.zeroY})`,
        );
        assert(
          speedNegCheck.maxY <= 116 && speedNegCheck.minY >= 8,
          `Speed curve coordinates must remain unclipped within plot bounds (minY=${speedNegCheck.minY}, maxY=${speedNegCheck.maxY})`,
        );
        assert.equal(speedNegCheck.hasNegativeTick, true, 'Speed chart must display negative Y-axis tick when downforce is negative');

        await page.locator('[data-compare-axis="yaw"]').click();
        await page.waitForFunction(() => document.querySelector('#compare-chart svg.polar-svg')?.textContent?.includes('-90°'), null, { timeout: 5000 });

        const yawNegCheck = await page.evaluate(() => {
          const chartSvg = document.querySelector('#compare-chart svg.polar-svg');
          const zeroLine = chartSvg.querySelector('line.p-zero');
          const zeroY = Number(zeroLine.getAttribute('y1'));
          const allPaths = [...chartSvg.querySelectorAll('path.p-line')].map(el => el.getAttribute('d') || '');
          const hasNaN = allPaths.some(pathData => pathData.includes('NaN'));
          const yCoords = allPaths.flatMap(pathData => (
            [...pathData.matchAll(/[ML][^,]+,(-?\d+(?:\.\d+)?)/g)].map(match => Number(match[1]))
          ));
          return {
            hasNaN,
            zeroY,
            minY: Math.min(...yCoords),
            maxY: Math.max(...yCoords),
          };
        });
        assert.equal(yawNegCheck.hasNaN, false, 'Yaw chart SVG paths must not contain NaN');
        assert(
          yawNegCheck.maxY > yawNegCheck.zeroY + 4,
          `Yaw negative curve must cross below zero line (maxY=${yawNegCheck.maxY}, zeroY=${yawNegCheck.zeroY})`,
        );
        assert(
          yawNegCheck.maxY <= 116 && yawNegCheck.minY >= 8,
          `Yaw curve coordinates must remain unclipped within plot bounds (minY=${yawNegCheck.minY}, maxY=${yawNegCheck.maxY})`,
        );

        const yawBox = await page.locator('#compare-chart svg.polar-svg').boundingBox();
        await page.mouse.click(yawBox.x + yawBox.width * 0.25, yawBox.y + yawBox.height * 0.5);
        await page.waitForFunction(() => window.aeroStudio?.airflow?.state?.windAngle < 0, null, { timeout: 5000 });

        const yawBeforeKey = await page.evaluate(() => window.aeroStudio.airflow.state.windAngle);
        await page.locator('#compare-chart svg.polar-svg').focus();
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(
          prevYaw => window.aeroStudio?.airflow?.state?.windAngle === Math.min(90, prevYaw + 5),
          yawBeforeKey,
          { timeout: 5000 },
        );

        const closeBtn = page.locator('#forces-close-btn');
        if (await closeBtn.isVisible()) {
          await closeBtn.click();
        } else {
          await page.locator('.aero-readout').click();
        }
        await page.waitForFunction(() => {
          const popover = document.querySelector('.popover-forces');
          return !popover || getComputedStyle(popover).visibility === 'hidden' || getComputedStyle(popover).opacity === '0' || !popover.closest('.is-open, .is-pinned');
        }, null, { timeout: 5000 });
      });
    },
  },

  {
    name: 'studio-reset',
    async run(browser, baseUrl) {
      await runInContext(browser, baseUrl, {}, async (page, _ctx, pageErrors) => {
        await waitForStudioReady(page, { pageErrors });

        await page.locator('[data-model="rb19"]').click();
        await page.waitForFunction(() => window.aeroStudio?.modelId === 'rb19' && window.aeroStudio?.ready, null, { timeout: 30000 });

        await openPanel(page, 'scene');
        await page.locator('[data-environment="monza"]').click();
        await page.waitForFunction(() => window.aeroStudio?.environment?.name === 'monza', null, { timeout: 10000 });

        await openPanel(page, 'conditions');
        await setRangeValue(page, '#ground-speed', 260);
        await setRangeValue(page, '#wind-angle', 30);
        await setRangeValue(page, '#steer', 12);
        await page.locator('#drs-toggle').click();
        await page.waitForFunction(() => {
          const curState = window.aeroStudio?.airflow?.state;
          return curState && curState.groundSpeed === 260 && curState.windAngle === 30 && curState.steer === 12 && curState.drs === 1;
        }, null, { timeout: 10000 });

        await openPanel(page, 'explore');
        await page.locator('#studio-reset').click();

        await page.waitForFunction(() => {
          const studio = window.aeroStudio;
          const curState = studio?.airflow?.state;
          return Boolean(
            studio?.ready
            && studio.modelId === 'rb16b'
            && studio.environment?.name === 'wind'
            && curState
            && curState.groundSpeed === 180
            && curState.windAngle === 0
            && curState.steer === 0
            && curState.drs === 0
            && studio.camera?.view === 'hero'
            && studio.camera?.freeMode === false,
          );
        }, null, { timeout: 30000 });
      });
    },
  },

  {
    name: 'manifest-fail-rollback-retry',
    async run(browser, baseUrl) {
      await runInContext(browser, baseUrl, { ignoreRequestErrors: true }, async (page, _ctx, pageErrors) => {
        await waitForStudioReady(page, { pageErrors });
        const manifestPattern = '**/flow/rb19/display/manifest.json*';
        let manifestAborted = false;
        await page.route(manifestPattern, route => {
          manifestAborted = true;
          route.abort('failed');
        });

        await page.locator('[data-model="rb19"]').click();
        await page.waitForFunction(() => {
          const errorEl = document.getElementById('error');
          const retryEl = document.getElementById('retry');
          return Boolean(errorEl && !errorEl.hidden && retryEl && !retryEl.hidden);
        }, null, { timeout: 25000 });
        assert.equal(manifestAborted, true, 'Expected RB19 flow manifest request to be aborted');

        const rolledBack = await page.evaluate(storageKey => {
          let stored = null;
          try { stored = JSON.parse(localStorage.getItem(storageKey) || 'null'); } catch {}
          return {
            modelId: window.aeroStudio.modelId,
            stateModel: window.aeroStudio.airflow.state.model,
            downforceN: Math.round(window.aeroStudio.forces.downforceN),
            storedModel: stored?.model ?? null,
            rb16bPressed: document.querySelector('[data-model="rb16b"]')?.getAttribute('aria-pressed'),
            rb19Pressed: document.querySelector('[data-model="rb19"]')?.getAttribute('aria-pressed'),
          };
        }, STORAGE_KEY);

        assert.equal(rolledBack.modelId, 'rb16b', `modelId must roll back to rb16b, got ${rolledBack.modelId}`);
        assert.equal(rolledBack.stateModel, 'rb16b', `state.model must roll back to rb16b, got ${rolledBack.stateModel}`);
        assert.equal(rolledBack.downforceN, 5895, `forces.downforceN must remain RB16B (5895 N), got ${rolledBack.downforceN}`);
        assert(rolledBack.storedModel === null || rolledBack.storedModel === 'rb16b', `localStorage model must remain rb16b, got ${rolledBack.storedModel}`);
        assert.equal(rolledBack.rb16bPressed, 'true', 'RB16B button aria-pressed must remain true after manifest failure');
        assert.equal(rolledBack.rb19Pressed, 'false', 'RB19 button aria-pressed must remain false after manifest failure');

        await page.unroute(manifestPattern);
        await page.locator('#retry').click();

        await page.waitForFunction(() => {
          const errorEl = document.getElementById('error');
          const studio = window.aeroStudio;
          const airflowState = studio?.airflow;
          const forceData = studio?.forces;
          return Boolean(
            errorEl && errorEl.hidden
            && studio?.ready
            && studio.modelId === 'rb19'
            && airflowState && !airflowState.workerPending && airflowState.visible
            && airflowState.state?.model === 'rb19'
            && forceData && Math.round(forceData.downforceN) === 6355,
          );
        }, null, { timeout: 30000 });
      });
    },
  },

  {
    name: 'same-car-baseline-independent',
    async run(browser, baseUrl) {
      await runInContext(browser, baseUrl, {}, async (page, _ctx, pageErrors) => {
        await waitForStudioReady(page, { pageErrors });
        await openPanel(page, 'analysis');
        await page.locator('#baseline-pin').click();

        await page.waitForFunction(() => {
          const ext = window.aeroStudio?.extensions;
          const overlayEl = document.getElementById('compare-curtain');
          return Boolean(
            ext?.curtainActive
            && ext?.baselineActive
            && ext?.curtainPeerReady
            && overlayEl && !overlayEl.hidden,
          );
        }, null, { timeout: 30000 });

        await page.locator('#compare-curtain-tools').click();
        await openPanel(page, 'conditions');
        await setRangeValue(page, '#ground-speed', 260);
        await page.locator('#drs-toggle').click();
        await page.waitForFunction(() => {
          const curState = window.aeroStudio?.airflow?.state;
          return Boolean(curState && curState.groundSpeed === 260 && curState.drs === 1);
        }, null, { timeout: 10000 });

        const comparisonSnap = await page.evaluate(() => ({
          liveSpeed: window.aeroStudio.airflow.state.groundSpeed,
          liveDrs: window.aeroStudio.airflow.state.drs,
          baselineCondition: window.aeroStudio.extensions.baselineCondition,
          curtainLeft: window.aeroStudio.extensions.curtainLeft,
          curtainRight: window.aeroStudio.extensions.curtainRight,
        }));
        assert.equal(comparisonSnap.liveSpeed, 260);
        assert.equal(comparisonSnap.liveDrs, 1);
        assert.equal(comparisonSnap.curtainLeft, 'rb16b');
        assert.equal(comparisonSnap.curtainRight, 'rb16b');
        assert.equal(comparisonSnap.baselineCondition?.groundSpeed, 180);
        assert.equal(comparisonSnap.baselineCondition?.drs, 0);

        await openPanel(page, 'analysis');
        await page.locator('#baseline-clear').click();
        await page.waitForFunction(() => {
          const ext = window.aeroStudio?.extensions;
          const overlayEl = document.getElementById('compare-curtain');
          return Boolean(ext && ext.baselineActive === false && ext.curtainActive === false && overlayEl && overlayEl.hidden);
        }, null, { timeout: 10000 });
      });
    },
  },

  {
    name: 'auto-experiment-manual-stop',
    async run(browser, baseUrl) {
      await runInContext(browser, baseUrl, {}, async (page, _ctx, pageErrors) => {
        await waitForStudioReady(page, { pageErrors });
        await openPanel(page, 'explore');
        await page.locator('#experiment-select').selectOption('speed');
        await page.locator('#experiment-toggle').click();

        await page.waitForFunction(() => {
          const ext = window.aeroStudio?.extensions;
          const toggleEl = document.getElementById('experiment-toggle');
          return Boolean(ext?.experimentActive === true && toggleEl?.getAttribute('aria-pressed') === 'true');
        }, null, { timeout: 5000 });

        await openPanel(page, 'conditions');
        await setRangeValue(page, '#ground-speed', 240);

        await page.waitForFunction(() => {
          const ext = window.aeroStudio?.extensions;
          const curState = window.aeroStudio?.airflow?.state;
          const toggleEl = document.getElementById('experiment-toggle');
          return Boolean(
            ext?.experimentActive === false
            && curState?.groundSpeed === 240
            && toggleEl?.getAttribute('aria-pressed') === 'false',
          );
        }, null, { timeout: 5000 });

        await page.waitForTimeout(1200);
        const settled = await page.evaluate(() => ({
          experimentActive: window.aeroStudio.extensions.experimentActive,
          groundSpeed: window.aeroStudio.airflow.state.groundSpeed,
        }));
        assert.equal(settled.experimentActive, false, 'Experiment must stay stopped after manual takeover');
        assert.equal(settled.groundSpeed, 240, 'Manual speed must remain untouched after experiment stops');
      });
    },
  },

  {
    name: 'share-link-no-storage-pollution',
    async run(browser, baseUrl) {
      await runInContext(browser, baseUrl, {}, async (page, _ctx, pageErrors) => {
        await waitForStudioReady(page, { pageErrors });
        await openPanel(page, 'conditions');
        await setRangeValue(page, '#ground-speed', 185);
        await setRangeValue(page, '#ground-speed', 180);
        await page.waitForTimeout(300);

        const storedBefore = await page.evaluate(storageKey => {
          const raw = localStorage.getItem(storageKey);
          return raw ? JSON.parse(raw) : null;
        }, STORAGE_KEY);
        assert.equal(storedBefore?.model, 'rb16b');
        assert.equal(storedBefore?.groundSpeed, 180);
        assert.equal(storedBefore?.environment, 'wind');

        const shareHash = encodeSnapshot({
          state: {
            model: 'rb19',
            groundSpeed: 260,
            windAngle: 30,
            steer: 10,
            drs: 1,
            environment: 'monza',
            view: 'front',
            freeMode: false,
            flow: true,
            flowDensity: 100,
          },
          studioExt: {
            flowStyle: 'smoke',
            smokeRakeX: 0,
            sliceEnabled: false,
            sliceAxis: 'x',
            slicePosition: 0,
            sliceMetric: 'speed',
          },
          cameraPose: null,
          probe: null,
        });

        await page.goto(`${baseUrl}${shareHash}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await waitForStudioReady(page, { requireFlow: false, pageErrors });

        await page.waitForFunction(() => {
          const studio = window.aeroStudio;
          const curState = studio?.airflow?.state;
          return Boolean(
            studio?.ready
            && studio?.modelId === 'rb19'
            && studio?.environment?.name === 'monza'
            && studio?.airflow && !studio.airflow.workerPending && studio.airflow.smokeVisible
            && curState?.groundSpeed === 260
            && curState?.windAngle === 30
            && curState?.steer === 10
            && curState?.drs === 1,
          );
        }, null, { timeout: 30000 });

        const afterShare = await page.evaluate(storageKey => {
          const raw = localStorage.getItem(storageKey);
          return {
            stored: raw ? JSON.parse(raw) : null,
            persistenceSuppressed: window.aeroStudio.extensions.persistenceSuppressed,
            snapshotApplied: window.aeroStudio.extensions.snapshotApplied,
          };
        }, STORAGE_KEY);

        assert.equal(afterShare.snapshotApplied, true);
        assert.equal(afterShare.persistenceSuppressed, true);
        assert.equal(afterShare.stored?.model, 'rb16b', 'Shared link must not overwrite stored model');
        assert.equal(afterShare.stored?.groundSpeed, 180, 'Shared link must not overwrite stored groundSpeed');
        assert.equal(afterShare.stored?.environment, 'wind', 'Shared link must not overwrite stored environment');
      });
    },
  },

  {
    name: 'dual-probe-still-wind',
    async run(browser, baseUrl) {
      await runInContext(browser, baseUrl, {}, async (page, _ctx, pageErrors) => {
        await waitForStudioReady(page, { pageErrors });
        await openPanel(page, 'analysis');
        await page.locator('#probe-toggle').click();
        await page.waitForFunction(() => window.aeroStudio?.extensions?.probeEnabled === true, null, { timeout: 5000 });
        await closePanel(page, 'analysis');

        const hitPair = await page.evaluate(() => {
          const viewportEl = document.getElementById('viewport');
          const rect = viewportEl.getBoundingClientRect();
          const found = [];
          for (const ratioY of [0.52, 0.48, 0.56]) {
            for (const ratioX of [0.44, 0.50, 0.56, 0.60, 0.40]) {
              const clientX = Math.round(rect.width * ratioX);
              const clientY = Math.round(rect.height * ratioY);
              const hits = window.aeroStudio.pickAt(clientX, clientY);
              if (hits && hits.length > 0) {
                const candidate = { x: rect.left + clientX, y: rect.top + clientY };
                if (!found.length || Math.hypot(candidate.x - found[0].x, candidate.y - found[0].y) > 48) {
                  found.push(candidate);
                  if (found.length === 2) return found;
                }
              }
            }
          }
          return [
            { x: rect.left + rect.width * 0.46, y: rect.top + rect.height * 0.52 },
            { x: rect.left + rect.width * 0.56, y: rect.top + rect.height * 0.50 },
          ];
        });

        await page.mouse.move(hitPair[0].x, hitPair[0].y);
        await page.waitForFunction(() => Boolean(window.aeroStudio?.airflow?.probeResult?.valid), null, { timeout: 10000 });
        await page.mouse.click(hitPair[0].x, hitPair[0].y);
        await page.waitForFunction(() => (
          window.aeroStudio?.extensions?.probePinned === true
          && window.aeroStudio?.airflow?.probeResult?.valid === true
          && window.aeroStudio.airflow.probeResult.speedKmh > 10
        ), null, { timeout: 10000 });

        await openPanel(page, 'analysis');
        await page.locator('#probe-slot-b').click();
        await page.waitForFunction(() => (
          window.aeroStudio?.extensions?.probeActiveSlot === 'B'
          && document.getElementById('probe-slot-b')?.getAttribute('aria-pressed') === 'true'
        ), null, { timeout: 5000 });
        await closePanel(page, 'analysis');

        await page.mouse.move(hitPair[1].x, hitPair[1].y);
        await page.mouse.click(hitPair[1].x, hitPair[1].y);
        await page.waitForFunction(() => {
          const ext = window.aeroStudio?.extensions;
          const airflowState = window.aeroStudio?.airflow;
          return Boolean(
            ext?.probePinned === true
            && ext?.probeSecondaryPinned === true
            && airflowState?.probeResult?.valid === true
            && airflowState.probeResult.speedKmh > 10
            && airflowState?.probeSecondaryResult?.valid === true
            && airflowState.probeSecondaryResult.speedKmh > 10,
          );
        }, null, { timeout: 15000 });

        await openPanel(page, 'analysis');
        await page.waitForFunction(() => {
          const compEl = document.getElementById('probe-comparison');
          return Boolean(compEl && !compEl.hidden && compEl.textContent && compEl.textContent.includes('B'));
        }, null, { timeout: 5000 });

        await openPanel(page, 'conditions');
        await setRangeValue(page, '#ground-speed', 0);
        await page.waitForFunction(() => {
          const ext = window.aeroStudio?.extensions;
          const airflowState = window.aeroStudio?.airflow;
          const primaryCleared = !airflowState?.probeResult || !airflowState.probeResult.valid || airflowState.probeResult.speedKmh < 1;
          const secondaryCleared = !airflowState?.probeSecondaryResult || !airflowState.probeSecondaryResult.valid || airflowState.probeSecondaryResult.speedKmh < 1;
          return Boolean(
            airflowState?.state?.groundSpeed === 0
            && ext?.probePinned === true
            && ext?.probeSecondaryPinned === true
            && primaryCleared
            && secondaryCleared,
          );
        }, null, { timeout: 10000 });

        await setRangeValue(page, '#ground-speed', 180);
        await page.waitForFunction(() => {
          const ext = window.aeroStudio?.extensions;
          const airflowState = window.aeroStudio?.airflow;
          return Boolean(
            airflowState && !airflowState.workerPending && airflowState.state.groundSpeed === 180
            && ext?.probePinned === true
            && ext?.probeSecondaryPinned === true
            && airflowState.probeResult?.valid === true
            && airflowState.probeResult.speedKmh > 10
            && airflowState.probeSecondaryResult?.valid === true
            && airflowState.probeSecondaryResult.speedKmh > 10,
          );
        }, null, { timeout: 15000 });
      });
    },
  },

  {
    name: 'delta-slice-change-and-exit',
    async run(browser, baseUrl) {
      await runInContext(browser, baseUrl, {}, async (page, _ctx, pageErrors) => {
        await waitForStudioReady(page, { pageErrors });
        await openPanel(page, 'analysis');
        await page.locator('#compare-curtain-btn').click();
        await page.waitForFunction(() => {
          const ext = window.aeroStudio?.extensions;
          return Boolean(ext?.curtainActive && ext?.curtainPeerReady);
        }, null, { timeout: 30000 });

        await page.locator('#compare-curtain-tools').click();
        await openPanel(page, 'analysis');
        await page.locator('#slice-toggle').click();
        await page.locator('[data-slice-metric="delta"]').click();
        await page.waitForFunction(() => {
          const ext = window.aeroStudio?.extensions;
          const airflowState = window.aeroStudio?.airflow;
          return Boolean(
            ext?.sliceMetric === 'delta'
            && ext?.deltaActive === true
            && ext?.deltaReady === true
            && Boolean(ext?.deltaPairKey)
            && ext?.mainSliceHasData === true
            && ext?.peerSliceHasData === true
            && airflowState?.sliceVisible === true,
          );
        }, null, { timeout: 15000 });

        const initialPairKey = await page.evaluate(() => window.aeroStudio.extensions.deltaPairKey);
        await setRangeValue(page, '#slice-pos', 0.35);
        await page.waitForFunction(prevPairKey => {
          const ext = window.aeroStudio?.extensions;
          const posText = document.getElementById('slice-pos-value')?.textContent || '';
          return Boolean(
            ext?.sliceMetric === 'delta'
            && ext?.deltaReady === true
            && Boolean(ext?.deltaPairKey)
            && ext.deltaPairKey !== prevPairKey
            && ext?.mainSliceHasData === true
            && ext?.peerSliceHasData === true
            && posText.includes('0.35'),
          );
        }, initialPairKey, { timeout: 15000 });

        await page.locator('#compare-curtain-exit').click();
        await page.waitForFunction(() => {
          const ext = window.aeroStudio?.extensions;
          return Boolean(
            ext
            && ext.curtainActive === false
            && ext.sliceMetric === 'speed'
            && ext.deltaActive === false,
          );
        }, null, { timeout: 10000 });
      });
    },
  },

  {
    name: 'photo-capture-real-car-restore',
    async run(browser, baseUrl) {
      await runInContext(browser, baseUrl, {}, async (page, _ctx, pageErrors) => {
        await waitForStudioReady(page, { pageErrors });

        const beforeCapture = await page.evaluate(() => ({
          modelId: window.aeroStudio.modelId,
          envName: window.aeroStudio.environment.name,
          width: window.aeroStudio.metrics.width,
          height: window.aeroStudio.metrics.height,
          pixelRatio: window.aeroStudio.metrics.pixelRatio,
          cameraPos: window.aeroStudio.camera.position.slice(),
          cameraTarget: window.aeroStudio.camera.target.slice(),
        }));

        const captureResult = await page.evaluate(async () => window.aeroStudio.capturePhoto2K(true));
        assert(captureResult && captureResult.width === 2560 && captureResult.height === 1440, '2K capture must produce 2560x1440 output');
        assert(captureResult.bytes > 10000, `Expected non-empty real car PNG (>10KB), got ${captureResult.bytes}`);
        assert(captureResult.filename.endsWith('.png'), `Expected .png filename, got ${captureResult.filename}`);

        const afterCapture = await page.evaluate(() => ({
          modelId: window.aeroStudio.modelId,
          envName: window.aeroStudio.environment.name,
          width: window.aeroStudio.metrics.width,
          height: window.aeroStudio.metrics.height,
          pixelRatio: window.aeroStudio.metrics.pixelRatio,
          cameraPos: window.aeroStudio.camera.position.slice(),
          cameraTarget: window.aeroStudio.camera.target.slice(),
        }));

        assert.equal(afterCapture.modelId, beforeCapture.modelId);
        assert.equal(afterCapture.envName, beforeCapture.envName);
        assert.equal(afterCapture.width, beforeCapture.width);
        assert.equal(afterCapture.height, beforeCapture.height);
        assert.equal(afterCapture.pixelRatio, beforeCapture.pixelRatio);
        for (let idx = 0; idx < 3; idx++) {
          assert(
            Math.abs(afterCapture.cameraPos[idx] - beforeCapture.cameraPos[idx]) < 1e-3,
            `Camera position[${idx}] must restore after capture`,
          );
          assert(
            Math.abs(afterCapture.cameraTarget[idx] - beforeCapture.cameraTarget[idx]) < 1e-3,
            `Camera target[${idx}] must restore after capture`,
          );
        }
      });
    },
  },
];

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { chromium } = await loadPlaywright(opts.playwright);
  const selected = opts.only ? CASES.filter(c => opts.only.includes(c.name)) : CASES;
  if (!selected.length) {
    console.error(`No matching E2E cases for --only=${opts.only?.join(',')}`);
    process.exit(2);
  }

  let server = null;
  let browser = null;
  try {
    const baseUrl = EXTERNAL_URL || (server = await startIsolatedServer(DEFAULT_PORT)).baseUrl;
    browser = await chromium.launch({
      headless: true,
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'],
    });

    let passed = 0;
    let failed = 0;
    for (const tc of selected) {
      const t0 = performance.now();
      try {
        await tc.run(browser, baseUrl);
        passed++;
        console.log(`PASS ${tc.name} (${((performance.now() - t0) / 1000).toFixed(1)}s)`);
      } catch (err) {
        failed++;
        console.error(`FAIL ${tc.name} (${((performance.now() - t0) / 1000).toFixed(1)}s): ${err.message}`);
      }
    }
    console.log(`\nE2E summary: ${passed} passed, ${failed} failed (base=${baseUrl})`);
    if (failed > 0) process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) await server.stop().catch(() => {});
  }
}

await main();
