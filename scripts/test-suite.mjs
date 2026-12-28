import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  parseCSV,
  normalizeSheetCsvUrl,
  normalizeMediaUrl,
  rowsToConfig,
  rowsToDeck,
  loadDeckPackage,
  listPresets,
  loadPreset,
  loadDeckFromCsvTexts,
} from '../src/sheets.mjs';
import { MemoryRoomStore } from '../src/store.mjs';
import { createAppContext } from '../src/router.mjs';
import { resolveByokConfig } from '../src/ai.mjs';
import vercelHandler from '../api/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

async function runTests() {
  console.log('1. Testing CSV parser & URL normalizers...');
  const csv = '\uFEFFkey,value\r\nevent_title,"AI, Workshop"\r\nprimary_color,#10b981\r\nbg_theme,CLEAN_LIGHT\r\n';
  const rows = parseCSV(csv);
  assert.equal(rows.length, 4);
  const cfg = rowsToConfig(rows);
  assert.equal(cfg.event_title, 'AI, Workshop');
  assert.equal(cfg.primary_color, '#10b981');
  assert.equal(cfg.bg_theme, 'CLEAN_LIGHT');

  assert.equal(
    normalizeMediaUrl('https://drive.google.com/file/d/1AbCDefG123/view?usp=sharing'),
    'https://drive.google.com/thumbnail?id=1AbCDefG123&sz=w1600'
  );
  assert.equal(normalizeMediaUrl('*(可放系統架構圖或試算表截圖)*'), '');
  assert.equal(
    normalizeSheetCsvUrl('https://docs.google.com/spreadsheets/d/1XYZ/edit#gid=42'),
    'https://docs.google.com/spreadsheets/d/1XYZ/export?format=csv&gid=42'
  );
  assert.equal(
    normalizeSheetCsvUrl('https://docs.google.com/document/d/1DocAbc/edit?usp=sharing'),
    'https://docs.google.com/document/d/1DocAbc/export?format=txt'
  );
  assert.equal(
    normalizeSheetCsvUrl('https://drive.google.com/file/d/1DriveFile/view?usp=sharing'),
    'https://drive.google.com/uc?export=download&id=1DriveFile'
  );

  console.log('2. Testing 15-slide showcase package (6 modes + 9 layouts), lecture preset & CSV/JSON export...');
  const pkg = await loadDeckPackage({});
  assert.equal(pkg.deck.length, 15, 'Default showcase deck should have 15 slides');
  for (const mode of ['QUADRANT', 'BUBBLE', 'MYTH', 'SPECTRUM', 'TREE', 'DANMAKU']) {
    assert.ok(pkg.deck.some((s) => s.mode === mode), `Showcase deck should include mode ${mode}`);
  }
  for (const layout of ['COVER', 'QUOTE', 'BULLETS', 'SPLIT', 'MEDIA', 'DIAGRAM', 'CHART', 'CARDS', 'LINKS']) {
    assert.ok(pkg.deck.some((s) => s.mode === 'SLIDE' && s.layout === layout), `Showcase deck should include layout ${layout}`);
  }
  assert.equal(pkg.config.primary_color, '#2563eb');
  assert.equal(pkg.config.bg_theme, 'CLEAN_LIGHT');
  assert.equal(pkg.config.event_subtitle, '適性揚才・科技賦能・看見孩子發光的樣子');

  const presets = listPresets();
  assert.ok(presets.some((p) => p.id === 'parent-orientation'));
  assert.ok(presets.some((p) => p.id === 'lecture'));
  assert.ok(presets.some((p) => p.id === 'sea'));
  const lecPkg = await loadPreset('lecture');
  assert.equal(lecPkg.deck.length, 28);
  const parentPkg = await loadPreset('parent-orientation');
  assert.equal(parentPkg.config.bg_theme, 'CLEAN_LIGHT');
  assert.equal(parentPkg.deck.length, 5);
  const seaPkg = await loadPreset('sea');
  assert.equal(seaPkg.config.bg_theme, 'WARM_PAPER');
  assert.equal(seaPkg.config.primary_color, '#1b4d3e');
  assert.equal(seaPkg.deck.length, 12);
  assert.equal(seaPkg.deck[0].layout, 'MEDIA');
  assert.equal(seaPkg.deck[0].mediaUrl, '/assets/sea-cover-1.webp');
  assert.ok(seaPkg.deck[1].body.startsWith('JOIN_QR'));
  assert.equal(seaPkg.deck[5].mode, 'MYTH');
  assert.equal(seaPkg.deck[5].options.length, 2);
  assert.equal(seaPkg.deck[5].correctOpt, 'opt_1');
  assert.equal(seaPkg.deck[5].timerSec, 25);
  assert.ok(seaPkg.deck.every((s) => Boolean(s.speakerNote)), 'All sea slides should keep speakerNote');
  assert.equal(seaPkg.deck[10].mode, 'QUADRANT');
  assert.equal(seaPkg.deck[11].mode, 'TREE');
  assert.deepEqual(seaPkg.deck[11].options.map((o) => o.label), ['安全', '升學', '自律', '快樂', '距離']);

  const jsonPkg = loadDeckFromCsvTexts({
    deckCsv: JSON.stringify({
      config: { event_title: 'JSON Deck', primary_color: '#10b981' },
      deck: [{ order: 1, mode: 'SLIDE', layout: 'CARDS', title: 'Steps', body: 'S1|A|B::S2|C|D', image_prompt: 'AI robot teacher' }],
    }),
  });
  assert.equal(jsonPkg.config.event_title, 'JSON Deck');
  assert.equal(jsonPkg.deck[0].imagePrompt, 'AI robot teacher');

  const uploadedPkg = loadDeckFromCsvTexts({
    deckCsv: 'order,mode,layout,title,body\n1,SLIDE,COVER,Test Import,Sub\n',
    configCsv: 'key,value\nevent_title,Imported Workshop\nprimary_color,#ec4899\n',
  });
  assert.equal(uploadedPkg.config.event_title, 'Imported Workshop');
  assert.equal(uploadedPkg.config.primary_color, '#ec4899');

  const inlineDeckRows = parseCSV(
    'order,mode,layout,title,body\n' +
    '0,CONFIG,event_title,,Custom Event\n' +
    '1,SLIDE,BULLETS,Intro,A|B|C\n' +
    '2,SLIDE,SPLIT,Compare,Left 1|Left 2::Right 1|Right 2\n'
  );
  const parsedInline = rowsToDeck(inlineDeckRows);
  assert.equal(parsedInline.inlineConfig.event_title, 'Custom Event');
  assert.deepEqual(parsedInline.deck[0].bullets, ['A', 'B', 'C']);
  assert.deepEqual(parsedInline.deck[1].columns.left, ['Left 1', 'Left 2']);
  assert.deepEqual(parsedInline.deck[1].columns.right, ['Right 1', 'Right 2']);

  console.log('3. Testing Step State Machine (BULLETS progressive reveal + MYTH READY/VOTING/REVEALED)...');
  const customPkg = await loadDeckPackage({});
  const store = new MemoryRoomStore(customPkg);

  // Find BULLETS slide (order 5 in sample-deck.csv)
  const bulletsIdx = customPkg.deck.findIndex((s) => s.mode === 'SLIDE' && s.layout === 'BULLETS');
  assert.ok(bulletsIdx >= 0);
  await store.gotoSlide('roomA', bulletsIdx);
  let st = await store.getStageState('roomA');
  assert.equal(st.subStep, 0);
  const maxBullets = st.bullets.length;
  for (let i = 1; i <= maxBullets; i++) {
    await store.nextStep('roomA');
    st = await store.getStageState('roomA');
    assert.equal(st.idx, bulletsIdx);
    assert.equal(st.subStep, i);
  }
  // Next press after all bullets advances to next slide
  await store.nextStep('roomA');
  st = await store.getStageState('roomA');
  assert.equal(st.idx, bulletsIdx + 1);
  assert.equal(st.subStep, 0);

  // Find MYTH slide
  const mythIdx = customPkg.deck.findIndex((s) => s.mode === 'MYTH');
  assert.ok(mythIdx >= 0);
  await store.gotoSlide('roomA', mythIdx);
  st = await store.getStageState('roomA');
  assert.equal(st.phase, 'READY');
  // Vote blocked during READY
  const rReady = await store.submitVote('roomA', { slideId: st.slideId, uuid: 'u1', payload: { optKey: 'opt_2' } });
  assert.equal(rReady.ok, false);
  // Advance to VOTING
  await store.nextStep('roomA');
  st = await store.getStageState('roomA');
  assert.equal(st.phase, 'VOTING');
  // Vote succeeds + deduplication works
  const rVote1 = await store.submitVote('roomA', { slideId: st.slideId, uuid: 'u1', payload: { optKey: 'opt_2' } });
  assert.equal(rVote1.ok, true);
  const rVoteDup = await store.submitVote('roomA', { slideId: st.slideId, uuid: 'u1', payload: { optKey: 'opt_1' } });
  assert.equal(rVoteDup.ok, false);
  assert.equal(rVoteDup.code, 'DUPLICATE');
  // Mobile hides correctOpt before REVEALED
  const mobBefore = await store.getMobileState('roomA');
  assert.equal(mobBefore.correctOpt, undefined);
  // Advance to REVEALED
  await store.nextStep('roomA');
  const mobAfter = await store.getMobileState('roomA');
  assert.equal(mobAfter.phase, 'REVEALED');
  assert.equal(mobAfter.correctOpt, 'opt_2');

  console.log('4. Testing DANMAKU profanity filter & mobile payload budget (< 80 KB)...');
  const dmIdx = customPkg.deck.findIndex((s) => s.mode === 'DANMAKU');
  await store.gotoSlide('roomA', dmIdx);
  st = await store.getStageState('roomA');
  const dmRes = await store.submitVote('roomA', {
    slideId: st.slideId,
    uuid: 'u2',
    payload: { tag: '提問', text: '這不是垃圾問題，請問怎麼用？' },
  });
  assert.equal(dmRes.ok, true);
  st = await store.getStageState('roomA');
  assert.ok(st.stats.messages[0].text.includes('***'));

  const mobileSize = fs.statSync(path.join(ROOT_DIR, 'public/mobile.html')).size;
  console.log(`   mobile.html size: ${(mobileSize / 1024).toFixed(2)} KB (limit: 80 KB)`);
  assert.ok(mobileSize < 80 * 1024, 'mobile.html must be under 80 KB');

  console.log('5. Testing live HTTP router endpoints (/, /m, /admin, /remote, /api/state, /api/vote)...');
  const ctx = await createAppContext();
  const srv = http.createServer((req, res) => ctx.handleRequest(req, res));
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    for (const p of ['/', '/m', '/pc', '/admin', '/remote', '/assets/workflow-diagram.svg', '/assets/agent-demo-diagram.svg', '/api/presets', '/api/sample-deck.csv', '/api/sample-config.csv']) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, `GET ${p} should return 200`);
      if (p === '/') {
        const idxHtml = await r.text();
        assert.ok(idxHtml.includes('toggleBottomBarMin') && idxHtml.includes('qrZoomModal') && idxHtml.includes('toggleQrMin'), '/ should include toolbar minimize and QR zoom/minimize controls');
      }
      if (p === '/m') {
        const html = await r.text();
        assert.ok(html.includes('shareQrModal') && html.includes('openQrBtn'), '/m should include parent QR sharing modal');
        assert.ok(html.includes('spectrum-poles'), '/m should include symmetric spectrum-poles layout');
      }
    }
    const qrRes = await fetch(`${base}/api/qr.svg?url=${encodeURIComponent(base + '/m')}`);
    assert.equal(qrRes.status, 200);
    assert.ok((await qrRes.text()).includes('<svg'));

    const stateRes = await fetch(`${base}/api/state?room=testroom`);
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.equal(stateJson.roomId, 'testroom');
    assert.equal(typeof stateJson.sse, 'boolean');
    assert.equal(typeof stateJson.pollMs, 'number');
    assert.equal(stateJson.speakerNote, undefined); // never exposed to mobile!

    const lectureRes = await fetch(`${base}/api/state?room=lecture`);
    assert.equal(lectureRes.status, 200);
    const lectureJson = await lectureRes.json();
    assert.equal(lectureJson.total, 28);

    // Test admin login + goto + all interactive modes + stage hotkey control
    const loginRes = await fetch(`${base}/api/admin/login?room=testroom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'testroom', password: ctx.adminPassword }),
    });
    assert.equal(loginRes.status, 200);
    const loginJson = await loginRes.json();
    assert.ok(loginJson.state.speakerNote.length > 0);
    assert.ok(Array.isArray(loginJson.rooms) && loginJson.rooms.some((r) => r.roomId === 'lecture'));

    const roomsRes = await fetch(`${base}/api/admin/rooms`, {
      headers: { 'x-admin-password': ctx.adminPassword },
    });
    assert.equal(roomsRes.status, 200);
    const roomsJson = await roomsRes.json();
    assert.ok(roomsJson.rooms.some((r) => r.roomId === 'parent-orientation'));

    for (const mode of ['QUADRANT', 'BUBBLE', 'SPECTRUM', 'TREE']) {
      const idx = pkg.deck.findIndex((s) => s.mode === mode);
      const gotoRes = await fetch(`${base}/api/admin/control?room=testroom`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
        body: JSON.stringify({ roomId: 'testroom', action: 'goto', index: idx }),
      });
      assert.equal(gotoRes.status, 200);
      const gJson = await gotoRes.json();
      const slideId = gJson.state.slideId;
      const payload =
        mode === 'BUBBLE' ? { optKey: 'opt_1' } :
        mode === 'SPECTRUM' ? { score: 75 } :
        mode === 'QUADRANT' ? { x: 40, y: 80 } :
        { text: '測試祝福' };
      const vRes = await fetch(`${base}/api/vote?room=testroom`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: 'testroom', slideId, uuid: 'http_u1', payload }),
      });
      assert.equal(vRes.status, 200);
      if (mode === 'TREE') {
        const extraTree = await Promise.all(
          Array.from({ length: 60 }, (_, ti) =>
            fetch(`${base}/api/vote?room=testroom`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ roomId: 'testroom', slideId, uuid: `tree_extra_${ti}`, payload: { text: `光點${ti}` } }),
            }).then((r) => r.json())
          )
        );
        assert.ok(extraTree.every((x) => x.ok));
        const tStage = await (await fetch(`${base}/api/stage-state?room=testroom`)).json();
        assert.equal(tStage.stats.recentBlessings.length, 61, 'TREE should return >40 recentBlessings (up to 1200)');
      }
    }

    // Test Visual Deck Editor (batchSlides, upsert, move, delete, export-csv, upload-media)
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const upRes = await fetch(`${base}/api/admin/upload-media?room=editorroom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({ dataUrl: tinyPng, filenamePrefix: 'test' }),
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.ok(upJson.url);
    if (upJson.url.startsWith('/uploads/')) {
      const imgGet = await fetch(`${base}${upJson.url}`);
      assert.equal(imgGet.status, 200);
      // Clean up temporary test upload file
      const uploadedFilePath = path.join(ROOT_DIR, 'public', upJson.url);
      if (fs.existsSync(uploadedFilePath)) fs.unlinkSync(uploadedFilePath);
    }

    const batchRes = await fetch(`${base}/api/admin/deck-edit?room=editorroom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({
        roomId: 'editorroom',
        op: 'batchSlides',
        slides: [
          { mode: 'SLIDE', layout: 'MEDIA', title: 'PDF Page 1', mediaUrl: upJson.url },
          { mode: 'SLIDE', layout: 'MEDIA', title: 'PDF Page 2', mediaUrl: upJson.url },
        ],
      }),
    });
    assert.equal(batchRes.status, 200);
    const batchJson = await batchRes.json();
    assert.equal(batchJson.state.total, 2);

    const insertRes = await fetch(`${base}/api/admin/deck-edit?room=editorroom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({
        roomId: 'editorroom',
        op: 'upsert',
        afterIndex: 0,
        slideData: { mode: 'BUBBLE', title: 'Inserted Poll', opt_1: 'A', opt_2: 'B' },
      }),
    });
    assert.equal(insertRes.status, 200);
    const insJson = await insertRes.json();
    assert.equal(insJson.state.total, 3);
    assert.equal(insJson.state.deckList[1].mode, 'BUBBLE');

    const expRes = await fetch(`${base}/api/admin/export-csv?room=editorroom`, {
      headers: { 'x-admin-password': ctx.adminPassword },
    });
    assert.equal(expRes.status, 200);
    assert.ok((await expRes.text()).includes('Inserted Poll'));

    const batchMediaRes = await fetch(`${base}/api/admin/deck-edit?room=editorroom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({
        roomId: 'editorroom',
        op: 'batchSlideMedia',
        updates: [{ index: 0, mediaUrl: '/assets/workflow-diagram.svg', imagePrompt: 'test prompt' }],
      }),
    });
    assert.equal(batchMediaRes.status, 200);
    const bmJson = await batchMediaRes.json();
    assert.equal(bmJson.state.deckList[0].mediaUrl, '/assets/workflow-diagram.svg');

    // Test LINKS layout + allLinks + global /go/:slug 302 redirect
    const linkUpsertRes = await fetch(`${base}/api/admin/deck-edit?room=${ctx.defaultRoom}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({
        roomId: ctx.defaultRoom,
        op: 'upsert',
        afterIndex: 0,
        jumpToNew: true,
        slideData: {
          mode: 'SLIDE',
          layout: 'LINKS',
          title: 'GAS 實作安裝網址',
          body: 'STEP 01 | GAS 試算表範本 | https://script.google.com/home/projects/demo-long-id/edit | 點開後按建立副本 | gasdemo',
        },
      }),
    });
    assert.equal(linkUpsertRes.status, 200);
    const mainMobileState = await (await fetch(`${base}/api/state?room=${ctx.defaultRoom}`)).json();
    assert.equal(mainMobileState.layout, 'LINKS');
    assert.equal(mainMobileState.linksSpec.links[0].slug, 'gasdemo');
    assert.ok(mainMobileState.allLinks.some((l) => l.slug === 'gasdemo'));

    const goRes = await fetch(`${base}/go/gasdemo`, { redirect: 'manual' });
    assert.equal(goRes.status, 302);
    assert.equal(goRes.headers.get('location'), 'https://script.google.com/home/projects/demo-long-id/edit');
    const apiGoRes = await fetch(`${base}/api/go?slug=gasdemo`, { redirect: 'manual' });
    assert.equal(apiGoRes.status, 302);
    assert.equal(apiGoRes.headers.get('location'), 'https://script.google.com/home/projects/demo-long-id/edit');
    const missGoRes = await fetch(`${base}/go/not-exists-slug`);
    assert.equal(missGoRes.status, 404);

    // Test HANDOFF ending slide layout for Canva / external presentations
    const handoffRes = await fetch(`${base}/api/admin/deck-edit?room=${ctx.defaultRoom}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({
        roomId: ctx.defaultRoom,
        op: 'upsert',
        afterIndex: 0,
        jumpToNew: true,
        slideData: {
          mode: 'SLIDE',
          layout: 'HANDOFF',
          title: '接下來進入 Canva 簡報',
          body: '🚀 開啟 Canva 主簡報 | https://www.canva.com/design/demo123/view | 課程詳細介紹',
        },
      }),
    });
    assert.equal(handoffRes.status, 200);
    const handoffState = await (await fetch(`${base}/api/state?room=${ctx.defaultRoom}`)).json();
    assert.equal(handoffState.layout, 'HANDOFF');
    assert.equal(handoffState.handoffSpec.url, 'https://www.canva.com/design/demo123/view');
    assert.equal(handoffState.handoffSpec.btnLabel, '🚀 開啟 Canva 主簡報');
    assert.equal(handoffState.handoffSpec.desc, '課程詳細介紹');
    const handoffStage = await (await fetch(`${base}/api/stage-state?room=${ctx.defaultRoom}`)).json();
    assert.ok(handoffStage.handoffUrls.includes('https://www.canva.com/design/demo123/view'));

    // Move HANDOFF to end and verify 'next' triggers handoffTriggerAt for remote/admin control
    const lastIdx = handoffStage.total - 1;
    await fetch(`${base}/api/admin/deck-edit?room=${ctx.defaultRoom}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({
        roomId: ctx.defaultRoom,
        op: 'upsert',
        afterIndex: lastIdx,
        jumpToNew: true,
        slideData: {
          mode: 'SLIDE',
          layout: 'HANDOFF',
          title: '壓軸前往 Canva',
          body: '前往 | https://www.canva.com/design/demo123/view',
        },
      }),
    });
    const nextHandoffRes = await fetch(`${base}/api/admin/control?room=${ctx.defaultRoom}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({ roomId: ctx.defaultRoom, action: 'next' }),
    });
    assert.equal(nextHandoffRes.status, 200);
    const nextHandoffJson = await nextHandoffRes.json();
    assert.ok(nextHandoffJson.state.handoffTriggerAt > 0, 'next on final HANDOFF slide should set handoffTriggerAt');

    // Phase A tests: VIDEO, EMBED, GALLERY on demo room (passwordless!)
    const demoLoginRes = await fetch(`${base}/api/admin/login?room=demo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'demo', password: '' }),
    });
    assert.equal(demoLoginRes.status, 200, 'demo room should allow passwordless admin login');
    const demoLoginJson = await demoLoginRes.json();
    assert.equal(demoLoginJson.role, 'demo');
    assert.deepEqual(demoLoginJson.rooms.map((r) => r.roomId), ['demo-parent', 'demo-ai'], 'demo role must only see public demo rooms');

    // Verify both dedicated demos (demo-parent & demo-ai) load passwordlessly with full slides
    const dpLogin = await (await fetch(`${base}/api/admin/login?room=demo-parent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'demo-parent', password: '' }),
    })).json();
    assert.equal(dpLogin.ok, true);
    assert.equal(dpLogin.role, 'demo');
    assert.equal(dpLogin.state.total, 11);
    assert.equal(dpLogin.state.config.bg_theme, 'WARM_PAPER');

    const daLogin = await (await fetch(`${base}/api/admin/login?room=demo-ai`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'demo-ai', password: '' }),
    })).json();
    assert.equal(daLogin.ok, true);
    assert.equal(daLogin.role, 'demo');
    assert.equal(daLogin.state.total, 12);
    assert.equal(daLogin.state.config.bg_theme, 'TECH_GRID');

    // Upsert VIDEO, EMBED, GALLERY into demo room without password
    const demoUpserts = [
      {
        mode: 'SLIDE',
        layout: 'VIDEO',
        title: 'YouTube 教學影片',
        body: 'https://youtu.be/dQw4w9WgXcQ?t=42 | 精彩開場影片',
      },
      {
        mode: 'SLIDE',
        layout: 'EMBED',
        title: '互動網頁嵌入',
        body: 'https://example.com/demo | 內嵌操作頁',
      },
      {
        mode: 'SLIDE',
        layout: 'GALLERY',
        title: '活動照片輪播',
        body: '/assets/sea-cover-1.webp | /assets/sea-warmup-2.webp | interval:4 | music:https://youtu.be/dQw4w9WgXcQ',
      },
    ];
    for (const slideData of demoUpserts) {
      const up = await fetch(`${base}/api/admin/deck-edit?room=demo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: 'demo', op: 'upsert', afterIndex: 0, jumpToNew: true, slideData }),
      });
      assert.equal(up.status, 200);
    }
    const demoStage = await (await fetch(`${base}/api/stage-state?room=demo`)).json();
    assert.equal(demoStage.layout, 'GALLERY');
    assert.equal(demoStage.gallerySpec.images.length, 2);
    assert.equal(demoStage.gallerySpec.intervalSec, 4);
    assert.equal(demoStage.gallerySpec.musicYoutubeId, 'dQw4w9WgXcQ');
    assert.ok(demoStage.embedUrls.some((e) => e.url === 'https://example.com/demo'));

    // Phase B tests: Master creates per-room password, borrower is isolated to that room & respects expiry
    const setAccRes = await fetch(`${base}/api/admin/access?room=main`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({
        op: 'set',
        targetRoomId: 'guest-wang',
        password: 'wang-secret',
        note: '王老師專場',
        expiresAt: '2099-12-31',
        disabled: false,
      }),
    });
    assert.equal(setAccRes.status, 200);

    const guestOk = await fetch(`${base}/api/admin/login?room=guest-wang`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'guest-wang', password: 'wang-secret' }),
    });
    assert.equal(guestOk.status, 200);
    const guestOkJson = await guestOk.json();
    assert.equal(guestOkJson.role, 'room');
    assert.deepEqual(guestOkJson.rooms.map((r) => r.roomId), ['guest-wang'], 'room borrower must only see own room');

    const guestCrossDenied = await fetch(`${base}/api/admin/state?room=sea`, {
      headers: { 'x-admin-password': 'wang-secret' },
    });
    assert.equal(guestCrossDenied.status, 401, 'guest-wang password must not access sea room');

    // Expired room password should be rejected with 403
    await fetch(`${base}/api/admin/access?room=main`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({
        op: 'set',
        targetRoomId: 'guest-expired',
        password: 'exp-secret',
        expiresAt: '2020-01-01',
      }),
    });
    const expDenied = await fetch(`${base}/api/admin/login?room=guest-expired`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'guest-expired', password: 'exp-secret' }),
    });
    assert.equal(expDenied.status, 403, 'expired room password must return 403');

    // Batch room creation should create distinct rooms and skip existing ones
    const batch1 = await (await fetch(`${base}/api/admin/access?room=main`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({ op: 'batchCreate', prefix: 'share', count: 3, expiresAt: '2099-12-31', notePrefix: '備用' }),
    })).json();
    assert.equal(batch1.ok, true);
    assert.deepEqual(batch1.created.map((c) => c.roomId), ['share-01', 'share-02', 'share-03']);
    assert.equal(new Set(batch1.created.map((c) => c.password)).size, 3);

    const batch2 = await (await fetch(`${base}/api/admin/access?room=main`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({ op: 'batchCreate', prefix: 'share', count: 2, expiresAt: '2099-12-31' }),
    })).json();
    assert.deepEqual(batch2.created.map((c) => c.roomId), ['share-04', 'share-05']);

    // Verify branching rules round-trip in deck-edit + HTML hooks for inline edit, tree view, and voice
    const brUpsert = await (await fetch(`${base}/api/admin/deck-edit?room=editorroom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({
        roomId: 'editorroom',
        op: 'upsert',
        replaceIndex: 0,
        jumpToNew: true,
        slideData: {
          mode: 'BUBBLE',
          title: 'Branching Poll',
          opt_1: '路線A',
          opt_2: '路線B',
          branches: [
            { optKey: 'opt_1', label: '前往路線A', targetOrder: 2 },
            { optKey: 'opt_2', label: '前往路線B', targetOrder: 3 },
          ],
        },
      }),
    })).json();
    assert.equal(brUpsert.ok, true);
    assert.equal(brUpsert.state.branches.length, 2);
    assert.equal(brUpsert.state.branches[0].targetOrder, 2);
    assert.equal(brUpsert.state.deckList[0].branches.length, 2);

    const [stageHtml, adminHtml, remoteHtml] = await Promise.all([
      fetch(`${base}/`).then((r) => r.text()),
      fetch(`${base}/admin`).then((r) => r.text()),
      fetch(`${base}/remote`).then((r) => r.text()),
    ]);
    assert.ok(stageHtml.includes('sdi_inline_edit') && stageHtml.includes('applyInlineEditable'), 'stage should support PPT-style inline edit');
    assert.ok(adminHtml.includes('pvInlineEditBtn') && adminHtml.includes('deckTreeView') && adminHtml.includes('adminBranchBar') && adminHtml.includes('adminVoiceBtn'), 'admin should include inline edit, tree view, branch bar, and voice');
    assert.ok(adminHtml.includes('addBlankSlideBtn') && adminHtml.includes('resetBlankDeckBtn') && adminHtml.includes('newBlankRoomBtn') && adminHtml.includes('n8nStage') && adminHtml.includes('renderN8nFlowCanvas'), 'admin should include blank slide/room, reset, and n8n flow canvas');
    assert.ok(remoteHtml.includes('voiceBtn') && remoteHtml.includes('branchCard') && remoteHtml.includes('handleVoiceCommand'), 'remote should include voice switch and branch jump card');

    // Verify blank deck reset, last-slide delete reset, setBranches, room-delete, and /llms.txt
    const llmsRes = await fetch(`${base}/llms.txt`);
    assert.equal(llmsRes.status, 200, '/llms.txt should return HTTP 200');
    assert.ok((await llmsRes.text()).includes('StageDeckInteract'), '/llms.txt should contain agent guide');

    const blankRes = await (await fetch(`${base}/api/admin/deck-edit?room=tempblank`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({ op: 'resetBlank', title: '空白測試講題' }),
    })).json();
    assert.equal(blankRes.ok, true);
    assert.equal(blankRes.state.total, 1);
    assert.equal(blankRes.state.title, '空白測試講題');

    const delLastRes = await (await fetch(`${base}/api/admin/deck-edit?room=tempblank`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({ op: 'delete', index: 0, allowResetLast: true }),
    })).json();
    assert.equal(delLastRes.ok, true);
    assert.equal(delLastRes.state.total, 1);
    assert.equal(delLastRes.state.title, '未命名講座');

    const setBrRes = await (await fetch(`${base}/api/admin/deck-edit?room=editorroom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({ op: 'setBranches', index: 0, branches: [{ optKey: '', label: '快速跳轉', targetOrder: 2 }] }),
    })).json();
    assert.equal(setBrRes.ok, true);
    assert.equal(setBrRes.state.deckList[0].branches.length, 1);
    assert.equal(setBrRes.state.deckList[0].branches[0].label, '快速跳轉');

    const delRoomRes = await (await fetch(`${base}/api/admin/room-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({ targetRoomId: 'tempblank' }),
    })).json();
    assert.equal(delRoomRes.ok, true);
    assert.ok(!delRoomRes.rooms.some((r) => r.roomId === 'tempblank'), 'tempblank should be deleted from rooms');

    // Verify AI Agent Phase 1 + Phase 2: /api/agent/schema, room-scoped Agent Token, dryRun validation, rollback, /api/mcp, and UI hooks
    assert.ok(adminHtml.includes('openAgentModalBtn') && adminHtml.includes('agentModal') && adminHtml.includes('undoDeckBtn') && adminHtml.includes('uiDialogModal'), 'admin should include AI agent modal, undo button, and non-blocking dialog');

    const schemaJson = await (await fetch(`${base}/api/agent/schema`)).json();
    assert.equal(schemaJson.name, 'StageDeckInteract');
    assert.ok(schemaJson.mcpEndpoint.endsWith('/api/mcp'));
    assert.ok(schemaJson.enums.modes.includes('BUBBLE') && schemaJson.enums.slideLayouts.includes('COVER'));

    const tokCreate = await (await fetch(`${base}/api/admin/agent-token?room=agroom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({ op: 'create', label: 'Test Agent', ttlHours: 12 }),
    })).json();
    assert.equal(tokCreate.ok, true);
    const agTok = tokCreate.created.token;
    assert.ok(agTok.startsWith('sdi_ag_'));

    // Cross-room access must be blocked (403)
    const crossRoomRes = await fetch(`${base}/api/admin/state?room=main`, {
      headers: { Authorization: `Bearer ${agTok}` },
    });
    assert.equal(crossRoomRes.status, 403, 'Agent token must be isolated to its single room');

    // Agent token cannot mint new tokens (403)
    const selfMintRes = await fetch(`${base}/api/admin/agent-token?room=agroom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agTok}` },
      body: JSON.stringify({ op: 'create' }),
    });
    assert.equal(selfMintRes.status, 403, 'Agent token must not be allowed to mint tokens');

    // Dry-run validation should catch missing MYTH correctOpt & broken branch target
    const dryRes = await (await fetch(`${base}/api/admin/deck-edit?room=agroom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agTok}` },
      body: JSON.stringify({
        op: 'batchSlides',
        dryRun: true,
        slides: [
          { mode: 'SLIDE', layout: 'COVER', title: '封面', branches: [{ label: '斷線', targetOrder: 99 }] },
          { mode: 'MYTH', title: '迷思題', opt_1: '是', opt_2: '否' },
        ],
      }),
    })).json();
    assert.equal(dryRes.dryRun, true);
    assert.ok(dryRes.validation.warnings.length >= 2, 'dryRun should report broken branch and missing MYTH correctOpt');

    // MCP Streamable HTTP JSON-RPC 2.0 tests (initialize, tools/list, replace_deck, rollback_deck)
    const mcpCall = async (method, params = {}, headers = {}) => {
      const r = await fetch(`${base}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return r.json();
    };
    const mcpInit = await mcpCall('initialize');
    assert.equal(mcpInit.result.serverInfo.name, 'stage-deck-interact-mcp');
    const mcpTools = await mcpCall('tools/list');
    assert.ok(mcpTools.result.tools.some((t) => t.name === 'replace_deck') && mcpTools.result.tools.some((t) => t.name === 'rollback_deck'));

    const mcpReplace = await mcpCall(
      'tools/call',
      {
        name: 'replace_deck',
        arguments: {
          slides: [
            { mode: 'SLIDE', layout: 'COVER', title: 'MCP 產生封面' },
            { mode: 'BUBBLE', title: 'MCP 投票', opt_1: 'A', opt_2: 'B' },
          ],
        },
      },
      { Authorization: `Bearer ${agTok}` }
    );
    const mcpReplaceData = JSON.parse(mcpReplace.result.content[0].text);
    assert.equal(mcpReplaceData.ok, true);
    assert.equal(mcpReplaceData.roomId, 'agroom');
    assert.equal(mcpReplaceData.total, 2);
    assert.ok(mcpReplaceData.previewUrls.stage.includes('room=agroom'));

    // Rollback via MCP restores previous deck
    const mcpRollback = await mcpCall('tools/call', { name: 'rollback_deck', arguments: {} }, { Authorization: `Bearer ${agTok}` });
    const mcpRollbackData = JSON.parse(mcpRollback.result.content[0].text);
    assert.equal(mcpRollbackData.ok, true);
    assert.equal(mcpRollbackData.total, 15, 'Rollback should restore original 15-slide deck');

    // Revoke token and verify it is rejected
    await fetch(`${base}/api/admin/agent-token?room=agroom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({ op: 'revoke', token: agTok }),
    });
    const afterRevoke = await fetch(`${base}/api/admin/state?room=agroom`, {
      headers: { Authorization: `Bearer ${agTok}` },
    });
    assert.equal(afterRevoke.status, 401, 'Revoked agent token must be rejected');

    // Verify P0: stable targetSlideId branch remapping on insert/reorder, report export (json/md/html), and .stagedeck.json backup
    const p0Batch = await (await fetch(`${base}/api/admin/deck-edit?room=p0room`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({
        op: 'batchSlides',
        slides: [
          { mode: 'BUBBLE', title: '分岐投票', opt_1: 'A', opt_2: 'B', branches: [{ optKey: 'opt_1', label: '跳至結尾', targetOrder: 3 }] },
          { mode: 'SLIDE', layout: 'BULLETS', title: '中間頁', body: 'A|B' },
          { mode: 'SLIDE', layout: 'COVER', title: '目標結尾頁' },
        ],
      }),
    })).json();
    assert.equal(p0Batch.ok, true);
    const targetId = p0Batch.state.deckList[2].id;
    assert.equal(p0Batch.state.deckList[0].branches[0].targetSlideId, targetId);
    // Insert a new slide after index 0 -> target slide shifts from #3 to #4, branch should auto-remap to #4!
    const p0Ins = await (await fetch(`${base}/api/admin/deck-edit?room=p0room`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({ op: 'upsert', afterIndex: 0, slideData: { mode: 'SLIDE', layout: 'BULLETS', title: '新插入頁' } }),
    })).json();
    assert.equal(p0Ins.state.deckList[0].branches[0].targetOrder, 4, 'Branch targetOrder should auto-remap from 3 to 4 after insertion');
    assert.equal(p0Ins.state.deckList[0].branches[0].targetSlideId, targetId);

    const [repJson, repMd, repHtml, backupJson] = await Promise.all([
      fetch(`${base}/api/admin/report?room=p0room&format=json`, { headers: { 'x-admin-password': ctx.adminPassword } }).then((r) => r.json()),
      fetch(`${base}/api/admin/report?room=p0room&format=md`, { headers: { 'x-admin-password': ctx.adminPassword } }).then((r) => r.text()),
      fetch(`${base}/api/admin/report?room=p0room&format=html`, { headers: { 'x-admin-password': ctx.adminPassword } }).then((r) => r.text()),
      fetch(`${base}/api/admin/export-json?room=p0room`, { headers: { 'x-admin-password': ctx.adminPassword } }).then((r) => r.json()),
    ]);
    assert.equal(repJson.ok, true);
    assert.equal(repJson.report.totalSlides, 4);
    assert.ok(repMd.includes('會後互動洞察報告'));
    assert.ok(repHtml.includes('<!doctype html>'));
    assert.equal(backupJson.format, 'stagedeck-v2');
    assert.equal(backupJson.deck.length, 4);

    // Verify P1: AI Lecture Copilot (fallback) & Live AI Summary Slide
    const aiGen = await (await fetch(`${base}/api/admin/ai-generate-deck?room=p1room`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({ topic: 'AI 教學實戰', audience: '高中教師', slideCount: 6, apply: true }),
    })).json();
    assert.equal(aiGen.ok, true);
    assert.equal(aiGen.state.total, 6);

    const aiSum = await (await fetch(`${base}/api/admin/ai-summary-slide?room=p1room`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({}),
    })).json();
    assert.equal(aiSum.ok, true);
    assert.equal(aiSum.state.total, 7, 'AI summary slide should be appended to deck');

    // Verify P2: Live Audience Reactions + Drag Reorder & Duplicate
    const reactRes = await (await fetch(`${base}/api/reaction?room=p0room`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'p0room', emoji: 'confused', uuid: 'u_react_1' }),
    })).json();
    assert.equal(reactRes.ok, true);
    const p0Stage = await (await fetch(`${base}/api/stage-state?room=p0room`)).json();
    assert.equal(p0Stage.stats.reactions.confused, 1);
    assert.ok(p0Stage.stats.recentReactions.length >= 1);

    const dupRes = await (await fetch(`${base}/api/admin/deck-edit?room=p0room`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({ op: 'duplicate', index: 1 }),
    })).json();
    assert.equal(dupRes.state.total, 5);
    const reordRes = await (await fetch(`${base}/api/admin/deck-edit?room=p0room`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({ op: 'reorder', fromIndex: 4, toIndex: 1 }),
    })).json();
    assert.equal(reordRes.state.deckList[1].id, targetId, 'Reorder should move slide to index 1');
    assert.equal(reordRes.state.deckList[0].branches[0].targetOrder, 2, 'Branch should remap to #2 after reorder');

    // Verify P3: Native ES Modules served cleanly over HTTP
    for (const modPath of ['/js/admin-flow.js', '/js/admin-agent.js', '/js/admin-copilot.js']) {
      const mRes = await fetch(`${base}${modPath}`);
      assert.equal(mRes.status, 200, `${modPath} should return HTTP 200`);
      assert.ok((mRes.headers.get('content-type') || '').includes('javascript'));
    }

    // Verify Multi-Provider BYOK config resolution, SERVER_AI_MASTER_ONLY guard, and UI hooks
    assert.ok(adminHtml.includes('byokProviderSel') && adminHtml.includes('byokKeyInput') && adminHtml.includes('byokTestBtn'), 'admin should include BYOK provider/key/test controls');
    const cOpenAi = resolveByokConfig({ provider: 'openai', apiKey: 'sk-test-123', allowServerFallback: false });
    assert.equal(cOpenAi.provider, 'openai');
    assert.equal(cOpenAi.model, 'gpt-4o-mini');
    assert.equal(cOpenAi.usingUserKey, true);
    const cBlocked = resolveByokConfig({ provider: 'gemini', apiKey: '', allowServerFallback: false });
    assert.equal(cBlocked.apiKey, '', 'Server key fallback must be blocked when allowServerFallback=false');

    const prevMasterOnly = process.env.SERVER_AI_MASTER_ONLY;
    process.env.SERVER_AI_MASTER_ONLY = '1';
    try {
      const demoTestKey = await fetch(`${base}/api/admin/ai-test-key?room=demo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(demoTestKey.status, 500, 'Demo room without user key should fail ai-test-key under SERVER_AI_MASTER_ONLY=1');
      const demoGenImg = await fetch(`${base}/api/admin/generate-image?room=demo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'test' }),
      });
      assert.equal(demoGenImg.status, 400, 'Demo room without user key should be blocked from server image generation under SERVER_AI_MASTER_ONLY=1');
    } finally {
      if (prevMasterOnly === undefined) delete process.env.SERVER_AI_MASTER_ONLY;
      else process.env.SERVER_AI_MASTER_ONLY = prevMasterOnly;
    }

    // Verify sea preset static PDF assets & room state over HTTP
    for (const asset of ['/assets/sea-cover-1.webp', '/assets/sea-warmup-2.webp']) {
      const aRes = await fetch(`${base}${asset}`);
      assert.equal(aRes.status, 200, `${asset} should return HTTP 200`);
    }
    const seaStateRes = await fetch(`${base}/api/state?room=sea`);
    assert.equal(seaStateRes.status, 200);
    const seaStateJson = await seaStateRes.json();
    assert.equal(seaStateJson.total, 12);
    assert.equal(seaStateJson.config.bg_theme, 'WARM_PAPER');

    // Concurrency burst test: 1,200 simultaneous-style votes across batches on parent-orientation room
    const poGotoRes = await fetch(`${base}/api/admin/control?room=parent-orientation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-password': ctx.adminPassword },
      body: JSON.stringify({ roomId: 'parent-orientation', action: 'goto', index: 2 }), // BUBBLE
    });
    assert.equal(poGotoRes.status, 200);
    const poState = (await poGotoRes.json()).state;
    let burstOk = 0;
    for (let batch = 0; batch < 12; batch++) {
      const resList = await Promise.all(
        Array.from({ length: 100 }, (_, i) => {
          const idx = batch * 100 + i;
          return fetch(`${base}/api/vote?room=parent-orientation`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              roomId: 'parent-orientation',
              slideId: poState.slideId,
              order: poState.order,
              uuid: `po_u_${idx}`,
              payload: { optKey: `opt_${(idx % 4) + 1}` },
            }),
          }).then((r) => r.json());
        })
      );
      burstOk += resList.filter((r) => r.ok).length;
    }
    assert.equal(burstOk, 1200, 'All 1,200 parent-orientation votes should succeed');
    const poFinal = await (await fetch(`${base}/api/stage-state?room=parent-orientation`)).json();
    assert.equal(poFinal.stats.totalVotes, 1200);

    // Verify Vercel serverless entrypoint works cleanly
    const mockServer = http.createServer((req, res) => vercelHandler(req, res));
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const vAddr = mockServer.address();
    const vCheck = await fetch(`http://127.0.0.1:${vAddr.port}/api/state?room=vercelcheck`);
    assert.equal(vCheck.status, 200);
    mockServer.close();
  } finally {
    srv.close();
  }

  console.log('✅ All automated tests passed!');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
