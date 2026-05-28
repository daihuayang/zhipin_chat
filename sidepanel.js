// ============================================================
//  BOSS直聘沟通助手 - Side Panel Script
// ============================================================

const DEFAULT_PROMPT_TEMPLATE = `你是一位经验丰富的求职顾问。请根据以下职位信息，帮我生成一段专业、简洁、有吸引力的求职沟通话术（首次主动沟通）。
职位名称：\${jobTitle}
薪资范围：\${salary}
工作城市：\${city}
公司：\${company}
HR称呼：面试官
\${description}
要求：
1. 开头礼貌问候HR
2. 结合职位描述中的关键技能/职责，简明扼要介绍自己的核心竞争力（可留placeholder如【\${experience}】【核心技能】供用户修改）
3. 表达对该职位的兴趣
4. 以请求进一步沟通/发送简历作为结尾
5. 字数控制在150字以内
6. 语气真诚自然，避免过于模板化

请直接输出话术内容，不要加任何前缀说明。`;

function buildPromptFromTemplate(template, { jobInfo, description, name, experience }) {
  const descBlock = description ? `职位描述：\n${description}` : '';
  const exp = experience || '3年经验';
  return template
    .replace(/\$\{jobInfo\.jobTitle\}|\$\{jobTitle\}/g, jobInfo.jobTitle || '')
    .replace(/\$\{jobInfo\.salary\}|\$\{salary\}/g, jobInfo.salary || '')
    .replace(/\$\{jobInfo\.city\}|\$\{city\}/g, jobInfo.city || '')
    .replace(/\$\{jobInfo\.company\}|\$\{company\}/g, jobInfo.company || '')
    .replace(/\$\{description\}/g, descBlock)
    .replace(/\$\{name\}/g, name || '')
    .replace(/\$\{experience\}/g, exp);
}

let currentJobData = null;
let isRejected = false;
let jdCollapsed = false;
let currentPageType = 'unknown';
let autoFetchTimer = null;
let activeJobDataFetch = null;

// ── 视图切换 ──
function showView(id) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById(id).classList.add('active');
}

// ── 状态条 ──
function showStatus(msg, type, duration = 0) {
  const el = document.getElementById('status-bar');
  el.className = `status-bar status-${type}`;
  el.innerHTML = msg;
  el.style.display = 'block';
  if (duration > 0) setTimeout(() => { el.style.display = 'none'; }, duration);
}
function hideStatus() {
  document.getElementById('status-bar').style.display = 'none';
}

function setChatJobGuideVisible(visible, canOpen = true, options = {}) {
  const wrap = document.getElementById('jd-view-job-wrap');
  const btn = document.getElementById('btn-open-job-detail');
  if (!wrap) return;
  wrap.style.display = visible ? 'block' : 'none';
  if (btn) {
    btn.disabled = !canOpen;
    btn.textContent = canOpen ? (options.buttonText || '查看职位') : '请在聊天窗口点击查看职位';
  }
}

function setContactButtonVisible(visible, enabled = true) {
  const btn = document.getElementById('btn-contact');
  btn.style.display = visible ? 'block' : 'none';
  btn.disabled = !enabled;
  btn.textContent = enabled ? '立即沟通' : '未找到立即沟通入口';
}

// ── 读取模型名称并更新标题 ──
async function updateHeaderModelName() {
  const cfg = await new Promise(resolve =>
    chrome.storage.sync.get({ model: 'gpt-4o' }, resolve)
  );
  document.getElementById('header-model-name').textContent = cfg.model || 'gpt-4o';
}

// ── 话术库 ──
async function loadLibrary() {
  return new Promise(resolve =>
    chrome.storage.local.get({ scriptLibrary: [] }, data => resolve(data.scriptLibrary))
  );
}

