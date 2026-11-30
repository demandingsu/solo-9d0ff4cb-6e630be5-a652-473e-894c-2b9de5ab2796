/*
 * Two-tab demo on the reading page: manuscript switch + refresh resume.
 *
 * Reproduces the reported scenario end to end:
 *   甲 and 乙 both have the big-text reader open;
 *   乙 pastes a new manuscript and pages through it while 甲 stays on the old;
 *   on refresh each tab reopens the last successfully saved manuscript and
 *   resumes at the position saved by that manuscript — never the other tab's.
 *
 * Screenshots are written to /tmp/reader-demo-*.png.
 *
 * Run (server must be up):
 *   BASE_URL=http://127.0.0.1:8000 node tests/demo.twotab.js
 */
'use strict';

const { chromium } = require('/tmp/pw/node_modules/playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8000';

function manuscript(tag, pages) {
  const out = [];
  for (let i = 1; i <= pages; i++) {
    out.push('【p' + i + '】');
    out.push(tag + '第' + i + '段' + ('内容'.repeat(260) + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' + i));
  }
  return out.join('\n');
}

const log = (step, detail) =>
  console.log('[' + step + '] ' + detail);

(async () => {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const tabA = await ctx.newPage(); // 甲
  const tabB = await ctx.newPage(); // 乙

  const OLD = manuscript('旧稿', 8);
  const NEW = manuscript('新稿', 8);

  log('1', '甲打开阅读页，载入旧稿，翻到第 3 屏');
  await tabA.goto(BASE + '/', { waitUntil: 'networkidle' });
  await tabA.evaluate((t) => window.__reader.loadText(t), OLD);
  await tabA.waitForTimeout(120);
  await tabA.evaluate(() => window.__reader.go(2));
  await tabA.waitForTimeout(120);
  const aPos = await tabA.evaluate(() => ({
    id: window.__reader.session().id,
    idx: window.__reader.state.index,
    anchor: window.__reader.state.anchor
  }));
  log(' ', '甲 session=' + aPos.id.slice(0, 10) + '… 屏=' + aPos.idx + ' anchor=' + aPos.anchor);
  await tabA.screenshot({ path: '/tmp/reader-demo-1-jia-old.png' });

  log('2', '乙打开同一阅读页：自动续读到甲保存的旧稿位置');
  await tabB.goto(BASE + '/', { waitUntil: 'networkidle' });
  await tabB.waitForTimeout(150);
  const bResume = await tabB.evaluate(() => ({
    idx: window.__reader.state.index,
    anchor: window.__reader.state.anchor
  }));
  log(' ', '乙续读 屏=' + bResume.idx + ' anchor=' + bResume.anchor +
    '（与甲一致：' + (bResume.anchor === aPos.anchor) + '）');

  log('3', '乙贴入新稿，翻几屏；甲仍停在旧稿');
  await tabB.evaluate((t) => window.__reader.loadText(t), NEW);
  await tabB.waitForTimeout(120);
  await tabB.evaluate(() => window.__reader.go(3));
  await tabB.waitForTimeout(120);
  const bNew = await tabB.evaluate(() => ({
    id: window.__reader.session().id,
    idx: window.__reader.state.index,
    anchor: window.__reader.state.anchor
  }));
  const aStill = await tabA.evaluate(() => ({
    id: window.__reader.session().id,
    idx: window.__reader.state.index
  }));
  log(' ', '乙新稿 session=' + bNew.id.slice(0, 10) + '… 屏=' + bNew.idx + ' anchor=' + bNew.anchor);
  log(' ', '甲手里仍是旧稿 session=' + aStill.id.slice(0, 10) + '… 屏=' + aStill.idx +
    '（未被乙换掉：' + (aStill.id === aPos.id) + '）');
  await tabB.screenshot({ path: '/tmp/reader-demo-2-yi-new.png' });

  log('4', '甲在旧稿上再翻一屏：不得改动乙新稿的进度');
  await tabA.evaluate(() => window.__reader.go(1));
  await tabA.waitForTimeout(100);
  const newMeta = await tabB.evaluate((id) =>
    JSON.parse(localStorage.getItem(window.__reader.storageKeys.LS_META_PREFIX_V2 + id)).anchor,
    bNew.id);
  log(' ', '乙新稿已保存 anchor=' + newMeta + '（仍=' + bNew.anchor + '：' +
    (newMeta === bNew.anchor) + '）');

  log('5', '乙刷新：打开最近保存的新稿，按新稿位置续读，不跳回甲的进度');
  await tabB.reload({ waitUntil: 'networkidle' });
  await tabB.waitForTimeout(150);
  const bAfter = await tabB.evaluate(() => ({
    id: window.__reader.session().id,
    idx: window.__reader.state.index,
    anchor: window.__reader.state.anchor
  }));
  log(' ', '乙刷新后 session 匹配=' + (bAfter.id === bNew.id) +
    ' 屏=' + bAfter.idx + ' anchor=' + bAfter.anchor +
    '（回到自己的位置：' + (bAfter.anchor === bNew.anchor && bAfter.idx === bNew.idx) + '）');
  await tabB.screenshot({ path: '/tmp/reader-demo-3-yi-refresh.png' });

  log('6', '甲刷新：按规则同样打开最近一次保存的稿件（乙的新稿）与该稿进度');
  await tabA.reload({ waitUntil: 'networkidle' });
  await tabA.waitForTimeout(150);
  const aAfter = await tabA.evaluate(() => ({
    id: window.__reader.session().id,
    idx: window.__reader.state.index,
    anchor: window.__reader.state.anchor
  }));
  log(' ', '甲刷新后 session 匹配新稿=' + (aAfter.id === bNew.id) +
    ' anchor=' + aAfter.anchor + '（=' + bNew.anchor + '：' +
    (aAfter.anchor === bNew.anchor) + '）');
  await tabA.screenshot({ path: '/tmp/reader-demo-4-jia-refresh.png' });

  const ok =
    bResume.anchor === aPos.anchor &&
    aStill.id === aPos.id &&
    newMeta === bNew.anchor &&
    bAfter.id === bNew.id && bAfter.anchor === bNew.anchor && bAfter.idx === bNew.idx &&
    aAfter.id === bNew.id && aAfter.anchor === bNew.anchor;

  console.log('\n演示结果: ' + (ok ? '全部符合预期 ✅' : '存在不符 ❌'));
  console.log('截图: /tmp/reader-demo-1..4-*.png');
  await browser.close();
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
