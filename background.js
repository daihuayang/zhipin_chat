// ============================================================
//  BOSS直聘沟通助手 - Background Service Worker
// ============================================================

// 点击扩展图标时自动打开 Side Panel
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

// LLM API 中转（绕过 content script 的 CORS 限制）
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type !== 'CALL_LLM_API') return false;

  const { endpoint, apiKey, model, prompt } = message;

  fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.7,
      max_tokens: 600,
    }),
  })
    .then(async response => {
      if (!response.ok) {
        const errText = await response.text();
        sendResponse({ error: `API 请求失败 (${response.status}): ${errText}` });
      } else {
        const data = await response.json();
        sendResponse({ content: data.choices[0].message.content.trim() });
      }
    })
    .catch(err => sendResponse({ error: err.message }));

  return true;
});
