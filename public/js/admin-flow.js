// Native ES Module: Vertical n8n-style Workflow Canvas + Drag-and-Drop Reorder + Duplicate Slide
export function initAdminFlow(ctx) {
  const { $, esc, api, getState, setState, ctrl, render, openPreviewEditModal, openEditor, deleteSlide, insertBlankSlideAt, uiPrompt, getPvExpanded, setPvExpanded, resizePreviewFrames, syncPreviewFrames } = ctx;

  let flowZoom = 1;
  let flowExpanded = false;
  let flowConnectMode = false;
  let flowConnectSrcIdx = null;
  let paletteAfterIdx = -1;
  let dragSrcIdx = null;

  function applyFlowExpand() {
    const grid = $('mainGrid');
    if (flowExpanded) {
      setPvExpanded(false);
      grid.className = 'grid flow-expanded';
      $('flowExpandBtn').textContent = '⤡ 收回側欄';
      $('flowExpandBtn').className = 'warn xs';
    } else {
      grid.className = getPvExpanded() ? 'grid pv-expanded' : 'grid';
      $('flowExpandBtn').textContent = '⤢ 全寬畫布';
      $('flowExpandBtn').className = 'sky xs';
      setTimeout(() => { resizePreviewFrames(); syncPreviewFrames(); }, 30);
    }
    if (getState()) renderN8nFlowCanvas();
  }

  $('flowExpandBtn').onclick = () => { flowExpanded = !flowExpanded; applyFlowExpand(); };
  $('flowAddBlankBtn').onclick = () => insertBlankSlideAt((getState()?.deckList?.length || 1) - 1);
  $('flowZoomInBtn').onclick = () => { flowZoom = Math.min(1.4, Math.round((flowZoom + 0.1) * 10) / 10); updateFlowZoom(); };
  $('flowZoomOutBtn').onclick = () => { flowZoom = Math.max(0.55, Math.round((flowZoom - 0.1) * 10) / 10); updateFlowZoom(); };
  $('flowZoomResetBtn').onclick = () => { flowZoom = 1; updateFlowZoom(); $('n8nViewport').scrollTo({ left: 0, top: 0, behavior: 'smooth' }); };

  function updateFlowZoom() {
    const st = $('n8nStage');
    if (st) st.style.transform = `scale(${flowZoom})`;
    $('flowZoomVal').textContent = `${Math.round(flowZoom * 100)}%`;
  }

  function setFlowConnectMode(active, srcIdx = null) {
    flowConnectMode = active;
    flowConnectSrcIdx = srcIdx;
    const banner = $('n8nConnectBanner');
    const btn = $('flowConnectBtn');
    if (!active) {
      banner.classList.remove('show');
      btn.className = 'ghost xs';
      btn.textContent = '🔗 連線分支';
    } else {
      banner.classList.add('show');
      btn.className = 'warn xs';
      btn.textContent = '🔗 連線中...';
      if (srcIdx === null) {
        $('n8nConnectText').textContent = '🔗 連線模式：請點選「起點」頁面節點';
      } else {
        const src = getState()?.deckList?.[srcIdx];
        $('n8nConnectText').textContent = `🔗 已選起點 #${src?.order || (srcIdx + 1)}「${(src?.title || '').slice(0, 14)}」→ 請點選「目標」頁面節點建立分支`;
      }
    }
    if (getState()) renderN8nFlowCanvas();
  }
  $('flowConnectBtn').onclick = () => setFlowConnectMode(!flowConnectMode, null);
  $('n8nConnectCancelBtn').onclick = () => setFlowConnectMode(false, null);

  async function completeBranchConnect(srcIdx, targetIdx) {
    const list = getState()?.deckList || [];
    const src = list[srcIdx];
    const tgt = list[targetIdx];
    if (!src || !tgt || srcIdx === targetIdx) {
      setFlowConnectMode(false, null);
      return;
    }
    const defaultLbl = `前往 #${tgt.order}`;
    const label = await uiPrompt(`建立分支：#${src.order} ➔ #${tgt.order}「${tgt.title}」\n請輸入分支按鈕名稱（留空則用「${defaultLbl}」）：`, defaultLbl, '🔗 建立分支連線');
    if (label === null) {
      setFlowConnectMode(false, null);
      return;
    }
    const curBranches = Array.isArray(src.branches) ? src.branches.map((b) => ({ ...b })) : [];
    curBranches.push({
      optKey: '',
      label: label.trim() || defaultLbl,
      targetOrder: Number(tgt.order),
      targetSlideId: tgt.id || '',
    });
    const res = await api('/api/admin/deck-edit', 'POST', {
      op: 'setBranches',
      index: srcIdx,
      branches: curBranches,
    });
    setState(res.state);
    setFlowConnectMode(false, null);
    render();
  }

  async function removeBranchEdge(srcIdx, branchIdx) {
    const list = getState()?.deckList || [];
    const src = list[srcIdx];
    if (!src) return;
    const nextBranches = (src.branches || []).filter((_, i) => i !== branchIdx);
    const res = await api('/api/admin/deck-edit', 'POST', {
      op: 'setBranches',
      index: srcIdx,
      branches: nextBranches,
    });
    setState(res.state);
    render();
  }

  async function duplicateSlide(idx) {
    const res = await api('/api/admin/deck-edit', 'POST', { op: 'duplicate', index: idx });
    setState(res.state);
    render();
  }

  async function reorderSlide(fromIndex, toIndex) {
    if (fromIndex === toIndex || fromIndex === null || toIndex === null) return;
    const res = await api('/api/admin/deck-edit', 'POST', { op: 'reorder', fromIndex, toIndex });
    setState(res.state);
    render();
  }

  function openNodePalette(afterIndex, ev) {
    if (ev) ev.stopPropagation();
    paletteAfterIdx = afterIndex;
    const pal = $('n8nPalette');
    const label = afterIndex < 0 ? '在開頭插入節點' : `在第 #${afterIndex + 1} 頁後方插入節點`;
    $('n8nPaletteTitle').textContent = `➕ ${label}`;
    pal.classList.add('show');
    if (ev && ev.clientX) {
      const left = Math.min(window.innerWidth - 300, Math.max(12, ev.clientX + 10));
      const top = Math.min(window.innerHeight - 340, Math.max(12, ev.clientY - 40));
      pal.style.left = `${left}px`;
      pal.style.top = `${top}px`;
    } else {
      pal.style.left = '50%';
      pal.style.top = '120px';
    }
  }
  function closeNodePalette() { $('n8nPalette').classList.remove('show'); }
  async function paletteAddBlank() {
    closeNodePalette();
    await insertBlankSlideAt(paletteAfterIdx);
  }
  function paletteAddPreset(mode, layout) {
    closeNodePalette();
    openEditor({ afterIndex: paletteAfterIdx, presetMode: mode, presetLayout: layout || 'BULLETS' });
  }
  document.addEventListener('click', (e) => {
    const pal = $('n8nPalette');
    if (pal && pal.classList.contains('show') && !pal.contains(e.target) && !e.target.closest('.n8n-add-btn') && !e.target.closest('.n8n-ghost-add')) {
      closeNodePalette();
    }
  });

  // Canvas drag-to-pan
  (() => {
    let panning = false, startX = 0, startY = 0, sl = 0, st = 0;
    const vp = $('n8nViewport');
    if (!vp) return;
    vp.addEventListener('mousedown', (e) => {
      if (e.target.closest('.n8n-node') || e.target.closest('.n8n-ghost-add') || e.target.closest('.n8n-edge-label')) return;
      panning = true;
      vp.classList.add('panning');
      startX = e.clientX; startY = e.clientY;
      sl = vp.scrollLeft; st = vp.scrollTop;
    });
    window.addEventListener('mousemove', (e) => {
      if (!panning) return;
      vp.scrollLeft = sl - (e.clientX - startX);
      vp.scrollTop = st - (e.clientY - startY);
    });
    window.addEventListener('mouseup', () => {
      if (!panning) return;
      panning = false;
      vp.classList.remove('panning');
    });
  })();

  function getNodeVisualMeta(item) {
    if (item.mode === 'BUBBLE') return { icon: '🫧', label: '氣泡投票', color: '#f59e0b' };
    if (item.mode === 'SPECTRUM') return { icon: '⚖️', label: '天秤光譜', color: '#10b981' };
    if (item.mode === 'MYTH') return { icon: '⚡', label: '迷思競賽', color: '#ef4444' };
    if (item.mode === 'QUADRANT') return { icon: '🎯', label: '四象限', color: '#8b5cf6' };
    if (item.mode === 'TREE') return { icon: '🌳', label: '願景之樹', color: '#22c55e' };
    if (item.mode === 'DANMAKU') return { icon: '💬', label: '即時彈幕', color: '#ec4899' };
    const layoutMap = {
      COVER: { icon: '🎬', label: '封面', color: '#6366f1' },
      QUOTE: { icon: '❝', label: '金句', color: '#818cf8' },
      BULLETS: { icon: '📋', label: '條列', color: '#3b82f6' },
      SPLIT: { icon: '⚖️', label: '雙欄', color: '#0ea5e9' },
      MEDIA: { icon: '🖼', label: '圖片', color: '#14b8a6' },
      DIAGRAM: { icon: '📐', label: '圖解', color: '#6366f1' },
      CHART: { icon: '📊', label: '圖表', color: '#06b6d4' },
      CARDS: { icon: '🗂', label: '圖卡', color: '#3b82f6' },
      LINKS: { icon: '🔗', label: '網址', color: '#0ea5e9' },
      HANDOFF: { icon: '🚀', label: '外部簡報', color: '#f97316' },
      VIDEO: { icon: '▶️', label: '影片', color: '#ef4444' },
      EMBED: { icon: '🌐', label: '內嵌網頁', color: '#14b8a6' },
      GALLERY: { icon: '🎞', label: '相簿輪播', color: '#a855f7' },
    };
    return layoutMap[item.layout] || { icon: '📄', label: item.layout || '簡報', color: '#6366f1' };
  }

  function handleFlowNodeClick(idx) {
    if (flowConnectMode) {
      if (flowConnectSrcIdx === null) {
        setFlowConnectMode(true, idx);
      } else {
        completeBranchConnect(flowConnectSrcIdx, idx);
      }
      return;
    }
    ctrl('goto', { index: idx });
  }

  function renderN8nFlowCanvas() {
    const stage = $('n8nStage');
    const state = getState();
    if (!stage || !state) return;
    const list = state.deckList || [];
    const NODE_W = 224, NODE_H = 116, COL_GAP = 56, ROW_GAP = 72, PAD_X = 48, PAD_Y = 36;

    const pos = new Array(list.length);
    const rowByIdx = new Map();
    const colByIdx = new Map();
    let curRow = 0;
    for (let i = 0; i < list.length; i++) {
      if (!rowByIdx.has(i)) {
        rowByIdx.set(i, curRow);
        colByIdx.set(i, 0);
        curRow++;
      } else {
        curRow = Math.max(curRow, rowByIdx.get(i) + 1);
      }
      const brs = list[i].branches || [];
      if (brs.length >= 2) {
        const forwardTargets = [];
        for (const b of brs) {
          const tIdx = list.findIndex((s) => (b.targetSlideId && s.id === b.targetSlideId) || Number(s.order) === Number(b.targetOrder));
          if (tIdx > i && !forwardTargets.includes(tIdx) && !rowByIdx.has(tIdx)) {
            forwardTargets.push(tIdx);
          }
        }
        if (forwardTargets.length >= 2) {
          const branchRow = rowByIdx.get(i) + 1;
          forwardTargets.forEach((tIdx, lane) => {
            rowByIdx.set(tIdx, branchRow);
            colByIdx.set(tIdx, lane);
          });
          curRow = Math.max(curRow, branchRow + 1);
        }
      }
    }

    const vpW = $('n8nViewport')?.clientWidth || 560;
    let maxCol = 0;
    for (let i = 0; i < list.length; i++) maxCol = Math.max(maxCol, colByIdx.get(i) || 0);
    const contentW = (maxCol + 1) * NODE_W + maxCol * COL_GAP;
    const startX = Math.max(PAD_X, Math.round((vpW - contentW) / 2));

    let maxX = 0, maxY = 0;
    for (let i = 0; i < list.length; i++) {
      const c = colByIdx.get(i) || 0;
      const r = rowByIdx.get(i) || 0;
      const x = startX + c * (NODE_W + COL_GAP);
      const y = PAD_Y + r * (NODE_H + ROW_GAP);
      pos[i] = { x, y, col: c, row: r };
      maxX = Math.max(maxX, x + NODE_W);
      maxY = Math.max(maxY, y + NODE_H);
    }

    const ghostX = list.length ? pos[list.length - 1].x : startX;
    const ghostY = list.length ? maxY + ROW_GAP : PAD_Y;
    const canvasW = Math.max(vpW - 4, maxX + 160);
    const canvasH = Math.max(460, ghostY + 120);

    stage.style.width = `${canvasW}px`;
    stage.style.height = `${canvasH}px`;

    const svgPaths = [];
    const edgeLabels = [];

    for (let i = 0; i < list.length - 1; i++) {
      const nextOrder = Number(list[i + 1].order);
      const nextId = list[i + 1].id;
      const hasExplicitToNext = (list[i].branches || []).some((b) => (b.targetSlideId && b.targetSlideId === nextId) || Number(b.targetOrder) === nextOrder);
      if (hasExplicitToNext) continue;
      const a = pos[i], b = pos[i + 1];
      const x1 = a.x + NODE_W / 2, y1 = a.y + NODE_H;
      const x2 = b.x + NODE_W / 2, y2 = b.y;
      const dy = Math.max(36, Math.abs(y2 - y1) * 0.48);
      const d = y2 >= y1
        ? `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`
        : `M ${x1} ${y1} C ${x1 + 90} ${y1 + 50}, ${x2 + 90} ${y2 - 50}, ${x2} ${y2}`;
      svgPaths.push(`<path class="n8n-edge-seq" d="${d}" marker-end="url(#n8nArrowSeq)"></path>`);
    }

    for (let i = 0; i < list.length; i++) {
      const brs = list[i].branches || [];
      brs.forEach((br, bIdx) => {
        const tIdx = list.findIndex((s) => (br.targetSlideId && s.id === br.targetSlideId) || Number(s.order) === Number(br.targetOrder));
        if (tIdx < 0) return;
        const a = pos[i], b = pos[tIdx];
        const x1 = a.x + NODE_W / 2 + (bIdx - (brs.length - 1) / 2) * 18;
        const y1 = a.y + NODE_H;
        const x2 = b.x + NODE_W / 2;
        const y2 = b.y;
        let d, lx, ly;
        if (y2 > y1 + 10) {
          const dy = Math.max(42, (y2 - y1) * 0.45);
          const skipSameCol = a.col === b.col && Math.abs(b.row - a.row) > 1;
          const archX = skipSameCol ? (NODE_W / 2 + 54 + bIdx * 24) : 0;
          d = `M ${x1} ${y1} C ${x1 + archX} ${y1 + dy}, ${x2 + archX} ${y2 - dy}, ${x2} ${y2}`;
          lx = (x1 + x2) / 2 + archX * 0.78;
          ly = (y1 + y2) / 2;
        } else {
          const rightX = Math.max(a.x, b.x) + NODE_W + 56 + bIdx * 26;
          d = `M ${x1} ${y1} C ${rightX} ${y1 + 40}, ${rightX} ${y2 - 40}, ${x2} ${y2}`;
          lx = rightX - 6;
          ly = (y1 + y2) / 2;
        }
        svgPaths.push(`<path class="n8n-edge-branch" d="${d}" marker-end="url(#n8nArrowBr)"></path>`);
        edgeLabels.push(`
          <div class="n8n-edge-label" style="left:${Math.round(lx)}px;top:${Math.round(ly)}px" title="點 ✕ 移除此分支連線">
            <span>${esc(br.label || ('#' + br.targetOrder))}</span>
            <button type="button" data-rm-br="${i}:${bIdx}">✕</button>
          </div>`);
      });
    }

    const nodesHtml = list.map((item, idx) => {
      const p = pos[idx];
      const meta = getNodeVisualMeta(item);
      const isActive = item.index === state.idx;
      const isSrc = flowConnectMode && flowConnectSrcIdx === idx;
      const isTgt = flowConnectMode && flowConnectSrcIdx !== null && flowConnectSrcIdx !== idx;
      const detail = item.mode === 'SLIDE'
        ? (item.bulletsCount ? `${item.bulletsCount} 點條列` : (item.mediaUrl ? '含圖片' : '簡報頁'))
        : `${item.options?.length || 0} 個選項`;
      return `
        <div class="n8n-node ${isActive ? 'active' : ''} ${isSrc ? 'connect-src' : ''} ${isTgt ? 'connect-target' : ''}"
          draggable="true" data-node-idx="${idx}"
          style="left:${p.x}px;top:${p.y}px;width:${NODE_W}px">
          <div class="n8n-node-bar" style="background:${meta.color}"></div>
          <div class="n8n-port in"></div>
          <div class="n8n-port out"></div>
          <button type="button" class="n8n-add-btn" data-add-after="${idx}" title="在此節點後方插入新頁面或互動題">＋</button>
          <div class="n8n-node-head">
            <div class="n8n-node-badge">
              <span class="tag" style="margin:0;padding:1px 6px">#${item.order}</span>
              <span>${meta.icon} ${esc(meta.label)}</span>
            </div>
            <div class="n8n-node-actions">
              <button type="button" data-act-edit="${idx}" title="跳出預覽視窗直接編輯">✏️</button>
              <button type="button" data-act-dup="${idx}" title="複製此頁">📋</button>
              <button type="button" data-act-conn="${idx}" title="從此頁拉出分支連線">🔗</button>
              <button type="button" class="del" data-act-del="${idx}" title="刪除此頁">🗑</button>
            </div>
          </div>
          <div class="n8n-node-body">
            <div class="n8n-node-title">${esc(item.title || '未命名頁面')}</div>
            <div class="n8n-node-meta">
              <span>${detail}${item.branches?.length ? ` · 🌿${item.branches.length}` : ''}</span>
              ${isActive ? '<span style="color:#38bdf8;font-weight:800">● LIVE</span>' : '<span style="opacity:.5">⠿ 拖曳排序</span>'}
            </div>
          </div>
        </div>`;
    }).join('');

    const ghostHtml = `
      <button type="button" class="n8n-ghost-add" data-add-after="${list.length - 1}" style="left:${ghostX}px;top:${ghostY}px">
        <span style="font-size:24px;line-height:1">＋</span>
        <span>新增下一頁</span>
      </button>`;

    stage.innerHTML = `
      <svg class="n8n-svg" width="${canvasW}" height="${canvasH}">
        <defs>
          <marker id="n8nArrowSeq" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b"></path>
          </marker>
          <marker id="n8nArrowBr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#38bdf8"></path>
          </marker>
        </defs>
        ${svgPaths.join('')}
      </svg>
      ${edgeLabels.join('')}
      ${nodesHtml}
      ${ghostHtml}
    `;

    // Bind node interactions & HTML5 drag-and-drop reorder
    stage.querySelectorAll('.n8n-node').forEach((el) => {
      const idx = Number(el.dataset.nodeIdx);
      el.onclick = () => handleFlowNodeClick(idx);
      el.ondblclick = (e) => { e.stopPropagation(); openPreviewEditModal(idx); };
      el.ondragstart = (e) => {
        dragSrcIdx = idx;
        el.style.opacity = '0.55';
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(idx));
      };
      el.ondragend = () => {
        el.style.opacity = '1';
        dragSrcIdx = null;
        stage.querySelectorAll('.n8n-node').forEach((n) => n.style.outline = '');
      };
      el.ondragover = (e) => {
        if (dragSrcIdx === null || dragSrcIdx === idx) return;
        e.preventDefault();
        el.style.outline = '2px dashed #38bdf8';
      };
      el.ondragleave = () => { el.style.outline = ''; };
      el.ondrop = (e) => {
        e.preventDefault();
        el.style.outline = '';
        if (dragSrcIdx !== null && dragSrcIdx !== idx) {
          reorderSlide(dragSrcIdx, idx);
        }
      };
    });

    stage.querySelectorAll('[data-add-after]').forEach((b) => {
      b.onclick = (e) => openNodePalette(Number(b.dataset.addAfter), e);
    });
    stage.querySelectorAll('[data-act-edit]').forEach((b) => {
      b.onclick = (e) => { e.stopPropagation(); openPreviewEditModal(Number(b.dataset.actEdit)); };
    });
    stage.querySelectorAll('[data-act-dup]').forEach((b) => {
      b.onclick = (e) => { e.stopPropagation(); duplicateSlide(Number(b.dataset.actDup)); };
    });
    stage.querySelectorAll('[data-act-conn]').forEach((b) => {
      b.onclick = (e) => { e.stopPropagation(); setFlowConnectMode(true, Number(b.dataset.actConn)); };
    });
    stage.querySelectorAll('[data-act-del]').forEach((b) => {
      b.onclick = (e) => { e.stopPropagation(); deleteSlide(Number(b.dataset.actDel)); };
    });
    stage.querySelectorAll('[data-rm-br]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        const [si, bi] = b.dataset.rmBr.split(':').map(Number);
        removeBranchEdge(si, bi);
      };
    });

    updateFlowZoom();
  }

  return {
    renderN8nFlowCanvas,
    closeNodePalette,
    paletteAddBlank,
    paletteAddPreset,
  };
}
