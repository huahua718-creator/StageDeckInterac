// Native ES Module: AI Lecture Copilot & Live AI Summary Slide (P1)
export function initAdminCopilot(ctx) {
  const { $, api, setState, render, getState } = ctx;
  const openBtn = $('openCopilotBtn');
  if (!openBtn) return;

  openBtn.onclick = () => {
    $('cpMsg').textContent = '';
    $('cpSummaryMsg').textContent = '';
    $('copilotModal').classList.add('show');
  };

  $('cpGenDeckBtn').onclick = async () => {
    const topic = $('cpTopic').value.trim();
    if (!topic) {
      $('cpMsg').textContent = '⚠ 請先輸入講座主題';
      return;
    }
    $('cpGenDeckBtn').disabled = true;
    $('cpMsg').textContent = '✨ AI 正在設計含互動題的完整講綱，請稍候...';
    try {
      const res = await api('/api/admin/ai-generate-deck', 'POST', {
        topic,
        audience: $('cpAudience').value.trim() || '與會來賓',
        durationMin: Number($('cpDuration').value) || 60,
        slideCount: Number($('cpCount').value) || 10,
        bgTheme: $('cpTheme').value || 'DARK_NEBULA',
        outline: $('cpOutline').value.trim(),
        geminiApiKey: $('geminiKeyInput')?.value?.trim() || '',
        apply: true,
      });
      setState(res.state);
      render();
      const note = res.fallback ? '（未設 GEMINI_API_KEY，已套用結構化互動範本）' : `（模型：${res.model}）`;
      $('cpMsg').textContent = `✓ 已生成 ${res.state.total} 頁互動簡報！${note}`;
    } catch (e) {
      $('cpMsg').textContent = '✕ 生成失敗：' + e.message;
    }
    $('cpGenDeckBtn').disabled = false;
  };

  $('cpSummaryBtn').onclick = async () => {
    $('cpSummaryBtn').disabled = true;
    $('cpSummaryMsg').textContent = '✨ 正在彙整本場所有投票、彈幕與願景樹數據並生成總結頁...';
    try {
      const res = await api('/api/admin/ai-summary-slide', 'POST', {
        geminiApiKey: $('geminiKeyInput')?.value?.trim() || '',
      });
      setState(res.state);
      render();
      $('cpSummaryMsg').textContent = `✓ 已在結尾插入「✨ 本場全體共創洞察總結」並切換至該頁！`;
    } catch (e) {
      $('cpSummaryMsg').textContent = '✕ 總結頁生成失敗：' + e.message;
    }
    $('cpSummaryBtn').disabled = false;
  };

  const pvPolishBtn = $('pvModalPolishBtn');
  if (pvPolishBtn) {
    pvPolishBtn.onclick = async () => {
      const st = getState();
      if (!st) return;
      const inst = await ctx.uiPrompt('請輸入 AI 潤飾指令（例如：精簡成 3 點條列、語氣更生動、補講者提詞）：', '潤飾得更精煉生動，並補上講者提詞', '✨ AI 單頁潤飾');
      if (!inst) return;
      pvPolishBtn.disabled = true;
      pvPolishBtn.textContent = '✨ 潤飾中...';
      try {
        const res = await api('/api/admin/ai-polish-slide', 'POST', {
          index: st.idx,
          instruction: inst,
          geminiApiKey: $('geminiKeyInput')?.value?.trim() || '',
        });
        setState(res.state);
        render();
      } catch (e) {
        alert('AI 潤飾失敗：' + e.message);
      }
      pvPolishBtn.disabled = false;
      pvPolishBtn.textContent = '✨ AI 潤飾';
    };
  }
}
