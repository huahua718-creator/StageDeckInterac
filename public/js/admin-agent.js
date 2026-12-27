// Native ES Module: AI Agent Token, MCP Config & JSON Dry-Run Import
export function initAdminAgent(ctx) {
  const { $, esc, api, getRoomId, setState, render } = ctx;
  let agentTokensCache = [];

  function getActiveAgentTokenStr() {
    return agentTokensCache[0]?.token || '<請先點上方「產生專屬 Token」>';
  }

  function buildAgentPromptSnippet() {
    const tok = getActiveAgentTokenStr();
    const roomId = getRoomId();
    const base = location.origin;
    return `請先閱讀操作規格：${base}/llms.txt （或 Schema：${base}/api/agent/schema）
目標系統：StageDeckInteract（房間代碼：${roomId}）
授權方式：Header 請帶 Authorization: Bearer ${tok}
操作 API：
- 讀取現況：GET ${base}/api/admin/state?room=${encodeURIComponent(roomId)}
- 乾跑驗證：POST ${base}/api/admin/deck-edit?room=${encodeURIComponent(roomId)}（body 加 "dryRun": true）
- 批量寫入：POST ${base}/api/admin/deck-edit?room=${encodeURIComponent(roomId)}（op: "batchSlides", slides: [...]）
- 遠端 MCP：POST ${base}/api/mcp（可用 get_deck / validate_deck / replace_deck / upsert_slide / set_branches / rollback_deck）
如果無法發送 HTTP 請求，請直接輸出標準 JSON 格式 {"config":{...},"slides":[...]}，讓我貼回後台匯入。`;
  }

  function buildMcpConfigSnippet() {
    const tok = getActiveAgentTokenStr();
    const roomId = getRoomId();
    return JSON.stringify({
      mcpServers: {
        [`stagedeck-${roomId}`]: {
          url: `${location.origin}/api/mcp?room=${encodeURIComponent(roomId)}`,
          headers: { Authorization: `Bearer ${tok}` },
        },
      },
    }, null, 2);
  }

  function renderAgentTokensList() {
    const box = $('agTokList');
    if (!box) return;
    if (!agentTokensCache.length) {
      box.innerHTML = '<div class="muted">尚未產生此房間的 AI Agent Token。點擊上方「🔑 產生專屬 Token」即可建立單房限時金鑰。</div>';
    } else {
      box.innerHTML = agentTokensCache.map((t) => {
        const exp = new Date(t.expiresAt).toLocaleString();
        return `<div class="row" style="justify-content:space-between;background:#091022;border:1px solid #24334f;border-radius:8px;padding:6px 10px">
          <div style="min-width:0;flex:1">
            <strong>${esc(t.label)}</strong> · <code style="color:#38bdf8">${esc(t.token)}</code>
            <span class="muted">（到期：${esc(exp)}）</span>
          </div>
          <div class="row" style="gap:6px">
            <button type="button" class="ghost xs" data-copy-tok="${esc(t.token)}">📋 複製</button>
            <button type="button" class="bad xs" data-revoke-tok="${esc(t.token)}">🗑 撤銷</button>
          </div>
        </div>`;
      }).join('');
      box.querySelectorAll('[data-copy-tok]').forEach((btn) => {
        btn.onclick = () => {
          navigator.clipboard?.writeText(btn.dataset.copyTok);
          $('agCopyMsg').textContent = '✓ 已複製 Token';
        };
      });
      box.querySelectorAll('[data-revoke-tok]').forEach((btn) => {
        btn.onclick = async () => {
          try {
            const res = await api('/api/admin/agent-token', 'POST', { op: 'revoke', token: btn.dataset.revokeTok });
            agentTokensCache = res.tokens || [];
            renderAgentTokensList();
          } catch (e) {
            $('agCopyMsg').textContent = '✕ 撤銷失敗：' + e.message;
          }
        };
      });
    }
    $('agSnippetBox').value = buildAgentPromptSnippet();
  }

  async function refreshAgentTokens() {
    try {
      const res = await api('/api/admin/agent-token');
      agentTokensCache = res.tokens || [];
    } catch {
      agentTokensCache = [];
    }
    renderAgentTokensList();
  }

  $('openAgentModalBtn').onclick = async () => {
    $('agRoomBadge').textContent = getRoomId();
    $('agCopyMsg').textContent = '';
    $('agJsonMsg').textContent = '';
    $('agentModal').classList.add('show');
    await refreshAgentTokens();
  };

  $('agCreateTokBtn').onclick = async () => {
    try {
      const res = await api('/api/admin/agent-token', 'POST', {
        op: 'create',
        label: $('agTokLabel').value.trim() || 'AI Agent',
        ttlHours: Number($('agTokTtl').value) || 24,
      });
      agentTokensCache = res.tokens || [];
      renderAgentTokensList();
      $('agCopyMsg').textContent = '✓ 已產生專屬單房 Agent Token！';
    } catch (e) {
      $('agCopyMsg').textContent = '✕ 產生失敗：' + e.message;
    }
  };

  $('agCopyPromptBtn').onclick = () => {
    const txt = buildAgentPromptSnippet();
    $('agSnippetBox').value = txt;
    navigator.clipboard?.writeText(txt);
    $('agCopyMsg').textContent = '✓ 已複製「AI 任務指令包」，直接貼給 ChatGPT / Gemini / 任意 Agent 即可！';
  };

  $('agCopyMcpBtn').onclick = () => {
    const txt = buildMcpConfigSnippet();
    $('agSnippetBox').value = txt;
    navigator.clipboard?.writeText(txt);
    $('agCopyMsg').textContent = '✓ 已複製「遠端 MCP 設定 JSON」，貼到支援遠端 MCP 的 AI 客戶端即可！';
  };

  function parseAgentJsonInput() {
    const raw = $('agJsonInput').value.trim();
    if (!raw) throw new Error('請先貼上 JSON 內容');
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) return { slides: parsed, config: null };
    if (Array.isArray(parsed.slides)) return { slides: parsed.slides, config: parsed.config || null };
    if (Array.isArray(parsed.deck)) return { slides: parsed.deck, config: parsed.config || null };
    throw new Error('JSON 需為 slides 陣列，或包含 slides / deck 欄位的物件');
  }

  $('agDryRunBtn').onclick = async () => {
    try {
      const { slides } = parseAgentJsonInput();
      const res = await api('/api/admin/deck-edit', 'POST', { op: 'batchSlides', slides, dryRun: true });
      const v = res.validation || {};
      const warns = (v.warnings || []).length ? `｜⚠ 建議修正：${v.warnings.join('；')}` : '｜無警告';
      const errs = (v.errors || []).length ? `✕ 錯誤：${v.errors.join('；')}` : `✓ 驗證通過（共 ${res.previewCount} 頁）`;
      $('agJsonMsg').textContent = `${errs}${warns}`;
    } catch (e) {
      $('agJsonMsg').textContent = '✕ JSON 格式錯誤：' + e.message;
    }
  };

  $('agApplyJsonBtn').onclick = async () => {
    try {
      const { slides, config } = parseAgentJsonInput();
      if (config) {
        await api('/api/admin/deck-edit', 'POST', { op: 'updateConfig', config });
      }
      const res = await api('/api/admin/deck-edit', 'POST', {
        op: 'batchSlides',
        append: false,
        sourceLabel: 'AI Agent JSON 匯入',
        slides,
      });
      setState(res.state);
      render();
      const warns = (res.validation?.warnings || []).length ? `（⚠ ${res.validation.warnings.length} 項提醒）` : '';
      $('agJsonMsg').textContent = `✓ 已成功套用 ${res.state.total} 頁！${warns}`;
    } catch (e) {
      $('agJsonMsg').textContent = '✕ 套用失敗：' + e.message;
    }
  };
}