async function saveToLibrary(text, jobTitle) {
  const library = await loadLibrary();
  library.unshift({
    id: Date.now(),
    text,
    jobTitle: jobTitle || '',
    savedAt: new Date().toLocaleDateString('zh-CN'),
  });
  await new Promise(resolve => chrome.storage.local.set({ scriptLibrary: library }, resolve));
  return library;
}

async function deleteFromLibrary(id) {
  const library = await loadLibrary();
  const updated = library.filter(item => item.id !== id);
  await new Promise(resolve => chrome.storage.local.set({ scriptLibrary: updated }, resolve));
  return updated;
}

async function clearLibrary() {
  await new Promise(resolve => chrome.storage.local.set({ scriptLibrary: [] }, resolve));
  renderLibrary([]);
}

async function clearJobCache() {
  const data = await new Promise(resolve => chrome.storage.local.get(null, resolve));
  const keys = Object.keys(data).filter(key => key === 'lastFetchedJob' || key === 'pendingScript' || key.startsWith('jd_desc_'));
  if (!keys.length) return false;
  await new Promise(resolve => chrome.storage.local.remove(keys, resolve));
  return true;
}

function renderLibrary(library) {
  const empty = document.getElementById('lib-empty');
  const list = document.getElementById('lib-list');
  const clearBtn = document.getElementById('btn-clear-library');
  if (clearBtn) {
    clearBtn.style.display = library && library.length ? 'flex' : 'none';
  }
  if (!library || !library.length) {
    empty.style.display = 'flex';
    list.innerHTML = '';
    return;
  }
  empty.style.display = 'none';
  list.innerHTML = library.map(item => `
    <div class="lib-item" data-id="${item.id}">
      <div class="lib-item-meta">
        ${item.jobTitle ? `<span class="lib-item-job">${escHtml(item.jobTitle)}</span>` : ''}
        <span class="lib-item-date">${escHtml(item.savedAt)}</span>
      </div>
      <div class="lib-item-text">${escHtml(item.text)}</div>
      <div class="lib-item-actions">
        <button class="lib-btn-copy" data-id="${item.id}">复制</button>
        <button class="lib-btn-del" data-id="${item.id}">删除</button>
      </div>
    </div>
  `).join('');
}

function escHtml(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function openLibraryView() {
  const library = await loadLibrary();
  renderLibrary(library);
  showView('view-library');
}

// ── 聊天记录 ──
async function loadChatHistory() {
  const tab = await getActiveTab();
  if (!tab) return;
  try {
    const response = await sendToTab(tab.id, { type: 'GET_CHAT_HISTORY' });
    if (response && response.messages) renderChatHistory(response.messages);
  } catch (_) {}
}

function renderChatHistory(messages) {
  const list = document.getElementById('ch-list');
  if (!messages || !messages.length) {
    list.innerHTML = '<div class="ch-empty">暂无消息</div>';
    return;
  }
  list.innerHTML = messages.map(msg => {
    if (msg.type === 'notice') {
      return `<div class="ch-row ch-row-notice"><div class="ch-notice">${escHtml(msg.text)}</div></div>`;
    }
    return `
    <div class="ch-row ${msg.type === 'me' ? 'ch-row-me' : 'ch-row-other'}">
      <div class="ch-bubble ${msg.type === 'me' ? 'ch-bubble-me' : 'ch-bubble-other'}">${escHtml(msg.text)}</div>
      ${msg.time ? `<div class="ch-time">${escHtml(msg.time)}</div>` : ''}
    </div>`;
  }).join('');
  list.scrollTop = list.scrollHeight;
}

function getPageTypeFromUrl(url) {
  if (url.includes('zhipin.com/web/geek/chat')) return 'chat';
  if (url.includes('zhipin.com/web/geek/jobs')) return 'jobs';
  if (url.includes('zhipin.com/job_detail/')) return 'job_detail';
  if (url.includes('zhipin.com')) return 'zhipin_other';
  return 'unknown';
}

function isAutoFetchPage(pageType) {
  return pageType === 'jobs' || pageType === 'job_detail';
}

function scheduleAutoFetchJobData(delay = 200, forceInject = false) {
  if (autoFetchTimer) clearTimeout(autoFetchTimer);
  autoFetchTimer = setTimeout(() => {
    autoFetchTimer = null;
    if (isAutoFetchPage(currentPageType)) {
      fetchJobData({ automatic: true, forceInject });
    }
  }, delay);
}

function applyPageMode(pageType) {
  const fetchBtn = document.getElementById('btn-fetch-jd');
  const genBtn = document.getElementById('btn-generate');
  const chatHistorySection = document.getElementById('chat-history-section');

  if (pageType === 'chat') {
    fetchBtn.style.display = 'none';
    genBtn.style.display = 'block';
    genBtn.disabled = isRejected;
    setContactButtonVisible(false);
    setChatJobGuideVisible(false);
    chatHistorySection.style.display = 'block';
    loadChatHistory();
    fetchJobData({ automatic: true, forceInject: true });
    return;
  }

  // 非聊天页：显示刷新按钮，允许手动重新获取职位描述
  fetchBtn.style.display = 'block';
  fetchBtn.textContent = '刷新职位描述';
  genBtn.style.display = 'block';
  genBtn.disabled = false;
  genBtn.textContent = '✨ 生成沟通话术';
  setChatJobGuideVisible(false);
  chatHistorySection.style.display = 'none';
}

// ── 获取当前激活 Tab ──
async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] || null;
}

