/*
 * End-to-end tests for local resume semantics.
 *
 * Covers:
 *   1. two tabs, staggered paging, manuscript switch, refresh ownership
 *   2. refresh reopens the last successfully saved manuscript at its position
 *   3. re-pasting a byte-identical body still starts a fresh session at page 1
 *   4. an old tab cannot modify the newer manuscript's progress
 *   5. page turns persist position only and never rewrite the body key
 *   6. storage failure: current page stays readable, refresh restores the
 *      previous saved manuscript and its position
 *   7. legacy v1 archives (bigreader.text.v1 / anchor.v1) still resume
 *
 * Run (server must be up):
 *   BASE_URL=http://127.0.0.1:8000 node tests/resume.test.js
 */
'use strict';

const { chromium } = require('/tmp/pw/node_modules/playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8000';
let passed = 0;
const failures = [];

function ok(name, cond, extra) {
  if (cond) {
    passed++;
    console.log('  ok - ' + name);
  } else {
    failures.push(name + (extra ? ' :: ' + extra : ''));
    console.log('  FAIL - ' + name + (extra ? ' :: ' + extra : ''));
  }
}

// Distinct, long, multi-page manuscripts so every target screen page exists.
function manuscript(tag, pages) {
  const out = [];
  for (let i = 1; i <= pages; i++) {
    out.push('【p' + i + '】');
    out.push(tag + '第' + i + '段' + ('内容'.repeat(260) + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' + i));
  }
  return out.join('\n');
}

// Anchors are aligned to screen-page starts: after reflow/boot the stored
// offset gets snapped to the first char of the screen page containing it.
async function pageStartContaining(page, offset) {
  return page.evaluate((off) => {
    const pages = window.__reader.state.pages;
    const i = window.__reader.core.findPageForOffset(pages, off);
    return pages[i].start;
  }, offset);
}

async function sessionInfo(page) {
  return page.evaluate(() => window.__reader.session());
}

async function idx(page) {
  return page.evaluate(() => window.__reader.state.index);
}

async function anchor(page) {
  return page.evaluate(() => window.__reader.state.anchor);
}

async function pageCount(page) {
  return page.evaluate(() => window.__reader.state.pages.length);
}

async function load(page, text) {
  await page.evaluate((t) => window.__reader.loadText(t), text);
  await page.waitForTimeout(120);
}

async function lsGet(page, key) {
  return page.evaluate((k) => localStorage.getItem(k), key);
}

async function lsAll(page) {
  return page.evaluate(() => {
    const out = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      out[k] = localStorage.getItem(k);
    }
    return out;
  });
}

async function metaAnchor(page, id) {
  return page.evaluate((id) => {
    const r = window.__reader;
    const raw = localStorage.getItem(r.storageKeys.LS_META_PREFIX_V2 + id);
    return raw ? JSON.parse(raw).anchor : null;
  }, id);
}

async function fillStorage(page, keyPrefix) {
  // grow a junk key until the quota is genuinely exhausted (real setItem path)
  return page.evaluate((prefix) => new Promise((resolve) => {
    let chunk = 'x'.repeat(1024 * 64);
    let junk = '';
    let wrote = 0;
    const write = () => {
      try {
        junk += chunk;
        localStorage.setItem(prefix + 'junk', junk);
        wrote = junk.length;
        setTimeout(write, 0);
      } catch (e) {
        resolve(wrote);
      }
    };
    write();
  }), keyPrefix);
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const viewport = { width: 1280, height: 900 };

  /* =====================================================================
   * Group A: two tabs on the same origin (shared localStorage), manuscript
   * switch, staggered paging and refresh ownership.
   * ===================================================================== */
  const ctxA = await browser.newContext({ viewport });
  const tabA = await ctxA.newPage(); // 甲
  const tabB = await ctxA.newPage(); // 乙
  tabA.on('pageerror', (e) => failures.push('tabA pageerror: ' + e.message));
  tabB.on('pageerror', (e) => failures.push('tabB pageerror: ' + e.message));

  const OLD = manuscript('旧稿', 8);
  const NEW = manuscript('新稿', 8);

  // 甲 opens the old manuscript, reads to screen page 3
  await tabA.goto(BASE + '/', { waitUntil: 'networkidle' });
  await load(tabA, OLD);
  const oldId = (await sessionInfo(tabA)).id;
  const oldN = await pageCount(tabA);
  ok('old manuscript saved as a v2 doc with a fresh id', typeof oldId === 'string' && oldId.length > 4);
  ok('test manuscript paginates beyond every target page', oldN >= 6, 'pages=' + oldN);
  await tabA.evaluate(() => window.__reader.go(2));
  const oldAAnchor = await anchor(tabA);
  ok('甲 paged into the old manuscript', (await idx(tabA)) === 2 && oldAAnchor > 0);

  // 乙 opens the same page (same shared storage) and resumes at 甲's position
  await tabB.goto(BASE + '/', { waitUntil: 'networkidle' });
  ok('乙 refresh/reopen resumes the saved manuscript and position',
    (await idx(tabB)) === 2 && (await anchor(tabB)) === oldAAnchor,
    JSON.stringify({ idx: await idx(tabB), anchor: await anchor(tabB), want: oldAAnchor }));

  // 乙 pastes a brand-new manuscript and reads a few pages
  await load(tabB, NEW);
  const newId = (await sessionInfo(tabB)).id;
  ok('乙 new manuscript gets its own distinct doc id', newId !== oldId);
  const newN = await pageCount(tabB);
  await tabB.evaluate(() => window.__reader.go(3));
  const newBIdx = await idx(tabB);
  const newBAnchor = await anchor(tabB);
  ok('乙 paged into the new manuscript', newBIdx === 3 && newBAnchor > 0);

  // the pointer now names 乙's manuscript
  const pointer = await tabB.evaluate(() => window.__reader.pointer());
  ok('storage pointer switched to the newest saved manuscript', pointer.id === newId);

  // 甲 is still holding the old manuscript in memory and can keep paging it
  ok('甲 still holds the old manuscript after 乙 switched',
    (await sessionInfo(tabA)).id === oldId);
  const idxBeforeA = await idx(tabA);
  await tabA.evaluate(() => window.__reader.go(1));
  ok('甲 can still page the old manuscript forward', (await idx(tabA)) === idxBeforeA + 1);
  await tabA.evaluate(() => window.__reader.go(-1));
  ok('甲 can still page the old manuscript backward', (await idx(tabA)) === idxBeforeA);

  // 甲's paging must not touch the NEW manuscript's saved position
  const newMetaAfterA = await metaAnchor(tabB, newId);
  ok('old tab paging does not modify the new manuscript progress',
    newMetaAfterA === newBAnchor, JSON.stringify({ got: newMetaAfterA, want: newBAnchor }));

  // 乙 refreshes: must reopen 乙's new manuscript at 乙's own position,
  // never jump back to 甲's old-manuscript progress.
  await tabB.reload({ waitUntil: 'networkidle' });
  await tabB.waitForTimeout(150);
  const reloaded = await sessionInfo(tabB);
  ok('乙 refresh reopens the last saved (new) manuscript', reloaded.mode === 'v2' && reloaded.id === newId);
  ok('乙 refresh resumes at 乙 own saved position, not 甲 progress',
    (await anchor(tabB)) === newBAnchor && (await idx(tabB)) === newBIdx,
    JSON.stringify({ anchor: await anchor(tabB), idx: await idx(tabB) }));

  // 甲 refreshes: the rule says refresh opens the last successfully saved
  // manuscript (乙's new one), while 甲's old manuscript remains stored.
  await tabA.reload({ waitUntil: 'networkidle' });
  await tabA.waitForTimeout(150);
  ok('甲 refresh also reopens the last saved manuscript',
    (await sessionInfo(tabA)).id === newId);
  ok('甲 refresh resumes at the new manuscript saved position',
    (await anchor(tabA)) === newBAnchor);

  /* ---- body key invariance: page turns never rewrite the text ---- */
  const textKey = (await tabB.evaluate(() => window.__reader.storageKeys.LS_TEXT_PREFIX_V2)) + newId;
  const bodyBefore = await lsGet(tabB, textKey);
  await tabB.evaluate((n) => { for (let i = 0; i < n; i++) window.__reader.go(1); }, newN - 4);
  await tabB.evaluate((n) => { for (let i = 0; i < n; i++) window.__reader.go(-1); }, newN - 4);
  await tabB.waitForTimeout(100);
  const bodyAfter = await lsGet(tabB, textKey);
  ok('paging back and forth leaves the stored body byte-identical',
    bodyBefore === bodyAfter && bodyBefore === NEW);

  /* ---- re-pasting a byte-identical body starts a fresh reading session ---- */
  const prePointer = await tabB.evaluate(() => window.__reader.pointer());
  await load(tabB, NEW); // exact same string again
  const again = await sessionInfo(tabB);
  ok('identical re-paste mints a new doc id', again.id !== prePointer.id);
  ok('identical re-paste starts reading from page one (anchor 0)',
    (await idx(tabB)) === 0 && (await anchor(tabB)) === 0);
  const againPointer = await tabB.evaluate(() => window.__reader.pointer());
  ok('identical re-paste becomes the current pointer', againPointer.id === again.id);

  // the previous manuscript's saved progress is untouched by the new session
  const prevMetaNow = await metaAnchor(tabB, prePointer.id);
  ok('previous session progress stays at its own saved anchor',
    prevMetaNow === newBAnchor, JSON.stringify({ got: prevMetaNow, want: newBAnchor }));

  await ctxA.close();

  /* =====================================================================
   * Group B: storage failure (quota) — readable now, previous save restored
   * on refresh.
   * ===================================================================== */
  const ctxB = await browser.newContext({ viewport });
  const pageQ = await ctxB.newPage();
  pageQ.on('pageerror', (e) => failures.push('quota pageerror: ' + e.message));
  await pageQ.goto(BASE + '/', { waitUntil: 'networkidle' });

  const GOOD = manuscript('已保存稿', 5);
  await load(pageQ, GOOD);
  const goodId = (await sessionInfo(pageQ)).id;
  await pageQ.evaluate(() => window.__reader.go(2));
  const goodAnchor = await anchor(pageQ);
  const goodTextKey = (await pageQ.evaluate(() => window.__reader.storageKeys.LS_TEXT_PREFIX_V2)) + goodId;
  const goodBody = await lsGet(pageQ, goodTextKey);

  // genuinely exhaust the quota through the real localStorage.setItem path
  const filled = await fillStorage(pageQ, 'bigreader.test.');
  ok('storage was actually exhausted by junk writes', filled > 0);

  const BIG = manuscript('超大新稿', 8) + '尾'.repeat(200000);
  await load(pageQ, BIG);
  const ephemeral = await sessionInfo(pageQ);
  ok('oversized new manuscript falls back to ephemeral (unsaved) mode',
    ephemeral.mode === 'ephemeral' && ephemeral.saved === false);
  ok('ephemeral manuscript is still fully readable on the current page',
    (await pageCount(pageQ)) > 1 && (await idx(pageQ)) === 0);
  const badge = await pageQ.locator('#saveState');
  ok('unsaved warning badge is visible', await badge.isVisible());
  ok('warning text explains refresh restores the previous manuscript',
    /未保存|存储空间不足|刷新/.test(await badge.textContent()));

  // nothing new got committed: pointer still names the previous manuscript
  const pointerDuringFailure = await pageQ.evaluate(() => window.__reader.pointer());
  ok('failed save leaves the pointer on the previous manuscript',
    pointerDuringFailure.id === goodId);
  const stored = await lsAll(pageQ);
  const v2TextKeys = Object.keys(stored).filter((k) =>
    k.startsWith('bigreader.doc.v2.text.') && k !== goodTextKey);
  ok('failed save leaves no partial new text key behind', v2TextKeys.length === 0,
    JSON.stringify(v2TextKeys));

  // paging the unsaved manuscript keeps working without errors
  await pageQ.evaluate(() => window.__reader.go(2));
  ok('unsaved manuscript can still be paged in memory', (await idx(pageQ)) === 2);

  // refresh: previous saved manuscript + its position come back
  await pageQ.reload({ waitUntil: 'networkidle' });
  await pageQ.waitForTimeout(150);
  ok('refresh restores the previous saved manuscript',
    (await sessionInfo(pageQ)).id === goodId);
  ok('refresh restores the previous saved position',
    (await anchor(pageQ)) === goodAnchor);
  ok('restored body is byte-identical to the previously saved one',
    await lsGet(pageQ, goodTextKey) === goodBody);
  ok('no warning badge after restoring a saved manuscript',
    !(await pageQ.locator('#saveState').isVisible()));

  await ctxB.close();

  /* =====================================================================
   * Group C: legacy v1 archive (old build) still resumes.
   * ===================================================================== */
  const ctxC = await browser.newContext({ viewport });
  const pageL = await ctxC.newPage();
  pageL.on('pageerror', (e) => failures.push('legacy pageerror: ' + e.message));
  await pageL.goto(BASE + '/', { waitUntil: 'networkidle' });

  const LEGACY = manuscript('旧版存档', 8);
  const legacyOffset = 137;
  await pageL.evaluate((t) => {
    localStorage.setItem(window.__reader.storageKeys.LS_TEXT_V1, t);
    localStorage.setItem(window.__reader.storageKeys.LS_ANCHOR_V1, '137');
  }, LEGACY);
  await pageL.reload({ waitUntil: 'networkidle' });
  await pageL.waitForTimeout(150);

  const legacySession = await sessionInfo(pageL);
  ok('legacy v1 archive is detected and resumed', legacySession.mode === 'legacy');
  const legacyWantStart = await pageStartContaining(pageL, legacyOffset);
  ok('legacy resume opens the screen page containing the saved v1 anchor',
    (await anchor(pageL)) === legacyWantStart && legacyWantStart <= legacyOffset,
    JSON.stringify({ got: await anchor(pageL), want: legacyWantStart }));
  const restoredText = await pageL.evaluate(() =>
    document.getElementById('sourceText').value);
  ok('legacy manuscript body is restored verbatim', restoredText === LEGACY);

  // paging a legacy tab keeps saving into the v1 anchor key only
  await pageL.evaluate(() => window.__reader.go(1));
  const v1AnchorAfter = await pageL.evaluate(() =>
    localStorage.getItem(window.__reader.storageKeys.LS_ANCHOR_V1));
  ok('legacy paging updates only the v1 anchor',
    parseInt(v1AnchorAfter, 10) === (await anchor(pageL)));
  const pointerNull = await pageL.evaluate(() => window.__reader.pointer());
  ok('legacy mode does not fabricate a v2 pointer', pointerNull === null);

  // once a new manuscript is saved, v2 takes over and v1 is retired
  const FRESH = manuscript('迁移后新稿', 4);
  await load(pageL, FRESH);
  ok('new paste after legacy switches the tab into v2 mode',
    (await sessionInfo(pageL)).mode === 'v2');
  const afterMigrate = await lsAll(pageL);
  ok('v1 archive keys are retired after a successful v2 save',
    afterMigrate['bigreader.text.v1'] === undefined &&
    afterMigrate['bigreader.anchor.v1'] === undefined);
  ok('v2 pointer exists after migration',
    JSON.parse(afterMigrate['bigreader.doc.v2']).id === (await sessionInfo(pageL)).id);

  await ctxC.close();
  await browser.close();

  console.log('\n' + passed + ' resume checks passed, ' + failures.length + ' failed');
  if (failures.length) {
    failures.forEach((f) => console.log('  - ' + f));
    process.exit(1);
  }
})().catch((e) => { console.error(e); process.exit(1); });
