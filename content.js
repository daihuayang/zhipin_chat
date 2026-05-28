// ============================================================
//  BOSS直聘沟通助手 - Content Script
//  职责：DOM 数据提取、拒绝词监测、消息桥接（UI 在 Side Panel）
// ============================================================

(function () {
  'use strict';

  // 幂等守卫：动态注入时防止同版本重复执行；版本变化时允许覆盖旧 content script
  const CONTENT_SCRIPT_VERSION = '2.4.0-multi-view';
  if (window.__bossAiHelperLoaded === CONTENT_SCRIPT_VERSION) return;
  window.__bossAiHelperLoaded = CONTENT_SCRIPT_VERSION;

  const REJECT_KEYWORDS = ['不合适', '对不起', '抱歉', '不好意思', '很遗憾', '不匹配', '不太匹配', '但是'];
  const PRIVATE_DIGIT_START = '\uE031'.charCodeAt(0);
  const DESCRIPTION_STOP_TITLES = ['工作地址', '公司介绍', '工商信息', '职位发布者', '相似职位', '推荐职位'];
  const APP_PROMPT_LINES = ['去App', '前往App', '与BOSS随时沟通'];
  let observer = null;
  let jobDataObserver = null;
  let jobDataNotifyTimer = null;
  let lastRejected = false;
  let lastJobDataSignature = '';

  // ── 页面类型判断 ──
  const isOnChatPage = () => location.href.includes('/web/geek/chat');
  const isOnJobsPage = () => location.href.includes('/web/geek/jobs');
  const isOnJobDetailPage = () => location.href.includes('/job_detail/');

  // ── 文本清洗：BOSS 会用私有字体字符渲染数字，例如薪资里的 \uE031-\uE03A ──
  function decodeBossText(text) {
    return String(text || '')
      .replace(/[\uE031-\uE03A]/g, ch => String(ch.charCodeAt(0) - PRIVATE_DIGIT_START))
      .replace(/[\uE000-\uF8FF]/g, '');
  }

  function normalizeText(text, preserveLines = true) {
    let normalized = decodeBossText(text)
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t\f\v]+/g, ' ');

    if (preserveLines) {
      normalized = normalized
        .replace(/ *\n+ */g, '\n')
        .replace(/\n{3,}/g, '\n\n');
    } else {
      normalized = normalized.replace(/\s+/g, ' ');
    }

    return normalized.trim();
  }

  function getVisibleText(el, preserveLines = true) {
    if (!el) return '';
    return normalizeText(el.innerText || el.textContent || '', preserveLines);
  }

  // ── 第一个有非空文本的选择器结果 ──
  function getFirst(...selectors) {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) {
        const t = getVisibleText(el, false);
        if (t) return t;
      }
    }
    return '';
  }

  function getFirstIn(scope, ...selectors) {
    if (!scope || typeof scope.querySelector !== 'function') return '';
    for (const sel of selectors) {
      let el;
      try { el = scope.querySelector(sel); } catch (_) { continue; }
      if (el) {
        const t = getVisibleText(el, false);
        if (t) return t;
      }
    }
    return '';
  }

  const SALARY_PATTERN = /(?:\d+(?:\.\d+)?\s*(?:[-~—－]\s*\d+(?:\.\d+)?)?\s*[Kk](?:\s*·\s*\d+薪)?|\d+(?:\.\d+)?\s*[-~—－]\s*\d+(?:\.\d+)?\s*元\/天|面议)/;

  function splitTextLines(text) {
    return normalizeText(text)
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
  }

  function collapseExactRepeat(text) {
    const compact = text.replace(/\s/g, '');
    if (compact.length % 2 !== 0) return text;
    const half = compact.length / 2;
    return compact.slice(0, half) === compact.slice(half) ? compact.slice(0, half) : text;
  }

  function normalizeSalaryText(text) {
    const lines = splitTextLines(text);
    for (const line of lines) {
      const match = line.match(SALARY_PATTERN);
      if (match) return match[0].replace(/\s+/g, '');
    }

    const match = normalizeText(text, false).match(SALARY_PATTERN);
    return match ? match[0].replace(/\s+/g, '') : '';
  }

  function cleanJobTitleText(text, salary = '') {
    const lines = splitTextLines(text);
    for (const line of lines) {
      let candidate = line
        .replace(/收藏|立即沟通|继续沟通|开聊/g, '')
        .trim();
      const salaryMatch = candidate.match(SALARY_PATTERN);
      if (salaryMatch) candidate = candidate.replace(salaryMatch[0], '').trim();
      if (salary) candidate = candidate.replace(salary, '').trim();
      if (candidate && !SALARY_PATTERN.test(candidate)) return collapseExactRepeat(candidate);
    }
    return '';
  }

  function getFavoriteControls() {
    const controls = Array.from(document.querySelectorAll('a,button,[role="button"],span,div')).filter(isVisible);
    return controls.filter(el => /^收藏$/.test(getVisibleText(el, false)))
      .concat(controls.filter(el => /收藏/.test(getVisibleText(el, false))));
  }

  function getJobsPrimaryInfoNearFavorite() {
    if (!isOnJobsPage()) return {};

    let bestScope = null;
    let bestScore = -Infinity;
    for (const favorite of uniqueElements(getFavoriteControls())) {
      let scope = favorite;
      for (let i = 0; scope && scope !== document.body && i < 6; i += 1) {
        const text = getVisibleText(scope, false);
        if (text.includes('收藏') && SALARY_PATTERN.test(text) && text.length < 500) {
          const score =
            (/立即沟通|继续沟通|开聊/.test(text) ? 1000 : 0) +
            (/职位描述|岗位职责|任职要求/.test(text) ? 200 : 0) -
            text.length;
          if (score > bestScore) {
            bestScore = score;
            bestScope = scope;
          }
          break;
        }
        scope = scope.parentElement;
      }
    }

    const scope = bestScope;
    if (!scope) return {};

    const rawSalary = getFirstIn(scope, '.salary', '.salary-text', '[class*="salary"]') || getVisibleText(scope, false);
    const salary = normalizeSalaryText(rawSalary);
    const rawTitle = getFirstIn(scope, '.name h1', 'h1', '.job-title', '.name', '[class*="title"]') || getVisibleText(scope, false);
    const jobTitle = cleanJobTitleText(rawTitle, salary);
    return { jobTitle, salary };
  }

  // ── 获取 job_detail 页职位信息（避免多选择器重复提取）──
  function getJobDetailInfo() {
    const titleEl = document.querySelector(
      '.job-banner .info-primary h1, .job-primary .info-primary h1, .job-banner h1, .job-primary h1'
    );
    const rawTitle = titleEl ? getVisibleText(titleEl, false) : '';

    const salaryEl = document.querySelector(
      '.job-banner .info-primary .salary, .job-primary .info-primary .salary, .job-primary .salary, .job-banner .salary, .salary-text'
    );
    const salary = salaryEl ? (normalizeSalaryText(getVisibleText(salaryEl, false)) || getVisibleText(salaryEl, false)) : '';

    const jobTitle = cleanJobTitleText(rawTitle, salary) || rawTitle;

    const city = getFirst(
      '.job-banner .info-primary .city',
      '.job-primary .info-primary .city',
      '.job-primary .city',
      '.job-banner .city',
      '.job-primary .job-info .text-city',
      '.job-banner .job-info .text-city'
    );

    // Experience, education, district from tag list
    const tagEls = Array.from(document.querySelectorAll(
      '.job-banner .info-primary p .job-tag, .job-primary .info-primary p .job-tag, ' +
      '.job-primary .tag-list li, .info-primary .tag, .job-primary p .tag'
    ));
    const tags = tagEls.map(el => getVisibleText(el, false)).filter(t => t && t.length < 30);

    const experience = tags.find(t => /经验|应届/.test(t)) || '';
    const education = tags.find(t => /学历|本科|硕士|博士|大专|不限学历/.test(t)) || '';
    const workLocation = tags.find(t =>
      t !== experience && t !== education && !SALARY_PATTERN.test(t) && t.length < 20
    ) || '';

    return {
      jobTitle,
      salary,
      city,
      hrName: getFirst('.name-text') || 'HR',
      company: getFirst(
        '.job-detail-company .name',
        '.job-banner .company-name',
        '.company-info .name',
        '.job-company-box .name'
      ),
      experience,
      education,
      workLocation,
    };
  }

  // ── 获取职位基本信息（兼容 chat 页和 jobs 页）──
  function getJobInfo() {
    if (isOnJobDetailPage()) return getJobDetailInfo();

    const jobsPrimaryInfo = getJobsPrimaryInfoNearFavorite();
    const rawSalary = jobsPrimaryInfo.salary || getFirst(
      '.chat-position-content .salary',
      '.job-banner .salary',
      '.job-primary .salary',
      '.salary-text',
      '.salary'
    );
    const salary = normalizeSalaryText(rawSalary) || rawSalary;
    const rawJobTitle = jobsPrimaryInfo.jobTitle || getFirst(
        '.position-name',                // chat 页
        '.job-primary-box .name',        // jobs 页
        '.job-title'
    );

    // Experience / education tags for jobs page
    let experience = '', education = '', workLocation = '';
    if (isOnJobsPage()) {
      const tagEls = Array.from(document.querySelectorAll(
        '.job-primary-box .tag-list li, .job-info-box .tag-list li, ' +
        '.primary-wrapper .tag-list li, .job-card-body .tag-list li'
      ));
      const tags = tagEls.map(el => getVisibleText(el, false)).filter(t => t && t.length < 30);
      experience = tags.find(t => /经验|应届/.test(t)) || '';
      education = tags.find(t => /学历|本科|硕士|博士|大专|不限学历/.test(t)) || '';
    }

    return {
      jobTitle: cleanJobTitleText(rawJobTitle, salary) || rawJobTitle,
      salary,
      city: getFirst(
        '.chat-position-content .city',
        '.job-banner .job-info .text-city',
        '.job-primary .job-info .text-city',
        '.job-primary-box .city',
        '.city-district',
        '.job-info-tag .district'
      ),
      hrName: getFirst('.name-text') || 'HR',
      company: getFirst(
        '.chat-conversation .base-info span:not(.name-text):not(.base-title)',
        '.job-detail-company .name',
        '.job-banner .company-name',
        '.company-info .name',
        '.job-company-box .name'
      ),
      experience,
      education,
      workLocation,
    };
  }

  function isRecruiterNameLine(line) {
    const compact = line.replace(/\s/g, '');
    return /^[\u4e00-\u9fa5A-Za-z]{1,12}(先生|女士)$/.test(compact);
  }

  function isActiveStatusLine(line) {
    const compact = line.replace(/\s/g, '');
    return /^(刚刚活跃|今日活跃|本周活跃|本月活跃|\d+(秒|分钟|小时|天)前活跃|在线)$/.test(compact);
  }

  function isAppPromptLine(line) {
    const compact = line.replace(/\s/g, '');
    return APP_PROMPT_LINES.some(text => compact === text || compact.includes(text));
  }

  function isRecruiterRoleLine(line) {
    const compact = line.replace(/\s/g, '');
    if (compact === '·' || compact === 'HR' || compact === 'BOSS') return true;
    if (/[，。；:：]/.test(line)) return false;
    return compact.length <= 28 && /(猎头顾问|招聘专员|招聘经理|人事|HR)$/.test(compact);
  }

  function shouldStopDescriptionAtLine(line) {
    const compact = line.replace(/\s/g, '');
    return DESCRIPTION_STOP_TITLES.some(title => compact === title || compact.startsWith(title)) ||
      isRecruiterNameLine(line) ||
      isActiveStatusLine(line) ||
      isAppPromptLine(line) ||
      isRecruiterRoleLine(line);
  }

  function isDescriptionNoiseLine(line) {
    return isActiveStatusLine(line) || isAppPromptLine(line) || isRecruiterRoleLine(line);
  }

  function cleanDescriptionText(text) {
    let cleaned = normalizeText(text);
    if (!cleaned) return '';

    const titleIndex = cleaned.indexOf('职位描述');
    if (titleIndex >= 0) cleaned = cleaned.slice(titleIndex + '职位描述'.length);

    const lines = cleaned
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .filter(line => !['职位描述', '展开', '收起', '查看更多', '查看更多信息'].includes(line));

    const firstBodyLine = lines.findIndex(line =>
      /(职责|任职|岗位|工作内容|职位要求|岗位要求|工作职责|工作要求|负责)/.test(line) ||
      (line.length > 12 && /[，。；:：]/.test(line))
    );
    const withoutLeadingTags = firstBodyLine > 0 && lines
      .slice(0, firstBodyLine)
      .every(line => line.length <= 12 && !/[，。；:：]/.test(line))
      ? lines.slice(firstBodyLine)
      : lines;

    const result = [];
    const seen = new Set();
    for (const line of withoutLeadingTags) {
      const compact = line.replace(/\s/g, '');
      if (result.length && shouldStopDescriptionAtLine(line)) {
        break;
      }
      if (isDescriptionNoiseLine(line)) continue;
      if (seen.has(compact)) continue;
      seen.add(compact);
      result.push(line);
    }

    return result.join('\n').trim();
  }

  function isLikelyDescription(text) {
    if (text.length <= 30) return false;
    if (/(职责|任职|岗位|工作内容|职位|要求|经验|能力|负责|产品|开发|运营|设计)/.test(text)) return true;
    if (/(responsibilities|requirements|qualifications|experience|skills|duties|position|role)/i.test(text)) return true;
    // 多行长文本（英文岗位介绍等）也视为有效描述
    return text.length > 100 && text.split('\n').filter(Boolean).length >= 3;
  }

  function scoreDescription(text) {
    let score = text.length;
    if (/职责|工作职责|岗位职责|工作内容/.test(text)) score += 300;
    if (/任职|任职资格|职位要求|岗位要求/.test(text)) score += 300;
    if (/工作地址|点击查看地图|与BOSS随时沟通|前往App|去App/.test(text)) score -= 800;
    return score;
  }

  function getDescriptionByHeading() {
    const HEADING_PATTERN = /^(职位描述|job description|about (the )?(role|job|position)|responsibilities|job responsibilities)$/i;
    const headings = Array.from(document.querySelectorAll('h1,h2,h3,h4,div,span'))
      .filter(el => HEADING_PATTERN.test(getVisibleText(el, false).trim()));

    const candidates = [];
    headings.forEach(heading => {
      const section = heading.closest('.job-detail-section, .job-sec, .job-detail-box, .detail-content, .job-detail, section');
      if (section) candidates.push(cleanDescriptionText(getVisibleText(section)));

      const parts = [];
      let node = heading.nextElementSibling;
      let guard = 0;
      while (node && guard < 10) {
        const text = getVisibleText(node);
        const firstLine = text.split('\n')[0]?.replace(/\s/g, '') || '';
        if (DESCRIPTION_STOP_TITLES.some(title => firstLine === title || firstLine.startsWith(title))) break;
        if (text) parts.push(text);
        node = node.nextElementSibling;
        guard += 1;
      }
      candidates.push(cleanDescriptionText(parts.join('\n')));
    });

    return candidates
      .filter(isLikelyDescription)
      .sort((a, b) => scoreDescription(b) - scoreDescription(a))[0] || '';
  }

  function findImmediateChatTrigger() {
    const controls = Array.from(document.querySelectorAll('a,button,[role="button"]')).filter(isVisible);
    return controls.find(el => {
      const text = getVisibleText(el, false);
      return /^(立即沟通|继续沟通|开聊)$/.test(text);
    }) || controls.find(el => /立即沟通/.test(getVisibleText(el, false))) || null;
  }

  function openChatFromPage() {
    const trigger = findImmediateChatTrigger();
    if (!trigger) return { opened: false, reason: 'no-trigger' };
    const clicked = dispatchNativeClick(trigger);
    return {
      opened: clicked,
      targetText: getVisibleText(trigger, false).slice(0, 80),
      targetTag: trigger.tagName.toLowerCase(),
      targetClass: String(trigger.className || '').slice(0, 80),
    };
  }

  function getPageType() {
    if (isOnChatPage()) return 'chat';
    if (isOnJobsPage()) return 'jobs';
    if (isOnJobDetailPage()) return 'job_detail';
    return 'unknown';
  }

  function isVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
  }

  function uniqueElements(elements) {
    return elements.filter((el, index) => el && elements.indexOf(el) === index);
  }

  function getActionTarget(el) {
    return el.closest('a,button,[role="button"],[onclick]') || el;
  }

  function toAbsoluteUrl(url) {
    if (!url || !url.includes('/job_detail/')) return '';
    try {
      return new URL(url, location.origin).href;
    } catch (_) {
      return '';
    }
  }

  function getJobDetailUrlFromText(text) {
    const match = String(text || '').match(/(?:https?:\/\/www\.zhipin\.com)?\/job_detail\/[^"'<>\s\\]+/);
    return match ? toAbsoluteUrl(match[0]) : '';
  }

  function findJobDetailUrl() {
    const scopes = [
      ...Array.from(document.querySelectorAll('.chat-position-content, .chat-job-info, .chat-conversation .position-info, .position-card, .job-info-card, .position-info')),
      document,
    ];

    for (const scope of scopes) {
      const link = scope.querySelector?.('a[href*="/job_detail/"]');
      const href = toAbsoluteUrl(link?.getAttribute('href') || '');
      if (href) return href;

      const elements = Array.from(scope.querySelectorAll?.('*') || []);
      for (const el of elements) {
        for (const attr of el.attributes || []) {
          const url = getJobDetailUrlFromText(attr.value);
          if (url) return url;
        }
      }
    }

    return getJobDetailUrlFromText(document.documentElement.innerHTML);
  }

  function dispatchNativeClick(el) {
    if (!el || !isVisible(el)) return false;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const beforeUrl = location.href;

    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: window.screenX + x,
      screenY: window.screenY + y,
      button: 0,
    };

    try { el.focus?.(); } catch (_) {}

    ['pointerover', 'mouseover', 'mousemove', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
      .forEach(type => {
        const EventCtor = type.startsWith('pointer') && window.PointerEvent ? PointerEvent : MouseEvent;
        const eventOptions = type.includes('down')
          ? { ...base, buttons: 1 }
          : { ...base, buttons: 0 };
        el.dispatchEvent(new EventCtor(type, eventOptions));
      });

    if (location.href === beforeUrl) {
      try { el.click?.(); } catch (_) {}
    }

    return true;
  }

  function getJobDetailTriggers() {
    const textMatcher = /查看职位|职位详情|岗位详情|查看详情|查看岗位/;
    const primarySelectors = [
      '.chat-position-content .position-name',
      '.chat-position-content .salary',
      '.chat-position-content [class*="position"]',
      '.chat-position-content [class*="salary"]',
      '.chat-position-content',
      '.chat-job-info .position-name',
      '.chat-job-info .salary',
      '.chat-job-info',
      '.position-name',
      '.position-info',
    ];
    const containerSelectors = [
      '.chat-position-content',
      '.chat-job-info',
      '.chat-conversation .position-info',
      '.position-card',
      '.job-info-card',
      '.position-info',
    ];
    const candidates = [];

    primarySelectors.forEach(sel => {
      candidates.push(...Array.from(document.querySelectorAll(sel)).filter(isVisible).map(getActionTarget));
    });

    const visibleTextControls = Array.from(document.querySelectorAll('a,button,[role="button"],[onclick],span,div'))
      .filter(isVisible)
      .filter(el => textMatcher.test(getVisibleText(el, false)))
      .map(getActionTarget);
    candidates.push(...visibleTextControls);

    for (const sel of containerSelectors) {
      const containers = Array.from(document.querySelectorAll(sel)).filter(isVisible);
      for (const container of containers) {
        const clickable = Array.from(container.querySelectorAll('a,button,[role="button"],[onclick]')).filter(isVisible).find(el => {
          const href = el.getAttribute('href') || '';
          const text = getVisibleText(el, false);
          return href.includes('/job_detail/') || textMatcher.test(text);
        });
        if (clickable) candidates.push(getActionTarget(clickable));

        const containerText = getVisibleText(container, false);
        const hrefLink = container.querySelector('a[href*="/job_detail/"]');
        if (hrefLink) candidates.push(getActionTarget(hrefLink));
        if (textMatcher.test(containerText) || hrefLink) candidates.push(container);
      }
    }

    const globalControls = Array.from(document.querySelectorAll('a,button,[role="button"],[onclick]')).filter(isVisible);
    candidates.push(...globalControls.filter(el => {
        const href = el.getAttribute('href') || '';
        const text = getVisibleText(el, false);
        return href.includes('/job_detail/') || textMatcher.test(text);
    }).map(getActionTarget));

    return uniqueElements(candidates).filter(isVisible);
  }

  function findJobDetailTrigger() {
    return getJobDetailTriggers()[0] || null;
  }

  function openJobDetailFromPage() {
    const jobDetailUrl = findJobDetailUrl();
    if (jobDetailUrl) {
      window.open(jobDetailUrl, '_blank');
      return { opened: true, method: 'native-job-detail-url', targetUrl: jobDetailUrl };
    }

    const triggers = getJobDetailTriggers();
    const trigger = triggers[0];
    if (!trigger) return { opened: false, reason: 'no-trigger' };

    // Prefer direct URL navigation to avoid double-open from synthetic click + el.click()
    const triggerHref = toAbsoluteUrl(trigger.getAttribute?.('href') || '');
    if (triggerHref) {
      window.open(triggerHref, '_blank');
      return { opened: true, method: 'trigger-href', targetUrl: triggerHref };
    }

    const clicked = dispatchNativeClick(trigger);
    return {
      opened: clicked,
      targetText: getVisibleText(trigger, false).slice(0, 80),
      targetTag: trigger.tagName.toLowerCase(),
      targetClass: String(trigger.className || '').slice(0, 80),
      triggerCount: triggers.length,
    };
  }

  // ── 提取职位描述正文（兼容 chat 页和 jobs 页，多选择器兜底）──
  function getJobDescription() {
    const selectors = [
      '.job-sec-text',                    // jobs 页主体（最常见）
      '.job-detail-section .job-sec-text',
      '.job-detail-box .detail-box',
      '.job-detail-box',
      '.detail-content',
      '.job-qualifications',
      '.job-description',
      '.chat-job-info .job-detail',       // chat 页右侧详情
      '.position-info .desc',
    ];
    const candidates = [];
    for (const sel of selectors) {
      document.querySelectorAll(sel).forEach(el => {
        const text = cleanDescriptionText(getVisibleText(el));
        if (isLikelyDescription(text)) candidates.push(text);
      });
    }

    const headingText = getDescriptionByHeading();
    if (headingText) candidates.push(headingText);

    return candidates
      .sort((a, b) => scoreDescription(b) - scoreDescription(a))[0] || '';
  }

  function buildJobDataResponse() {
    const pageType = getPageType();
    const needsJobDetail = pageType === 'chat';
    const description = needsJobDetail ? '' : getJobDescription();
    const chatJobDetailUrl = needsJobDetail ? (findJobDetailUrl() || '') : '';
    return {
      jobInfo: getJobInfo(),
      description,
      pageType,
      needsJobDetail,
      jobDetailUrl: isOnJobDetailPage() ? location.href : chatJobDetailUrl,
      canOpenJobDetail: needsJobDetail ? Boolean(chatJobDetailUrl || findJobDetailTrigger()) : false,
      canOpenChat: pageType !== 'chat' ? Boolean(findImmediateChatTrigger()) : false,
    };
  }

  function getJobDataSignature(data) {
    const { jobInfo, description, pageType } = data;
    return [
      pageType,
      jobInfo.jobTitle,
      jobInfo.salary,
      jobInfo.city,
      jobInfo.company,
      description.slice(0, 500),
    ].join('|');
  }

  function notifyJobDataChanged() {
    if (!isOnJobsPage() && !isOnJobDetailPage()) return;

    const data = buildJobDataResponse();
    const signature = getJobDataSignature(data);
    if (signature === lastJobDataSignature) return;

    lastJobDataSignature = signature;
    chrome.runtime.sendMessage({ type: 'JOB_DATA_CHANGED', pageType: data.pageType }).catch(() => {});
  }

  function scheduleJobDataChanged() {
    if (jobDataNotifyTimer) clearTimeout(jobDataNotifyTimer);
    jobDataNotifyTimer = setTimeout(() => {
      jobDataNotifyTimer = null;
      notifyJobDataChanged();
    }, 500);
  }

  function startJobDataObserver() {
    jobDataObserver?.disconnect();
    if (jobDataNotifyTimer) clearTimeout(jobDataNotifyTimer);
    jobDataNotifyTimer = null;
    lastJobDataSignature = '';

    if (!isOnJobsPage() && !isOnJobDetailPage()) return;

    const root = document.body || document.documentElement;
    if (!root) {
      setTimeout(startJobDataObserver, 500);
      return;
    }

    jobDataObserver = new MutationObserver(scheduleJobDataChanged);
    jobDataObserver.observe(root, { childList: true, subtree: true, characterData: true });
    scheduleJobDataChanged();
  }

  // 过滤掉的系统通知（竞争者、投递统计等无关信息）
  const NOISE_MSG_PATTERN = /共\d+人投递|你超过.*竞争者|投递进度|BOSS直聘系统消息/i;

  // 需要保留并作为 notice 显示的系统消息
  const RESUME_NOTICE_PATTERN = /附件简历|已发送给对方|已查看.*简历|简历.*查看|简历请求.*发送|对方已同意|对方已查看|简历已发送/i;

  // ── 获取完整双向聊天记录 ──
  function getFullChatHistory() {
    const messages = [];
    const items = Array.from(document.querySelectorAll(
      '.message-item, .chat-message, [class*="message-item"]'
    ));

    for (const item of items) {
      const cls = String(item.className || '');

      // 系统/通知类元素：只保留简历相关通知
      if (/system|notice|tip|hint|recall|withdraw/.test(cls)) {
        const text = getVisibleText(item, false);
        if (text && RESUME_NOTICE_PATTERN.test(text) && !NOISE_MSG_PATTERN.test(text)) {
          messages.push({ type: 'notice', text, time: '' });
        }
        continue;
      }

      // 自己发的消息：item-me / item-right / geek 等
      const isMe = /(item-me|item-self|item-right|\bme\b|\bself\b|\bright\b|mine|geek)/.test(cls);
      // 对方消息：item-friend / boss / item-left 等
      const isOther = /(item-friend|friend|boss|item-left|\bleft\b)/.test(cls);
      if (!isMe && !isOther) continue;

      const textEl = item.querySelector('.boss-msg-text, .chat-bubble-content, .message-text, .text, p');
      const text = textEl ? getVisibleText(textEl, false) : '';
      if (!text) continue;

      // 过滤竞争者/投递统计等噪音文本
      if (NOISE_MSG_PATTERN.test(text)) continue;

      // 简历相关通知文本作为 notice 类型
      if (RESUME_NOTICE_PATTERN.test(text)) {
        messages.push({ type: 'notice', text, time: '' });
        continue;
      }

      const timeEl = item.querySelector('.time, .message-time, [class*="time"]');
      const time = timeEl ? getVisibleText(timeEl, false) : '';

      messages.push({ type: isMe ? 'me' : 'other', text, time });
    }

    return messages;
  }

  // ── 填充聊天输入框 ──
  function fillChatInput(text) {
    const inputSelectors = [
      '.chat-input [contenteditable]',
      '.editor-inner',
      '.chat-editor [contenteditable]',
      '[contenteditable="true"]',
      'textarea.chat-input-inner',
      '.chat-send textarea',
    ];

    for (const sel of inputSelectors) {
      const el = document.querySelector(sel);
      if (!el || !isVisible(el)) continue;

      el.focus();
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        el.value = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        // contenteditable: set text and move cursor to end
        el.innerText = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      return true;
    }
    return false;
  }

  // ── 检查并填充待发话术（从 chat 页初始化时调用）──
  function checkAndFillPendingScript() {
    if (!isOnChatPage()) return;
    chrome.storage.local.get({ pendingScript: '' }, data => {
      if (!data.pendingScript) return;
      chrome.storage.local.set({ pendingScript: '' });
      const tryFill = (retries) => {
        if (fillChatInput(data.pendingScript)) return;
        if (retries > 0) setTimeout(() => tryFill(retries - 1), 600);
      };
      setTimeout(() => tryFill(6), 600);
    });
  }

  // ── 获取 HR 发送的所有消息文本 ──
  function getCounterpartyMessageItems() {
    const primarySelectors = [
      '.message-item.item-friend',
      '.message-item.friend',
      '.message-item.boss',
      '.chat-message.friend',
      '.chat-message.boss',
      '[class*="message"][class*="friend"]',
    ];
    const primaryItems = uniqueElements(primarySelectors.flatMap(sel => Array.from(document.querySelectorAll(sel))));
    if (primaryItems.length) return primaryItems;

    return Array.from(document.querySelectorAll('.message-item, .chat-message, [class*="message-item"]'))
      .filter(item => !/(item-me|item-self|\bme\b|\bself\b|mine)/.test(String(item.className || '')));
  }

  function getHRMessages() {
    const texts = [];
    getCounterpartyMessageItems().forEach(item => {
      const textEl = item.querySelector('.boss-msg-text, .chat-bubble-content, .message-text, .text, p');
      if (textEl) {
        texts.push(getVisibleText(textEl, false));
      } else {
        const clone = item.cloneNode(true);
        clone.querySelector('.time')?.remove();
        texts.push(normalizeText(clone.textContent, false));
      }
    });
    return texts;
  }

  // ── 检测拒绝关键词 ──
  function checkRejection() {
    const allText = getHRMessages().join('');
    return REJECT_KEYWORDS.some(kw => allText.includes(kw));
  }

  // ── 通知 Side Panel 拒绝状态变化 ──
  function notifyRejection(rejected) {
    if (rejected === lastRejected) return;
    lastRejected = rejected;
    chrome.runtime.sendMessage({ type: 'REJECTION_UPDATE', rejected }).catch(() => {});
  }

  // ── 监听聊天消息区域变化 ──
  function getChatMessageRoot() {
    return document.querySelector('.im-list, .chat-message-list, .message-list, .chat-conversation, [class*="message-list"]');
  }

  function notifyChatUpdated() {
    const messages = getFullChatHistory();
    chrome.runtime.sendMessage({ type: 'CHAT_UPDATED', messages }).catch(() => {});
  }

  function startMessageObserver() {
    observer?.disconnect();
    const imList = getChatMessageRoot();
    if (!imList) {
      setTimeout(startMessageObserver, 800);
      return;
    }
    observer = new MutationObserver(() => {
      notifyRejection(checkRejection());
      notifyChatUpdated();
    });
    observer.observe(imList, { childList: true, subtree: true, characterData: true });
    notifyRejection(checkRejection());
    notifyChatUpdated();
  }

  // ── 监听对话切换（左侧联系人列表点击）──
  function watchConversationSwitch() {
    const list = document.querySelector('.list-warp');
    if (!list) return;
    list.addEventListener('click', e => {
      if (!e.target.closest('li')) return;
      setTimeout(() => {
        lastRejected = false;
        chrome.runtime.sendMessage({ type: 'CONVERSATION_CHANGED' }).catch(() => {});
        startMessageObserver();
      }, 500);
    });
  }

  // ── 响应来自 Side Panel 的数据查询 ──
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type === 'GET_JOB_DATA' || message.type === 'GET_JOB_DATA_V2' || message.type === 'GET_JOB_DATA_V3') {
      sendResponse(buildJobDataResponse());
      return false;
    }

    if (message.type === 'OPEN_JOB_DETAIL' || message.type === 'OPEN_JOB_DETAIL_V2' || message.type === 'OPEN_JOB_DETAIL_V3') {
      sendResponse(openJobDetailFromPage());
      return false;
    }

    if (message.type === 'OPEN_CHAT' || message.type === 'OPEN_CHAT_V2' || message.type === 'OPEN_CHAT_V3') {
      sendResponse(openChatFromPage());
      return false;
    }

    if (message.type === 'GET_CHAT_HISTORY') {
      sendResponse({ messages: getFullChatHistory() });
      return false;
    }

    if (message.type === 'GET_USER_NAME') {
      const name = getFirst(
        '.nav-figure .user-name',
        '.nav-right .user-name',
        '.user-info .user-name',
        '.user-figure .name',
        '.geek-name',
        '.user-name'
      );
      sendResponse({ name });
      return false;
    }
  });

  // ── 初始化（仅 chat 页启动拒绝监听）──
  function initChat() {
    startMessageObserver();
    watchConversationSwitch();
    checkAndFillPendingScript();
  }

  function waitForChat() {
    if (!isOnChatPage()) return; // jobs 页不需要拒绝监听
    if (document.querySelector('.chat-conversation')) {
      initChat();
    } else {
      setTimeout(waitForChat, 800);
    }
  }

  // SPA 路由变化监听
  let lastUrl = location.href;
  new MutationObserver(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      chrome.runtime.sendMessage({ type: 'CONVERSATION_CHANGED' }).catch(() => {});
      setTimeout(waitForChat, 1000);
      setTimeout(startJobDataObserver, 1000);
      if (isOnChatPage()) {
        setTimeout(checkAndFillPendingScript, 1500);
      }
    }
  }).observe(document, { subtree: true, childList: true });

  waitForChat();
  startJobDataObserver();
})();