// ── 检查是否在直聘支持页面 ──
async function checkPage() {
  const tab = await getActiveTab();
  const url = tab && tab.url || '';
  currentPageType = getPageTypeFromUrl(url);
  const onSupported = currentPageType !== 'unknown' && currentPageType !== 'zhipin_other';
  const onZhipin = onSupported || currentPageType === 'zhipin_other';
  document.getElementById('page-guard').style.display = onSupported ? 'none' : 'flex';
  document.getElementById('main-panel').style.display = onSupported ? 'block' : 'none';
  document.querySelector('.bottom-bar').style.display = onSupported ? 'flex' : 'none';
  // 已在直聘站内时不显示「前往BOSS直聘」按钮
  const guardLink = document.querySelector('.page-guard-link');
  if (guardLink) guardLink.style.display = onZhipin ? 'none' : '';
  applyPageMode(currentPageType);
  if (onSupported && isAutoFetchPage(currentPageType)) {
    scheduleAutoFetchJobData(0, true);
  }
  return onSupported;
}

async function injectContentScript(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  await new Promise(r => setTimeout(r, 150));
}

// ── 向 tab 发消息，连接不存在时自动注入 content script 再重试 ──
async function sendToTab(tabId, message, options = {}) {
  if (options.forceInject) {
    await injectContentScript(tabId);
  }

  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (e) {
    const msg = e.message || '';
    const canRetry =
      msg.includes('Could not establish connection') ||
      msg.includes('Receiving end does not exist') ||
      msg.includes('message port closed') ||
      msg.includes('The message port closed');

    if (!canRetry || options.forceInject) throw e;

    await injectContentScript(tabId);
    return chrome.tabs.sendMessage(tabId, message);
  }
}

