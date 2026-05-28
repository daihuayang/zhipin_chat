// ============================================================
//  BOSS直聘沟通助手 - Popup 设置页脚本
// ============================================================

document.addEventListener('DOMContentLoaded', () => {
  const baseUrlInput = document.getElementById('baseUrl');
  const apiKeyInput = document.getElementById('apiKey');
  const modelInput = document.getElementById('model');
  const saveBtn = document.getElementById('saveBtn');
  const saveTip = document.getElementById('saveTip');

  // 加载已保存的配置
  chrome.storage.sync.get(
    { baseUrl: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-4o' },
    (config) => {
      baseUrlInput.value = config.baseUrl;
      apiKeyInput.value = config.apiKey;
      modelInput.value = config.model;
    }
  );

  // 保存配置
  saveBtn.addEventListener('click', () => {
    const config = {
      baseUrl: baseUrlInput.value.trim() || 'https://api.openai.com/v1',
      apiKey: apiKeyInput.value.trim(),
      model: modelInput.value.trim() || 'gpt-4o',
    };

    chrome.storage.sync.set(config, () => {
      saveTip.style.display = 'block';
      setTimeout(() => { saveTip.style.display = 'none'; }, 2000);
    });
  });

  // 快速预设按钮
  document.querySelectorAll('.preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      baseUrlInput.value = btn.dataset.url;
      modelInput.value = btn.dataset.model;

      // 高亮选中的预设
      document.querySelectorAll('.preset-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
    });
  });
});