// ── 从 job_detail URL 提取稳定 ID（用作缓存键）──
function extractJobId(url) {
  const match = String(url || '').match(/\/job_detail\/([^/?#.]+)/);
  return match ? match[1] : '';
}

// ── 获取职位描述 ──
async function fetchJobData(options = {}) {
  if (activeJobDataFetch) return activeJobDataFetch;

  activeJobDataFetch = fetchJobDataInternal(options);
  try {
    return await activeJobDataFetch;
  } finally {
    activeJobDataFetch = null;
  }
}

async function fetchJobDataInternal(options = {}) {
  const tab = await getActiveTab();
  if (!tab) return;

  const automatic = Boolean(options.automatic);
  const btn = document.getElementById('btn-fetch-jd');
  btn.disabled = true;
  btn.textContent = automatic ? '正在读取职位描述...' : '正在刷新职位描述...';

  try {
    const raw = await sendToTab(tab.id, { type: 'GET_JOB_DATA_V3' }, { forceInject: Boolean(options.forceInject) || !automatic });
    if (!raw) throw new Error('未收到数据，请刷新页面后重试');

    // 任意页面成功获取描述时均缓存（jobs 和 job_detail 页都适用）
    if (!raw.needsJobDetail && raw.description && raw.jobInfo.jobTitle) {
      const saveData = { description: raw.description, jobInfo: raw.jobInfo };
      const updates = { lastFetchedJob: saveData };
      const jobId = extractJobId(raw.jobDetailUrl);
      if (jobId) updates[`jd_desc_${jobId}`] = saveData;
      chrome.storage.local.set(updates);
    }

    // 聊天页无完整描述时，尝试读取缓存描述
    let response = raw;
    if (raw.needsJobDetail) {
      let cachedData = null;

      // 优先：URL 精确匹配（job_detail 页跳回聊天页时使用）
      const jobId = extractJobId(raw.jobDetailUrl);
      if (jobId) {
        cachedData = await new Promise(resolve =>
          chrome.storage.local.get(`jd_desc_${jobId}`, d => resolve(d[`jd_desc_${jobId}`]))
        );
      }

      // 兜底：职位名称匹配最近一次获取的描述（jobs 页跳回聊天页时使用）
      if (!cachedData && raw.jobInfo.jobTitle) {
        const lastJob = await new Promise(resolve =>
          chrome.storage.local.get('lastFetchedJob', d => resolve(d.lastFetchedJob))
        );
        if (lastJob && lastJob.description && lastJob.jobInfo && lastJob.jobInfo.jobTitle === raw.jobInfo.jobTitle) {
          cachedData = lastJob;
        }
      }

      if (cachedData && cachedData.description) {
        response = {
          ...raw,
          description: cachedData.description,
          needsJobDetail: false,
          jobInfo: { ...cachedData.jobInfo, ...Object.fromEntries(Object.entries(raw.jobInfo).filter(([, v]) => v)) },
        };
      }
    }

    currentJobData = response;
    renderJobData(response);

    if (response.needsJobDetail) {
      setChatJobGuideVisible(true, raw.canOpenJobDetail);
      if (!automatic) showStatus('⚠️ 聊天页没有完整职位描述，请先查看职位详情页', 'info');
    } else {
      setChatJobGuideVisible(false);
      setContactButtonVisible(false);
      if (!automatic) showStatus('✅ 职位描述获取成功', 'success', 2500);
      else hideStatus();
    }
    return currentJobData;
  } catch (e) {
    if (!automatic || !currentJobData) {
      showStatus(`❌ ${e.message || '获取失败，请确认在直聘页面'}`, 'error');
    }
    return null;
  } finally {
    btn.disabled = false;
    btn.textContent = '刷新职位描述';
  }
}

// ── 渲染职位信息卡片 ──
function renderJobData({ jobInfo, description, needsJobDetail }) {
  const jdCard = document.getElementById('jd-card');
  const jdJobTitle = document.getElementById('jd-job-title');
  const jdBadges = document.getElementById('jd-badges');
  const jdTags = document.getElementById('jd-tags');
  const jdText = document.getElementById('jd-text');

  // 岗位名称单独显示
  jdJobTitle.textContent = jobInfo.jobTitle || '';
  jdJobTitle.style.display = jobInfo.jobTitle ? '' : 'none';

  // 薪资 + 公司 作为 badges
  const badgeDefs = [
    { text: jobInfo.salary },
    { text: jobInfo.company },
  ];
  jdBadges.innerHTML = badgeDefs
    .filter(b => b.text)
    .map(b => `<span class="badge">${escHtml(b.text)}</span>`)
    .join('');

  // 位置 + 工作年限 + 学历 统一放 tags 行（与岗位名称分开）
  const tagDefs = [jobInfo.city, jobInfo.experience, jobInfo.education, jobInfo.workLocation].filter(Boolean);
  if (tagDefs.length) {
    jdTags.innerHTML = tagDefs.map(t => `<span class="jd-tag">${escHtml(t)}</span>`).join('');
    jdTags.style.display = '';
  } else {
    jdTags.innerHTML = '';
    jdTags.style.display = 'none';
  }

  if (description) {
    jdText.className = 'jd-text';
    jdText.textContent = description;
  } else if (needsJobDetail) {
    jdText.className = 'jd-no-desc';
    jdText.textContent = '当前聊天页不包含完整职位描述。点击「查看职位」进入详情页后，插件会自动获取职位描述。';
  } else {
    jdText.className = 'jd-no-desc';
    jdText.textContent = '未获取到职位描述正文，将仅根据职位名称生成话术';
  }

  // 聊天页「查看职位」按钮：仅 needsJobDetail 时显示
  const viewJobWrap = document.getElementById('jd-view-job-wrap');
  if (viewJobWrap) viewJobWrap.style.display = needsJobDetail ? 'block' : 'none';

  jdCollapsed = false;
  document.getElementById('jd-body').style.display = 'block';
  document.getElementById('jd-arrow').classList.remove('collapsed');
  jdCard.style.display = 'block';
}

// ── 生成话术 ──
async function generateScript() {
  if (isRejected) return;

  if (!currentJobData) {
    if (isAutoFetchPage(currentPageType)) {
      await fetchJobData({ automatic: true });
    }
  }

  if (!currentJobData) {
    if (currentPageType === 'chat') {
      showStatus('⚠️ 请先等待职位信息加载，或刷新页面后重试', 'info');
      return;
    }
    showStatus('⚠️ 未读取到当前职位描述，请刷新页面后重试', 'info', 3000);
    return;
  }

  if (currentJobData.needsJobDetail) {
    showStatus('⚠️ 请先点击职位信息卡片中的「查看职位」，进入详情页后自动获取完整职位描述', 'info');
    setChatJobGuideVisible(true, currentJobData.canOpenJobDetail);
    return;
  }

  const cfgDefaults = {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o',
    userName: '',
    experience: '3年经验',
    promptTemplate: DEFAULT_PROMPT_TEMPLATE,
  };
  const config = await new Promise(resolve => chrome.storage.sync.get(cfgDefaults, resolve));

  if (!config.apiKey) {
    showStatus('⚠️ 请先点击右上角配置按钮填写 API Key', 'error');
    return;
  }

  const { jobInfo, description } = currentJobData;
  const prompt = buildPromptFromTemplate(config.promptTemplate || DEFAULT_PROMPT_TEMPLATE, {
    jobInfo,
    description,
    name: config.userName,
    experience: config.experience,
  });

  const baseUrl = (config.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
  const endpoint = /\/chat\/completions$/i.test(baseUrl)
    ? baseUrl
    : `${baseUrl}/chat/completions`;

  const genBtn = document.getElementById('btn-generate');
  const regenBtn = document.getElementById('btn-regen');
  genBtn.disabled = true;
  genBtn.textContent = '⏳ 生成中...';
  if (regenBtn) regenBtn.disabled = true;
  hideStatus();

  try {
    const content = await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        { type: 'CALL_LLM_API', endpoint, apiKey: config.apiKey, model: config.model, prompt },
        res => {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          if (res && res.error) return reject(new Error(res.error));
          if (res && res.content) return resolve(res.content);
          reject(new Error('未收到有效响应，请检查配置后重试'));
        }
      );
    });

    document.getElementById('script-textarea').value = content;
    document.getElementById('script-section').style.display = 'block';
    setContactButtonVisible(Boolean(currentJobData.canOpenChat), Boolean(currentJobData.canOpenChat));
    showStatus('✅ 话术生成成功，可自由编辑后复制使用', 'success', 3000);
  } catch (e) {
    showStatus(`❌ ${e.message}`, 'error');
  } finally {
    genBtn.disabled = isRejected;
    genBtn.textContent = isRejected ? '已拒绝，无需再次沟通' : '✨ 生成沟通话术';
    if (regenBtn) regenBtn.disabled = false;
  }
}

// ── 重置主面板状态 ──
function resetPanel() {
  if (autoFetchTimer) clearTimeout(autoFetchTimer);
  autoFetchTimer = null;
  currentJobData = null;
  isRejected = false;
  document.getElementById('jd-card').style.display = 'none';
  document.getElementById('jd-job-title').textContent = '';
  setChatJobGuideVisible(false);
  document.getElementById('script-section').style.display = 'none';
  setContactButtonVisible(false);
  document.getElementById('script-textarea').value = '';
  document.getElementById('btn-fetch-jd').textContent = '刷新职位描述';
  document.getElementById('btn-generate').disabled = false;
  document.getElementById('ch-list').innerHTML = '<div class="ch-empty">暂无消息</div>';
  hideStatus();
  applyPageMode(currentPageType);
}

async function openJobDetailFromChat() {
  const tab = await getActiveTab();
  if (!tab) return;

  const btn = document.getElementById('btn-open-job-detail');
  btn.disabled = true;
  btn.textContent = '打开中...';

  try {
    const response = await sendToTab(tab.id, { type: 'OPEN_JOB_DETAIL_V3' }, { forceInject: true });
    if (response && response.opened) {
      const action = response.method === 'native-job-detail-url' ? '已打开职位详情页' : '已触发页面「查看职位」';
      showStatus(`✅ ${action}，进入详情页后会自动获取职位描述`, 'success', 3000);
    } else {
      showStatus(`⚠️ 未找到页面里的「查看职位」入口${response && response.reason ? `（${response.reason}）` : ''}，请在聊天窗口手动点击`, 'info');
    }
  } catch (e) {
    showStatus(`❌ ${e.message || '打开职位失败'}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '查看职位';
  }
}

async function openChatFromJobPage() {
  const tab = await getActiveTab();
  if (!tab) return;

  // Save pending script before navigating
  const scriptText = document.getElementById('script-textarea').value.trim();
  if (scriptText) {
    await new Promise(resolve => chrome.storage.local.set({ pendingScript: scriptText }, resolve));
  }

  const btn = document.getElementById('btn-contact');
  btn.disabled = true;
  btn.textContent = '打开中...';

  try {
    const response = await sendToTab(tab.id, { type: 'OPEN_CHAT_V3' }, { forceInject: true });
    if (response && response.opened) {
      showStatus('✅ 已触发页面「立即沟通」，话术已自动填入输入框', 'success', 3000);
    } else {
      showStatus('⚠️ 当前页面未找到「立即沟通」按钮', 'info');
    }
  } catch (e) {
    showStatus(`❌ ${e.message || '打开聊天失败'}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '立即沟通';
  }
}

// ── JD 展开 / 收起 ──
document.getElementById('jd-toggle').addEventListener('click', () => {
  jdCollapsed = !jdCollapsed;
  document.getElementById('jd-body').style.display = jdCollapsed ? 'none' : 'block';
  document.getElementById('jd-arrow').classList.toggle('collapsed', jdCollapsed);
});

// ── 复制话术 ──
document.getElementById('btn-copy').addEventListener('click', () => {
  const text = document.getElementById('script-textarea').value;
  if (!text) return;
  const tip = document.getElementById('copy-tip');
  const show = () => { tip.style.display = 'block'; setTimeout(() => { tip.style.display = 'none'; }, 2000); };
  navigator.clipboard.writeText(text).then(show).catch(() => {
    const ta = document.getElementById('script-textarea');
    ta.select();
    document.execCommand('copy');
    show();
  });
});

// ── 保存到话术库 ──
document.getElementById('btn-save-script').addEventListener('click', async () => {
  const text = document.getElementById('script-textarea').value.trim();
  if (!text) return;
  const jobTitle = currentJobData && currentJobData.jobInfo && currentJobData.jobInfo.jobTitle || '';
  await saveToLibrary(text, jobTitle);
  const tip = document.getElementById('save-lib-tip');
  tip.style.display = 'block';
  setTimeout(() => { tip.style.display = 'none'; }, 2000);
});

// ── 话术库视图 ──
document.getElementById('btn-library').addEventListener('click', openLibraryView);
document.getElementById('btn-lib-back').addEventListener('click', () => showView('view-main'));
document.getElementById('btn-clear-library').addEventListener('click', async () => {
  if (!confirm('确定清空话术库吗？此操作不可恢复。')) return;
  await clearLibrary();
  showStatus('✅ 话术库已清空', 'success', 2000);
});
document.getElementById('btn-clear-cache').addEventListener('click', async () => {
  const cleared = await clearJobCache();
  if (cleared) {
    showStatus('✅ 缓存已清除，下次生成时会重新读取职位信息', 'success', 2500);
  } else {
    showStatus('ℹ️ 当前没有可清除的职位缓存', 'info', 2500);
  }
});

document.getElementById('lib-list').addEventListener('click', async e => {
  const copyBtn = e.target.closest('.lib-btn-copy');
  const delBtn = e.target.closest('.lib-btn-del');

  if (copyBtn) {
    const item = copyBtn.closest('.lib-item');
    const text = item && item.querySelector('.lib-item-text') && item.querySelector('.lib-item-text').textContent || '';
    if (text) {
      navigator.clipboard.writeText(text).catch(() => {});
      copyBtn.textContent = '已复制';
      setTimeout(() => { copyBtn.textContent = '复制'; }, 1500);
    }
    return;
  }

  if (delBtn) {
    const id = Number(delBtn.dataset.id);
    if (!id) return;
    const updated = await deleteFromLibrary(id);
    renderLibrary(updated);
  }
});

// ── 主按钮 ──
document.getElementById('btn-fetch-jd').addEventListener('click', () => fetchJobData());
document.getElementById('btn-open-job-detail').addEventListener('click', openJobDetailFromChat);
document.getElementById('btn-generate').addEventListener('click', generateScript);
document.getElementById('btn-regen').addEventListener('click', generateScript);
document.getElementById('btn-contact').addEventListener('click', openChatFromJobPage);

// ── 配置入口 ──
document.getElementById('btn-config').addEventListener('click', () => showView('view-config'));
document.getElementById('btn-back').addEventListener('click', () => showView('view-main'));

// ── 大模型配置子页 ──
document.getElementById('btn-cfg-llm').addEventListener('click', () => {
  chrome.storage.sync.get({ baseUrl: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-4o' }, cfg => {
    document.getElementById('cfg-baseUrl').value = cfg.baseUrl;
    document.getElementById('cfg-apiKey').value = cfg.apiKey;
    document.getElementById('cfg-model').value = cfg.model;
  });
  showView('view-config-llm');
});
document.getElementById('btn-back-llm').addEventListener('click', () => showView('view-config'));
document.getElementById('cfg-return-llm').addEventListener('click', () => showView('view-main'));
document.getElementById('cfg-save-llm').addEventListener('click', () => {
  const config = {
    baseUrl: document.getElementById('cfg-baseUrl').value.trim() || 'https://api.openai.com/v1',
    apiKey:  document.getElementById('cfg-apiKey').value.trim(),
    model:   document.getElementById('cfg-model').value.trim() || 'gpt-4o',
  };
  chrome.storage.sync.set(config, () => {
    updateHeaderModelName();
    const tip = document.getElementById('cfg-save-tip-llm');
    tip.style.display = 'block';
    setTimeout(() => { tip.style.display = 'none'; }, 2000);
  });
});
document.querySelectorAll('.preset-chip').forEach(btn => {
  btn.addEventListener('click', () => {
    document.getElementById('cfg-baseUrl').value = btn.dataset.url;
    document.getElementById('cfg-model').value = btn.dataset.model;
    document.querySelectorAll('.preset-chip').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

// ── 个性化配置子页 ──
document.getElementById('btn-cfg-personal').addEventListener('click', () => {
  const defaults = { userName: '', experience: '3年经验', promptTemplate: DEFAULT_PROMPT_TEMPLATE };
  chrome.storage.sync.get(defaults, cfg => {
    document.getElementById('cfg-experience').value = cfg.experience;
    document.getElementById('cfg-prompt').value = cfg.promptTemplate;
    const nameEl = document.getElementById('cfg-name');
    nameEl.value = cfg.userName;
    if (!cfg.userName) {
      getActiveTab().then(tab => {
        if (!tab) return;
        sendToTab(tab.id, { type: 'GET_USER_NAME' }).then(res => {
          if (res && res.name && !nameEl.value) nameEl.value = res.name;
        }).catch(() => {});
      });
    }
  });
  showView('view-config-personal');
});
document.getElementById('btn-back-personal').addEventListener('click', () => showView('view-config'));
document.getElementById('cfg-return-personal').addEventListener('click', () => showView('view-main'));
document.getElementById('cfg-save-personal').addEventListener('click', () => {
  const config = {
    userName:       document.getElementById('cfg-name').value.trim(),
    experience:     document.getElementById('cfg-experience').value.trim() || '3年经验',
    promptTemplate: document.getElementById('cfg-prompt').value.trim() || DEFAULT_PROMPT_TEMPLATE,
  };
  chrome.storage.sync.set(config, () => {
    const tip = document.getElementById('cfg-save-tip-personal');
    tip.style.display = 'block';
    setTimeout(() => { tip.style.display = 'none'; }, 2000);
  });
});
document.getElementById('btn-reset-prompt').addEventListener('click', () => {
  document.getElementById('cfg-prompt').value = DEFAULT_PROMPT_TEMPLATE;
});

// ── 监听来自 content script 的运行时消息 ──
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message.type === 'REJECTION_UPDATE') {
    // 只处理当前激活 tab 发来的拒绝消息，且只在聊天页生效
    getActiveTab().then(activeTab => {
      if (!activeTab || !sender.tab || sender.tab.id !== activeTab.id) return;
      if (currentPageType !== 'chat') return;
      isRejected = message.rejected;
      const genBtn = document.getElementById('btn-generate');
      if (message.rejected) {
        genBtn.disabled = true;
        genBtn.textContent = '已拒绝，无需再次沟通';
        showStatus('⚠️ 检测到对方回复含拒绝信号，此岗位不用再次沟通', 'rejected');
      } else {
        genBtn.disabled = false;
        genBtn.textContent = '✨ 生成沟通话术';
        hideStatus();
      }
    });
  }
  if (message.type === 'CONVERSATION_CHANGED') {
    resetPanel();
    checkPage();
  }
  if (message.type === 'JOB_DATA_CHANGED' && isAutoFetchPage(currentPageType)) {
    getActiveTab().then(tab => {
      if (!tab || !sender.tab || sender.tab.id === tab.id) {
        scheduleAutoFetchJobData(250);
      }
    });
  }
  if (message.type === 'CHAT_UPDATED' && currentPageType === 'chat') {
    renderChatHistory(message.messages);
  }
});

// ── 监听 Tab 切换和 URL 变化 ──
chrome.tabs.onActivated.addListener(() => {
  resetPanel();
  checkPage();
});
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.url) {
    resetPanel();
    checkPage();
  }
});

// ── 初始化 ──
updateHeaderModelName();
resetPanel();
checkPage();
