// 招聘聚合服务 · 直接对接猎聘公开搜索接口（免登录，不起子进程）
// 启动：node server.js        （默认 8787，可用 PORT=8788 覆盖）
//
// 为什么不用本地 CLI：CLI 在独立进程里跑得很稳，但从本服务 spawn 出去时
// 会随机拿到非零退出码（实测 exit=5、stderr 为空），换成 execFile 同样复现。
// 改成本进程内直接发请求后，行为可观测、无子进程、也没有退出码这层噪音。
//
// 三条硬规矩：
// 1. 只有真的出了数据的来源才标 ok，未接入的如实报 not-configured。
// 2. 所有请求串行 + 最小间隔 1.5s，跟平台限速对齐（CLI 的限速是进程内的，
//    换到本服务同样如此，所以必须在这一层排队）。
// 3. 详情首次抓取落盘，之后再点读缓存，并必须显示抓取时间。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

// 默认端口就用 8788：这样无论从 cmd 双击、任务计划还是命令行起，都不用事先设 PORT。
// 页面里的 fetch 都是相对路径，跟着同一个端口走，不会错位。
const port = Number(process.env.PORT || 8788);
const pagePath = path.join(__dirname, 'job-workbench.html');
const CACHE_DIR = path.join(__dirname, '.cache', 'detail');

const SEARCH_URL = 'https://api-c.liepin.com/api/com.liepin.searchfront4c.pc-search-job';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 全国城市码表：341 地级市，四家字典交集，来源与验证过程见 city-codes.js 头部注释。
// 代码常量而非可配置项——城市码是逐条对过平台官方字典的证据，不开放给配置文件改。
const { CITY_CODES, AREA_51JOB, CITY_BOSS, CITY_ZHAOPIN, MO_AREA } = require('./city-codes');

// ---------- 平台适配常量：内置默认值 + 外部覆盖 ----------
// 平台改版（改类名、改接口路径、改风控文案）时，只改同目录的 selectors.json，
// 重启服务即生效，不必动这个文件。下面这份是兜底默认值，也是「配置项全集」的定义处。
// 覆盖规则：文件里有、类型对、非空才覆盖；文件缺失或 JSON 写坏都回落默认值，服务照常启动。
// 刻意不外部化的东西：详情接口的 URL 白名单、开放跳转的域名白名单、城市码。
// 前两个是安全边界（配置写错会变成任意 URL 抓取/跳转），城市码是逐条验证过的证据，留在代码里。
const SELECTOR_DEFAULTS = {
  liepin: {
    detailBodyTag: 'dd',
    detailBodyAttr: 'job-intro-content',
    goneWords: ['此页面似乎不存在', '我们找遍了所有地方'],
  },
  zhaopin: {
    detailBodyClass: 'describtion-card__content-wrap',
    detailLoginWall: '登录查看完整内容',
    listCard: '.job-card',
    listSkillTag: '.job-card__skill-tag',
    listTitle: '.job-card__title-clamp',
    listTitleAlt: '.job-card__title-main',
    listCompany: '.job-card__company-name',
    listLocation: '.job-card__location',
  },
  boss: {
    listApi: '/wapi/zpgeek/search/joblist.json',
    blockCodes: [31, 37],
    blockWords: ['环境存在异常', '访问频繁', '操作太频繁', '安全校验', '滑块', '验证'],
  },
  job51: {
    listApi: 'api/job/search-pc',
    pageSize: 30,
    maxPages: 3,
  },
  // 公司页解析：四个平台的公司页都是「标签 + 值」的纯文本排布（实测），
  // 所以不按 DOM 类名取，按标签文字切段，一套解析器覆盖四家。
  company: {
    registryLabels: [
      '企业全称', '企业名称', '公司全称', '公司名称', '成立时间', '注册资本', '实缴资本',
      '法人代表', '法定代表人', '注册地址', '公司地址', '注册地',
      '统一信用代码', '统一社会信用代码', '所属行业', '所在地',
      '登记机关', '营业期限', '企业类型', '经营状态', '经营范围', '参保人数',
    ],
    welfareWords: [
      '五险一金', '六险一金', '补充医疗保险', '年底双薪', '年终奖', '年终分红', '绩效奖金',
      '项目奖金', '全勤奖', '带薪年假', '带薪病假', '弹性工作', '弹性上班', '股票期权',
      '定期体检', '免费体检', '节日福利', '节日礼物', '生日福利', '团建', '团队聚餐', '员工旅游',
      '出国游', '餐补', '餐饮补贴', '加班补助', '加班费', '出差补贴', '交通补贴',
      '住宿补贴', '包吃', '包住', '提供住宿', '免费班车', '双休', '周末双休', '做五休二',
      '专业培训', '岗前培训', '导师一对一', '晋升空间', '岗位晋升', '每年多次调薪',
      '高温补贴', '工龄奖', '零食下午茶', '免费健身房', '年底旅游',
    ],
    welfareAnchors: ['我们提供的福利待遇', '公司福利', '福利待遇', '薪酬福利'],
    introHeads: ['公司介绍', '公司简介', '企业介绍', '企业简介', '简介'],
    introEnds: [
      '在招职位', '招聘职位', '公司地址', '公司相册', '企业文化', '人才发展',
      '工商信息', '公司福利', '职业发展', '查看全部', '查看更多', '请填写在线简历',
      '职位(', '职位（',
    ],
  },
  // 中国公共招聘网（人社部）：唯一能直取的官方招聘源。见下方 mo* 系列函数。
  mohrss: {
    baseUrl: 'http://job.mohrss.gov.cn',
    listPath: '/cjobs/jobinfolist/listJobinfolist',
    detailPath: '/cjobs/jobinfolist/cb21/showgw?id=',
    jdField: 'acb22a',
    jdContainer: 'gwms',
    maxPages: 3,
    // 国标行政区划码：全国 341 地级市 + 昆山/常熟/太仓/张家港/江苏等已验维度。
    // 取自 BOSS 官方字典的 regionCode，抽样真实请求验过；默认值与 selectors.json 保持一致。
    areaCodes: MO_AREA,
    // 学历码：与页面下拉、详情页「学历要求」交叉核对过（61=普通高中、41=中等专科）
    eduDict: {
      '11': '博士研究生', '14': '硕士研究生', '21': '大学本科', '31': '大学专科',
      '41': '中等专科', '44': '职业高中', '47': '技工学校', '61': '普通高中',
      '71': '初中', '81': '小学', '90': '其他',
    },
    // 工作性质码（acb239）：详情页显示「全职」，与码值 1 对上
    workTypeDict: { '1': '全职', '2': '兼职', '3': '实习', '4': '临时', '5': '小时工', '6': '均可' },
  },
};

const SELECTOR_PATH = process.env.SELECTORS_PATH || path.join(__dirname, 'selectors.json');

// 这三个值会被拼进正则和字符串查找，限制字符集，避免配置文件把奇怪的东西带进来
const SELECTOR_STRICT = new Set(['liepin.detailBodyTag', 'liepin.detailBodyAttr', 'zhaopin.detailBodyClass']);
const isIdent = v => typeof v === 'string' && /^[A-Za-z0-9_\- ]+$/.test(v)
  && v.trim() === v && !/\s{2,}/.test(v);

function loadSelectors() {
  const values = {};
  for (const [p, d] of Object.entries(SELECTOR_DEFAULTS)) values[p] = { ...d };

  if (!fs.existsSync(SELECTOR_PATH)) {
    console.log(`[选择器] 没找到 ${SELECTOR_PATH}，全部用内置默认值`);
    return { values, source: '内置默认值' };
  }

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(SELECTOR_PATH, 'utf8'));
  } catch (e) {
    console.error(`[选择器] ${SELECTOR_PATH} 解析失败（${e.message}），全部用内置默认值，服务照常启动`);
    return { values, source: '内置默认值（配置文件解析失败）' };
  }

  const applied = [], rejected = [], unknown = [];
  for (const [p, d] of Object.entries(SELECTOR_DEFAULTS)) {
    const patch = raw[p];
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) continue;
    for (const k of Object.keys(d)) {
      if (!(k in patch)) continue;
      const v = patch[k], dv = d[k];
      let good;
      if (Array.isArray(dv)) good = Array.isArray(v) && v.length > 0;
      else if (typeof dv === 'number') good = typeof v === 'number' && Number.isFinite(v) && v > 0;
      else if (dv && typeof dv === 'object') {
        // 字典型（地区码表、学历码表）：必须是纯对象，值只能是字符串或数字。
        // 不接受数组、空对象、嵌套对象 —— 这类配置写错了表现为「筛不出结果」，很难排查，宁可拒掉。
        good = !!v && typeof v === 'object' && !Array.isArray(v)
          && Object.keys(v).length > 0
          && Object.values(v).every(x => typeof x === 'string' || (typeof x === 'number' && Number.isFinite(x)));
      }
      else good = typeof v === 'string' && v !== '';
      if (good && SELECTOR_STRICT.has(`${p}.${k}`)) good = isIdent(v);
      if (good) { values[p][k] = v; applied.push(`${p}.${k}`); }
      else rejected.push(`${p}.${k}`);
    }
  }
  for (const p of Object.keys(raw)) {
    if (p.startsWith('_')) continue;
    if (!SELECTOR_DEFAULTS[p]) { unknown.push(p); continue; }
    const patch = raw[p];
    if (!patch || typeof patch !== 'object') continue;
    for (const k of Object.keys(patch)) {
      if (k.startsWith('_')) continue;
      if (!(k in SELECTOR_DEFAULTS[p])) unknown.push(`${p}.${k}`);
    }
  }

  console.log(`[选择器] 读取 ${SELECTOR_PATH}，覆盖 ${applied.length} 项${applied.length ? '：' + applied.join('、') : ''}`);
  if (rejected.length) console.log('[选择器] 已忽略（类型不符或字符集校验没过）：' + rejected.join('、'));
  if (unknown.length) console.log('[选择器] 未知键（多半拼错了）：' + unknown.join('、'));
  return { values, source: SELECTOR_PATH, applied, rejected, unknown };
}

const SEL_INFO = loadSelectors();
const SEL = SEL_INFO.values;

// ---------- 走浏览器登录态的三个平台 ----------
// 为什么不走接口：51job 的 search-pc 直接用 curl 拿是阿里云 WAF 的验证页；
// 智联 fe-api 在没有页面上下文的裸请求下返回 0 条；BOSS 的 joblist.json 能给出列表，
// 但 salaryDesc 已被服务端清空（49 个字段 dump 过，就是空串），薪资只在页面里用混淆字体画。
// 所以这三个必须在「你已经登录好的那个 Edge」的页面上下文里发请求，带着 cookie。
// 只用 Edge：端口 9444 专属，profile 在 outputs/.edge-debug，招聘站的登录态都在这个 profile 里。
// 为什么不用 9333/9334：9334 被 D:\桌宠\douyin-duty 的浏览器占着（抖音值守项目），
// 复用它会把招聘的登录态挂在别人的 profile 上，那个项目一重启就"登录掉了"。9333 同理有旧占用。
// 需要换端口时用环境变量 CDP_PORT。
const CDP_PORTS = [9444];
let cdpPort = Number(process.env.CDP_PORT) || 0;

async function cdpBase() {
  if (cdpPort) return `http://127.0.0.1:${cdpPort}`;
  for (const p of CDP_PORTS) {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) { cdpPort = p; return `http://127.0.0.1:${p}`; }
    } catch {}
  }
  throw new Error('连不上招聘专用 Edge（端口 9444 没开）—— 双击「启动Edge调试.cmd」，在里面把 前程无忧/BOSS/智联 各登录一次');
}


// 前程/BOSS/智联码表同猎聘码表，统一在 city-codes.js 里，来源见该文件头部。
// 三家平台改版导致某城码失效时，只改 city-codes.js 对应一项，重启即生效。

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function cdpPages() {
  const base = await cdpBase();
  const r = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(6000) });
  return (await r.json()).filter(t => t.type === 'page');
}

// 在指定标签页的页面上下文里跑一段 async JS，返回它的值
function cdpEval(wsUrl, expr, timeout = 45000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let done = false;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); try { ws.close(); } catch {} fn(v); };
    const timer = setTimeout(() => finish(reject, new Error('浏览器里执行超时（页面没响应）')), timeout);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({
        id: 1, method: 'Runtime.evaluate',
        params: { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true },
      }));
    });
    ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data);
      if (m.id !== 1) return;
      if (m.error) return finish(reject, new Error('CDP: ' + (m.error.message || '未知错误')));
      const r = m.result || {};
      if (r.exceptionDetails) {
        return finish(reject, new Error('页面脚本报错: ' + ((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text || '').slice(0, 200)));
      }
      finish(resolve, r.result ? r.result.value : null);
    });
    ws.addEventListener('error', () => finish(reject, new Error('连不上招聘专用浏览器（9444 没开）')));
  });
}

// 页面是不是真的加载完了。SPA 停在半路（或被 WAF 换成验证页）时，
// 在它里面 fetch 只会得到一句 "Failed to fetch"，看不出任何原因。
async function pageReady(wsUrl, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const st = await cdpEval(wsUrl, "document.readyState + '|' + location.href", 6000).catch(() => null);
    if (typeof st === 'string' && st.startsWith('complete|')) return true;
    await sleep(700);
  }
  return false;
}

// 找一个已登录、且已加载完的标签页；没有就新开一个停在该站首页
async function ensureTab(match, homeUrl) {
  const pages = await cdpPages();
  for (const t of pages) {
    const u = t.url || '';
    if (!u.startsWith('http') || !u.includes(match)) continue;
    if (await pageReady(t.webSocketDebuggerUrl, 5000)) { await wakeTab(t.webSocketDebuggerUrl); return t; }
  }
  const base = await cdpBase();
  const r = await fetch(`${base}/json/new?${encodeURIComponent(homeUrl)}`, { method: 'PUT', signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`新开标签页失败 HTTP ${r.status}`);
  const created = await r.json();
  for (let i = 0; i < 20; i++) {
    await sleep(600);
    const now = (await cdpPages()).find(t => t.id === created.id);
    if (!now || !(now.url || '').startsWith('http')) continue;
    if (await pageReady(now.webSocketDebuggerUrl, 5000)) { await wakeTab(now.webSocketDebuggerUrl); return now; }
  }
  throw new Error(`新开的标签页（${homeUrl}）20 秒内没加载完，多半被验证页/WAF 挡住了`);
}

// 后台标签会被 Edge 冻结：document.hidden 变 true 后，页面里的定时器、点击、网络请求全部挂起。
// 症状极有迷惑性 —— 请求不报错也不返回，我们旁听永远等不到 loadingFinished，
// 最后统一报「浏览器里执行超时（页面没响应）」，看着像站点挂了，其实只是那一页睡着了。
// 所以：任何标签页在用之前先解冻，再谈抓取。
async function wakeTab(wsUrl) {
  const s = cdpConnect(wsUrl);
  try {
    await s.ready;
    try { await s.call('Page.enable', {}, 6000); } catch {}
    try { await s.call('Page.setWebLifecycleState', { state: 'active' }, 6000); } catch {}
    try { await s.call('Emulation.setFocusEmulationEnabled', { enabled: true }, 6000); } catch {}
    await sleep(250);
  } catch {}
  finally { s.close(); }
}

// 「打开原平台」不能交给当前页面所在的浏览器决定 —— 预览面板、日常 Edge 都没有招聘站登录态，
// 点过去必然要重新登录。统一由服务在 .edge-debug 那个已登录实例里开标签页，并提到前台。
// 注意：这里要 bringToFront，和 wakeTab 不同 —— 抓取时绝不能抢焦点，用户主动点开才应该抢。
const OPEN_ALLOW = /^https?:\/\/([a-z0-9-]+\.)*(zhipin\.com|51job\.com|liepin\.com|zhaopin\.com|mohrss\.gov\.cn)\//i;

async function activateTab(wsUrl) {
  // 先把整个浏览器窗口从最小化里拉出来：只激活标签、窗口却最小化/被盖住时，用户还是看不到。
  // Browser.* 是浏览器级命令，得走 /json/version 的 webSocketDebuggerUrl，不能用页面级连接。
  try {
    const ver = await (await fetch(`${await cdpBase()}/json/version`, { signal: AbortSignal.timeout(5000) })).json();
    if (ver.webSocketDebuggerUrl) {
      const b = cdpConnect(ver.webSocketDebuggerUrl);
      try {
        await b.ready;
        const info = await b.call('Browser.getWindowForTarget', { targetId: wsUrl.split('/').pop() }, 5000).catch(() => null);
        if (info && info.windowId) {
          await b.call('Browser.setWindowBounds', { windowId: info.windowId, bounds: { windowState: 'normal' } }, 5000).catch(() => {});
          await b.call('Browser.setWindowBounds', { windowId: info.windowId, bounds: { focused: true } }, 5000).catch(() => {});
        }
      } catch {}
      finally { b.close(); }
    }
  } catch {}
  const s = cdpConnect(wsUrl);
  try {
    await s.ready;
    try { await s.call('Page.enable', {}, 6000); } catch {}
    try { await s.call('Page.bringToFront', {}, 6000); } catch {}
    try { await s.call('Page.setWebLifecycleState', { state: 'active' }, 6000); } catch {}
    try { await s.call('Emulation.setFocusEmulationEnabled', { enabled: true }, 6000); } catch {}
  } catch {}
  finally { s.close(); }
}

async function openInLoggedInBrowser(target) {
  const base = await cdpBase();
  const r = await fetch(`${base}/json/new?${encodeURIComponent(target)}`, {
    method: 'PUT', signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) throw new Error(`调试浏览器拒绝开标签页：HTTP ${r.status}`);
  const tab = await r.json();
  // 新标签默认落在后台：不提到前台它连渲染都不做，用户会以为没打开
  await activateTab(tab.webSocketDebuggerUrl).catch(() => {});
  return tab;
}

const SRC_LABEL = { liepin: '猎聘', '51job': '前程无忧', boss: 'BOSS直聘', zhaopin: '智联招聘' };

// 51job：两次踩坑后的最终做法 ——「先让页面自己搜一次，取到带 WAF 令牌的请求模板，再按页码回放」
//
// 坑 1：自己拼 URL 注入 fetch → 永久挂死（45 秒零响应）。但页面自己的请求是 200 / 139KB JSON。
//      差别在 URL 参数：页面带了 accountId、scene=7，以及 decode__1048 —— 阿里云 WAF 下发的动态令牌。
//      缺令牌时 WAF 不报错、直接不给响应；所以那个"超时"不是网速慢，是请求被静默丢弃。
// 坑 2：靠 URL 里的 pageNum 翻页无效（页面只认第一次，翻到第几页都一样）；滚列表也不触发加载。
//      正解是复制页面自己的完整参数、只改 pageNum/pageSize 重发 —— 实测 200、约 0.5 秒/页，
//      pageSize 放大到 30/50 都认，pageNum=2/3 返回的确实是不同岗位。
const JOB51_TTL = 5 * 60 * 1000;
let job51Tpl = { key: '', url: '', at: 0 };

async function job51Template(keyword, area, force = false) {
  const key = keyword + '|' + area;
  if (!force && job51Tpl.key === key && Date.now() - job51Tpl.at < JOB51_TTL) return job51Tpl.url;

  const tab = await ensureTab('we.51job.com', 'https://we.51job.com/pc/search');
  const s = cdpConnect(tab.webSocketDebuggerUrl);
  await s.ready;
  try {
    await s.call('Network.enable', {});
    try { await s.call('Page.enable', {}); } catch {}
    try { await s.call('Emulation.setFocusEmulationEnabled', { enabled: true }, 8000); } catch {}

    s.events.length = 0;
    const url = `https://we.51job.com/pc/search?jobArea=${encodeURIComponent(area)}`
      + `&keyword=${encodeURIComponent(keyword)}&searchType=2`;
    await s.call('Page.navigate', { url }, 15000);

    const sleepTick = ms => new Promise(r => { const t = setTimeout(() => { s.setWake(null); r(); }, ms); s.setWake(() => { clearTimeout(t); s.setWake(null); r(); }); });
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const done = new Set(s.events.filter(e => e.method === 'Network.loadingFinished').map(e => e.params.requestId));
      const hit = s.events.find(e => e.method === 'Network.requestWillBeSent'
        && (e.params.request || {}).url?.includes(JOB51_API) && done.has(e.params.requestId));
      if (hit) {
        job51Tpl = { key, url: hit.params.request.url, at: Date.now() };
        return job51Tpl.url;
      }
      await sleepTick(500);
    }
    throw new Error('没抓到页面自己发出的搜索请求：多半被 WAF 换成了验证页，请在调试浏览器里手动过一次验证后再点搜索');
  } finally {
    s.close();
  }
}

async function fetch51job(keyword, area, page) {
  let tpl = await job51Template(keyword, area);
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) tpl = await job51Template(keyword, area, true); // 令牌老了就换一份新鲜的
    const tab = await ensureTab('we.51job.com', 'https://we.51job.com/pc/search');
    const u = new URL(tpl);
    u.searchParams.set('pageNum', String(page));
    u.searchParams.set('pageSize', String(SEL.job51.pageSize));
    const expr = `(async()=>{
      try{
        const r=await fetch(${JSON.stringify(u.toString())},{credentials:'include'});
        const txt=await r.text();
        let j=null; try{ j=JSON.parse(txt) }catch(e){ return {error:'接口回了非 JSON，多半是验证页', status:r.status, head:txt.slice(0,120)} }
        const b=(j.resultbody&&j.resultbody.job)||{};
        return {total:b.totalCount||0, items:((b.items)||[]).map(x=>({
          id:String(x.jobId||''), name:x.jobName, salary:x.provideSalaryString, area:x.jobAreaString,
          company:x.fullCompanyName, edu:x.degreeString, year:x.workYearString,
          issued:x.issueDateString, href:x.jobHref, tags:x.jobTags||[],
          companyUrl:x.companyHref||'', companySize:x.companySizeString||'',
          companyType:x.companyTypeString||'', companyIndustry:x.companyIndustryType1Str||''}))};
      }catch(e){ return {error:'请求没回来：'+String(e)} }
    })()`;
    const out = await cdpEval(tab.webSocketDebuggerUrl, expr, 25000);
    if (!out || out.error) { lastErr = new Error((out && out.error) || '空返回'); continue; }
    if (!(out.items || []).length) { lastErr = new Error(`前程无忧这一页是空的（库里有 ${out.total || 0} 条）`); continue; }
    return out.items;
  }
  throw lastErr || new Error('前程无忧抓取失败');
}

// ---------- BOSS：不注入请求，改为「导航真实搜索页 + 旁听页面自己发的响应」 ----------
// 踩过的坑（不是猜的）：在页面上下文里 fetch('/wapi/zpgeek/.../joblist.json') 会拿到
// code=35「IP 地址存在异常行为」，连续几次后升级为 code=37「环境存在异常」，详情页直接断连。
// 根因是注入请求的指纹与页面自身请求不同。开源项目 boss-zhipin-scraper 的 issue #53
// 也是同一个结论，它的解法是：Page.navigate 到真搜索页 → Network 域旁听 → 只读
// Network.getResponseBody，全程零注入请求。本函数即照此实现。
// 另两点同样来自该项目：①后台标签页 document.hidden=true 会让 BOSS 的无限滚动停住，
// 必须先伪装可见；②风控码表会变（现为 {31,37}），须再用 message 关键字兜底。
// 以下四项的真实取值来自 selectors.json（默认值定义在文件顶部 SELECTOR_DEFAULTS），这里只是取别名
const JOB51_API = SEL.job51.listApi;
const BOSS_JOBLIST = SEL.boss.listApi;
const BOSS_BLOCK_CODES = new Set(SEL.boss.blockCodes);
const BOSS_BLOCK_WORDS = SEL.boss.blockWords;
const BOSS_VISIBLE_SCRIPT = "Object.defineProperty(document,'hidden',{get:()=>false});"
  + "Object.defineProperty(document,'visibilityState',{get:()=>'visible'});"
  + "Object.defineProperty(document,'webkitHidden',{get:()=>false});"
  + "Object.defineProperty(document,'webkitVisibilityState',{get:()=>'visible'});";

// 一次 CDP 会话：id 多路复用 + 事件缓冲，够本文件用的最小实现
function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();
  const events = [];
  let wake = null;

  const ready = new Promise((res, rej) => {
    ws.addEventListener('open', () => res());
    ws.addEventListener('error', () => rej(new Error('连不上招聘专用 Edge（9444 没开）—— 双击「启动Edge调试.cmd」')));
  });
  ws.addEventListener('message', ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id !== undefined && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id); clearTimeout(p.timer);
      if (m.error) p.rej(new Error('CDP: ' + (m.error.message || '未知错误')));
      else p.res(m.result || {});
      return;
    }
    if (m.method) { events.push(m); if (wake) wake(); }
  });

  const call = (method, params = {}, t = 20000) => new Promise((res, rej) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); rej(new Error('CDP 命令超时: ' + method)); }, t);
    pending.set(id, { res, rej, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });

  return { ready, call, events, close: () => { try { ws.close(); } catch {} }, setWake: f => { wake = f; } };
}

async function fetchBoss(keyword, cityCode, page) {
  const tab = await ensureTab('zhipin.com', 'https://www.zhipin.com/web/geek/jobs');
  const s = cdpConnect(tab.webSocketDebuggerUrl);
  await s.ready;
  try {
    await s.call('Network.enable', {});
    try { await s.call('Page.enable', {}); } catch {}
    try { await s.call('Page.addScriptToEvaluateOnNewDocument', { source: BOSS_VISIBLE_SCRIPT }); } catch {}
    try { await s.call('Emulation.setFocusEmulationEnabled', { enabled: true }, 8000); } catch {}

    s.events.length = 0;
    const url = `https://www.zhipin.com/web/geek/job?query=${encodeURIComponent(keyword)}&city=${cityCode}&page=${page}`;
    await s.call('Page.navigate', { url }, 15000);

    // 旁听：找出「页面自己发出的 joblist 请求」且已加载完成的那些
    const consumed = new Set();
    const pickCompleted = () => {
      const reqIds = new Set(), done = new Set();
      for (const e of s.events) {
        if (e.method === 'Network.requestWillBeSent' && (e.params.request || {}).url?.includes(BOSS_JOBLIST)) {
          reqIds.add(e.params.requestId);
        }
        if (e.method === 'Network.loadingFinished') done.add(e.params.requestId);
      }
      for (const rid of reqIds) if (done.has(rid) && !consumed.has(rid)) return rid;
      return null;
    };
    const sleepTick = ms => new Promise(r => { const t = setTimeout(() => { s.setWake(null); r(); }, ms); s.setWake(() => { clearTimeout(t); s.setWake(null); r(); }); });

    const deadline = Date.now() + 30000;
    let rid = null;
    while (Date.now() < deadline) {
      rid = pickCompleted();
      if (rid) break;
      await sleepTick(500);
    }
    if (!rid) {
      throw new Error('没抓到页面自己发出的搜索响应：多半被跳到了安全验证页，请在调试浏览器里手动过一次验证后再点搜索');
    }
    consumed.add(rid);

    const bodyRes = await s.call('Network.getResponseBody', { requestId: rid }, 10000);
    const text = bodyRes.base64Encoded ? Buffer.from(bodyRes.body || '', 'base64').toString('utf8') : (bodyRes.body || '');
    let j = null;
    try { j = JSON.parse(text); } catch { throw new Error('搜索响应不是 JSON，多半是验证页'); }

    if (j.code !== 0) {
      const msg = String(j.message || '');
      const blocked = BOSS_BLOCK_CODES.has(j.code) || BOSS_BLOCK_WORDS.some(w => msg.includes(w));
      throw new Error(blocked
        ? `BOSS 风控拦下（code=${j.code} ${msg}）—— 请在调试浏览器里打开 www.zhipin.com 手动过一次验证，别再反复点搜索`
        : `BOSS 返回 code=${j.code} ${msg}`);
    }

    const l = (j.zpData && j.zpData.jobList) || [];
    if (!l.length) throw new Error('BOSS 这次给的是空列表（可能登录态失效或该城市无结果）');

    // BOSS 的 joblist 响应只有 brandName，不含公司 ID；但搜索页每张卡片上都有公司主页链接
    // （/gongsi/<id>.html 或完整域名）。这里不注入任何请求，直接读当前页 DOM，按公司名建映射。
    // 为什么按名字对而不是按顺序：接口顺序与 DOM 顺序没有保证。
    let coMap = {};
    try {
      const mapExpr = `(()=>{const m={};document.querySelectorAll('a[href*="/gongsi/"]').forEach(a=>{
        const h=a.getAttribute('href')||'';if(!/\\/gongsi\\/[A-Za-z0-9~]+/.test(h))return;
        const n=(a.innerText||'').trim();if(n&&!m[n])m[n]=h.startsWith('http')?h:('https://www.zhipin.com'+h);
      });return JSON.stringify(m)})()`;
      const rr = await s.call('Runtime.evaluate', { expression: mapExpr, returnByValue: true, awaitPromise: true }, 8000);
      if (rr && rr.result && typeof rr.result.value === 'string') coMap = JSON.parse(rr.result.value) || {};
    } catch {}

    // salaryDesc 仍是空串（平台改成混淆字体重绘，接口侧已清空），故薪资留空由前端标「薪资未标」
    return l.map(x => {
      const bn = x.brandName || '';
      return {
        id: x.encryptJobId, name: x.jobName, salary: x.salaryDesc,
        area: (x.cityName || '') + (x.areaDistrict ? '·' + x.areaDistrict : ''),
        company: bn, edu: x.jobDegree, year: x.jobExperience, issued: '',
        href: 'https://www.zhipin.com/job_detail/' + x.encryptJobId + '.html',
        tags: ((x.skills || []).concat(x.welfareList || [])).slice(0, 10),
        // 公司页靠 DOM 映射；规模/行业若接口带了就直接用，不带就留空，以公司页解析为准
        companyUrl: coMap[bn] || '',
        companySize: x.brandScaleName || '',
        companyIndustry: x.brandIndustry || '',
        companyType: x.brandStageName || '',
      };
    });
  } finally {
    s.close();
  }
}

// 智联：改版后走 DOM。旧接口 fe-api.zhaopin.com/c/i/sou 现在无论从哪个页面发都只回
// numFound=999999 + 空列表（实测），而 sou.zhaopin.com 会 302 到 www.zhaopin.com/jobs/。
// 新版岗位卡是服务端渲染进 HTML 的（页面全程没发过岗位列表请求，旁听过），
// 所以只能读 DOM：.job-card / __title-clamp / __company-name / __location / __skill-tag。
// 薪资被 .job-card__salary-mask 盖住（跟 BOSS 同一套打法），拿不到就留空。
async function fetchZhaopin(keyword, cityId, page) {
  const tab = await ensureTab('zhaopin.com/jobs', 'https://www.zhaopin.com/jobs/');
  const ws = tab.webSocketDebuggerUrl;
  const target = `https://www.zhaopin.com/jobs/?kw=${encodeURIComponent(keyword)}&jl=${cityId}&p=${page}`;

  const cur = await cdpEval(ws, 'location.href', 8000).catch(() => '');
  // 必须同时比对关键词、城市、页码：只比关键词的话，换个城市会直接读到上一次的旧页面（实测过）
  const sameQuery = cur
    && cur.includes('kw=' + encodeURIComponent(keyword))
    && cur.includes('jl=' + cityId)
    && cur.includes('p=' + page);
  if (!sameQuery) {
    // 记一下旧首图的编号：新结果渲染好后这个编号一定变，用它判断"真的换了"
    const sigExpr = `(()=>{const c=document.querySelector(${JSON.stringify(SEL.zhaopin.listCard)});`
      + "const v=c&&c.__vue__;const j=v&&v.$props&&v.$props.job;return (j&&String(j.number))||''})()";
    const sigBefore = await cdpEval(ws, sigExpr, 6000).catch(() => '');

    await cdpEval(ws, `location.href=${JSON.stringify(target)};void 0`, 8000).catch(() => {});
    // 等地址换成这次的条件 + 首图编号变了，避免读上一次的旧 DOM
    const urlDeadline = Date.now() + 15000;
    while (Date.now() < urlDeadline) {
      await sleep(600);
      const now = await cdpEval(ws, 'location.href', 6000).catch(() => '');
      if (!now || !now.includes('kw=' + encodeURIComponent(keyword)) || !now.includes('jl=' + cityId)) continue;
      const sigNow = await cdpEval(ws, sigExpr, 6000).catch(() => '');
      if (sigNow && sigNow !== sigBefore) break;
    }
  }

  // 等卡片渲染出来（SPA 首屏要一会儿）
  const deadline = Date.now() + 25000;
  let n = 0;
  while (Date.now() < deadline) {
    n = await cdpEval(ws, `document.querySelectorAll(${JSON.stringify(SEL.zhaopin.listCard)}).length`, 8000).catch(() => 0);
    if (n > 0) break;
    await sleep(800);
  }
  if (!n) throw new Error('智联搜索页没渲染出岗位卡（可能被要求登录或该城市无结果）');

  // 智联是 Vue 应用，岗位卡上挂了 __vue__，$props.job 里有标题/薪资/岗位编号/详情链接等完整字段。
  // 读 DOM 不可靠：卡片里标题是空的 vue-clamp，链接只有公司页，没有岗位详情链接。
  // 下面用到的选择器全部取自 selectors.json 的 zhaopin 段，平台改版改那里即可。
  const Z = SEL.zhaopin;
  const expr = `(()=>{
    const cards=[...document.querySelectorAll(${JSON.stringify(Z.listCard)})];
    return cards.map((c,i)=>{
      const v=c.__vue__;
      const j=v&&v.$props&&v.$props.job;
      const g=k=>(j&&j[k]!=null)?j[k]:'';
      if(j&&g('number')){
        const tags=(j.jobSkillTags||[]).map(t=>typeof t==='string'?t:((t&&(t.name||t.tagName||t.tag))||'')).filter(Boolean);
        const where=[g('workCity'),g('cityDistrict')].filter(Boolean).join('·');
        const num=String(g('number'));
        return {
          id:num,
          name:String(g('name')),
          salary:String(g('salary60')||g('salaryReal')||''),
          company:String(g('companyName')),
          area:where,
          edu:String(g('education')),
          year:String(g('workingExp')),
          issued:String(g('publishTime')).slice(0,10),
          href:String(g('positionURL'))||('https://www.zhaopin.com/jobdetail/'+num+'.htm'),
          // 智联卡片 job 有 126 个字段，公司页地址实测两种写法都带：
          // companyNumber=CZ…（本条岗位所属公司）优先，companyUrl=company.zhaopin.com/CC…（公司根）兜底
          companyUrl: g('companyNumber')
            ? ('https://www.zhaopin.com/companydetail/' + g('companyNumber') + '.htm')
            : String(g('companyUrl') || ''),
          companySize: String(g('companySize') || ''),
          companyIndustry: String(g('companyIndustry') || ''),
          tags:tags.slice(0,10)
        };
      }
      // 兜底：Vue 实例拿不到时退回老 DOM 解析
      const q=(e,s)=>{const x=e.querySelector(s);return x?((x.innerText||'').trim()):''};
      const tg=[...c.querySelectorAll(${JSON.stringify(Z.listSkillTag)})].map(x=>(x.innerText||'').trim()).filter(Boolean);
      const name=q(c,${JSON.stringify(Z.listTitle)})||q(c,${JSON.stringify(Z.listTitleAlt)});
      return {
        id:'zp-'+i,
        name, salary:'', company:q(c,${JSON.stringify(Z.listCompany)}),
        area:q(c,${JSON.stringify(Z.listLocation)}).replace(/\\s+/g,' '),
        edu:tg.find(t=>/^(初中|高中|中专|大专|本科|硕士|博士|MBA|EMBA|学历不限)$/.test(t))||'',
        year:tg.find(t=>/(\\d+(-\\d+)?年|经验不限|应届|在校)/.test(t))||'',
        issued:'', href:location.href,
        tags:tg.slice(0,10)
      };
    });
  })()`;
  const items = await cdpEval(ws, expr);
  if (!Array.isArray(items) || !items.length) throw new Error('智联岗位卡解析出来是空的');
  return items;
}

// ---------- 在线版：用朋友粘贴的 cookie 纯 HTTP 直连（不依赖本机浏览器） ----------
// 实测（2026-12-11）：BOSS / 智联 只带 cookie + 常规请求头就能拿到数据；
// 前程无忧即使带 cookie 仍是阿里云 WAF 加密壳，纯服务端解不开，故在线版不做它。
// cookie 只来自本次请求体，不落盘、不进日志、不进分享链接。
const DIRECT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

async function fetchBossDirect(keyword, cityCode, cookieStr) {
  const url = `https://www.zhipin.com/wapi/zpgeek/search/joblist.json?scene=1&query=${encodeURIComponent(keyword)}`
    + `&city=${encodeURIComponent(cityCode)}&page=1&pageSize=30`;
  const r = await fetch(url, {
    headers: { Cookie: cookieStr, 'User-Agent': DIRECT_UA, Referer: 'https://www.zhipin.com/web/geek/job', Accept: 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { throw new Error('BOSS 返回的不是 JSON，可能 cookie 失效或触发验证页'); }
  const blocked = BOSS_BLOCK_CODES.has(j.code) || BOSS_BLOCK_WORDS.some(w => String(j.message || '').includes(w));
  if (j.code !== 0 || blocked) {
    throw new Error(`BOSS 触发风控（code=${j.code} ${String(j.message || '').slice(0, 30)}）——BOSS 对云端机房 IP 校验很严，在线版大多用不了，请用本机版工作台或点「打开平台」自己搜`);
  }
  const l = (j.zpData && j.zpData.jobList) || [];
  if (!l.length) return [];
  return l.map(x => ({
    id: x.encryptJobId, name: x.jobName, salary: x.salaryDesc,
    area: (x.cityName || '') + (x.areaDistrict ? '·' + x.areaDistrict : ''),
    company: x.brandName || '', edu: x.jobDegree, year: x.jobExperience, issued: '',
    href: 'https://www.zhipin.com/job_detail/' + x.encryptJobId + '.html',
    tags: ((x.skills || []).concat(x.welfareList || [])).slice(0, 10),
    companySize: x.brandScaleName || '', companyIndustry: x.brandIndustry || '', companyType: x.brandStageName || '',
  }));
}

// 智联新版岗位卡是 SSR HTML（实测没有 __NEXT_DATA__，卡片直接渲染在 .job-card 里）。
// 按卡片切块 → 正则取标题/链接/公司/地点/标签，字段来源与 DOM 版一致。
async function fetchZhaopinDirect(keyword, cityId, cookieStr) {
  const url = `https://www.zhaopin.com/jobs/?kw=${encodeURIComponent(keyword)}&jl=${encodeURIComponent(cityId)}&p=1`;
  const r = await fetch(url, {
    headers: { Cookie: cookieStr, 'User-Agent': DIRECT_UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(20000),
  });
  const html = await r.text();
  if (/登录查看完整内容|请登录/.test(html) && html.length < 8000) {
    throw new Error('智联要求登录——cookie 可能已过期，请重新登录后粘贴最新 cookie');
  }
  // 按 title-main 切块（实测 20 张卡 = 21 段），比按 job-card 切更稳（后者会被嵌套的 job-card__xxx 干扰）
  const parts = html.split('job-card__title-main');
  const cards = parts.slice(1, 31); // 最多 30 条
  if (!cards.length) return [];
  const decode = s => String(s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d)).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  return cards.map((c, i) => {
    const href = (c.match(/href="(https:\/\/www\.zhaopin\.com\/jobdetail\/[A-Za-z0-9]+\.htm[^"]*)"/) || [])[1] || '';
    const num = (href.match(/jobdetail\/([A-Za-z0-9]+)\.htm/) || [])[1] || ('zp-' + i);
    // 标题在 <a title="..."> 属性里最可靠（正文是 vue-clamp 空壳）
    const title = decode((c.match(/job-card__name[^>]*\btitle="([^"]+)"/) || [])[1]
      || (c.match(/title="([^"]+)"[^>]*class="[^"]*job-card__name/) || [])[1]);
    const company = decode((c.match(/class="job-card__company-name[^"]*"[^>]*>([\s\S]*?)<\//) || [])[1]);
    const area = decode((c.match(/class="job-card__location[^"]*"[^>]*>([\s\S]*?)<\//) || [])[1]);
    const tags = [...c.matchAll(/class="job-card__skill-tag[^"]*"[^>]*>([\s\S]*?)<\//g)].map(x => decode(x[1])).filter(Boolean);
    // 薪资被 salary-mask 的 SVG 遮住，SSR HTML 里拿不到实数，留空由前端标「薪资未标」
    return {
      id: num, name: title, salary: '', company, area, issued: '',
      href: href || `https://www.zhaopin.com/jobdetail/${num}.htm`,
      edu: tags.find(t => /^(初中|高中|中专|大专|本科|硕士|博士|MBA|EMBA|学历不限|中技|中专\/中技)$/.test(t)) || '',
      year: tags.find(t => /(\d+(-\d+)?年|经验不限|应届|在校)/.test(t)) || '',
      tags: tags.slice(0, 10),
    };
  }).filter(x => x.name);
}


// ---------- 串行 + 最小间隔 ----------
const MIN_INTERVAL_MS = 1500;
let chain = Promise.resolve();
let lastAt = 0;
function throttle() {
  const next = chain.then(async () => {
    const wait = MIN_INTERVAL_MS - (Date.now() - lastAt);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastAt = Date.now();
  });
  chain = next.catch(() => {});
  return next;
}

// ---------- 搜索 ----------
async function fetchSearch(keyword, cityCode, page = 0, size = 40) {
  await throttle();
  const payload = {
    data: {
      mainSearchPcConditionForm: {
        city: cityCode, dq: cityCode, pubTime: '', currentPage: page, pageSize: size,
        key: keyword, suggestTag: '', workYearCode: '0', compId: '', compName: '', compTag: '',
        industry: '', salary: '', jobKind: '', compScale: '', compStage: '', compNature: '',
        eduLevel: '', excludeComp: 0, jobTitle: '', specialTag: '',
      },
      passThroughForm: { scene: 'input', skId: '', fkId: '', ckId: '' },
    },
    headers: {},
  };
  const r = await fetch(SEARCH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json;charset=UTF-8',
      Origin: 'https://www.liepin.com',
      Referer: 'https://www.liepin.com/',
      'X-Client-Type': 'web',
      'X-Fscp-Version': '1.1',
      'X-Fscp-Std-Info': '{"client_id":"40108"}',
      'X-Requested-With': 'XMLHttpRequest',
      'X-Fscp-Trace-Id': crypto.randomUUID(),
      'User-Agent': UA,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`猎聘搜索接口 HTTP ${r.status}`);
  const j = await r.json();
  const inner = (j.data || {}).data || {};
  return inner.jobCardList || [];
}

// 「8千-1.2万」这种一段一个单位的，必须逐段判单位 —— 整串只判一次会把 8 当成 8 万
function parseSalary(text) {
  const s = String(text || '');
  if (!s || /面议|保密|不详/.test(s)) return [0, 0];
  const globalUnit = /万/.test(s) ? 10000 : (/千|[kK]/.test(s) ? 1000 : 1);
  const parts = s.split(/[-~至到—–]/).map(x => x.trim()).filter(Boolean);
  const val = (p) => {
    const m = p.match(/(\d+(?:\.\d+)?)/);
    if (!m) return null;
    const v = Number(m[1]);
    if (/万/.test(p)) return v * 10000;
    if (/千|[kK]/.test(p)) return v * 1000;
    return v * globalUnit;
  };
  let nums = parts.map(val).filter(v => v && v > 0);
  if (!nums.length) return [0, 0];
  if (/年薪|\/年|每年/.test(s)) nums = nums.map(v => Math.round(v / 12));
  const lo = Math.min(...nums);
  const hi = Math.max(...nums);
  return [lo, hi];
}

// 三个浏览器平台共用的标签 → 卡片
function tagFlags(tags) {
  const t = (tags || []).join(' ');
  return {
    // 「食宿」在官方岗位的 JD 里很常见（如「五险一金、提供食宿」），它同时意味着包吃和包住，
    // 只认「提供住宿」会漏标 —— 官方站这条就是这么漏的。
    meal: /包吃|工作餐|餐补|餐饮补贴|食宿/.test(t),
    stay: /包住|住宿|宿舍|食宿/.test(t),
    insurance: /五险一金|社保|补充医疗/.test(t),
    travel: /出差|外派|驻场/.test(t),
  };
}

function browserCard(src, it, city) {
  const where = String(it.area || '');
  const head = where.split(/[·\-]/)[0] || city || '未说明';
  const flags = tagFlags(it.tags);
  const noSalary = !parseSalary(it.salary)[1];
  return {
    id: `${src}-${it.id || it.href}`,
    title: it.name || '未命名岗位',
    company: it.company || '未说明',
    city: head,
    area: where.includes('·') || where.includes('-') ? where : '',
    salary: parseSalary(it.salary),
    time: '未说明',
    experience: it.year || '未说明',
    edu: it.edu || '未说明',
    ...flags,
    source: SRC_LABEL[src],
    updated: (it.issued || '').slice(0, 10) || '未说明',
    desc: (it.tags || []).slice(0, 6).join(' · ')
      + (noSalary ? '（该平台列表不给薪资，需点开原页面看）' : ''),
    url: it.href || '#',
    // 公司页地址与公司规模/行业/类型都在列表响应里现成带着，不需要额外请求。
    // 四平台字段名不同，由各 fetch 函数统一成这四个键；空值表示该平台这条没给。
    companyUrl: it.companyUrl || '',
    companySize: it.companySize || '',
    companyIndustry: it.companyIndustry || '',
    companyType: it.companyType || '',
    salaryMissing: noSalary,
  };
}


function fmtDate(raw) {
  const s = String(raw || '');
  if (/^\d{14}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  return s || '未说明';
}

function toCard(card) {
  const job = card.job || {};
  const comp = card.comp || {};
  const place = String(job.dq || '');
  const bits = [];
  if (comp.compIndustry) bits.push(comp.compIndustry);
  if (comp.compScale) bits.push(comp.compScale);
  if (String(job.jobKind) === '1' || (card.recruiter || {}).isHeadhunter) bits.push('猎头职位');
  return {
    id: Number(job.jobId) || Number(job.id) || job.link,
    title: job.title || '未命名岗位',
    company: comp.compName || '未说明',
    city: place.split('-')[0] || '未说明',
    area: place.includes('-') ? place : '',
    salary: parseSalary(job.salary),
    time: '未说明',
    experience: job.requireWorkYears || '未说明',
    edu: job.requireEduLevel || '未说明',
    meal: false, stay: false, insurance: false, travel: false,
    source: '猎聘',
    updated: fmtDate(job.refreshTime),
    desc: bits.length
      ? `${bits.join(' · ')}（列表接口不返回岗位描述，点「看详情」取完整内容）`
      : '列表接口不返回岗位描述，点「看详情」取完整内容。',
    url: job.link || '#',
    // 猎聘 comp 对象实测字段：compId / compName / compScale / compIndustry / compStage / compLogo / link
    companyUrl: comp.link || (comp.compId ? `https://www.liepin.com/company/${comp.compId}/` : ''),
    companySize: comp.compScale || '',
    companyIndustry: comp.compIndustry || '',
    companyType: comp.compStage || '',
  };
}
async function searchLiepin(keyword, city) {
  if (!keyword) return [];
  const code = CITY_CODES[city];
  if (!code) throw new Error(`城市「${city || '全国'}」还没有验证过的猎聘码，请先选具体城市`);
  const cards = await fetchSearch(keyword, code);
  const seen = new Set();
  const out = [];
  for (const c of cards.map(toCard)) {
    const k = `${c.title}|${c.company}|${c.area || c.city}`.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const c of list) {
    const k = `${c.title}|${c.company}|${c.area || c.city}`.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

// ---------- 中国公共招聘网（人力资源和社会保障部主办，官方，不需要登录态）----------
// 与四个商业平台不是一回事，四条实测结论（2026-12-11）：
//   ① 只能走 HTTP：https 直接 ECONNRESET（该站没有可用的 TLS）。别"顺手升级"成 https。
//   ② 服务端渲染，列表页内嵌一份 93 字段的 JSON（input#findjoblist）。岗位描述、联系人、
//      电话、邮箱、行政区划、职业分类全在里面 —— 不用解析 DOM，也比抓页面文本稳。
//   ③ 岗位由各地人社部门 / 公共人力资源市场审核发布，页面上有「发布机构」（如「江苏省人力资源市场」），
//      并且直接给联系电话。这是商业平台没有的东西：能跳过投简历直接问。
//   ④ 体量小，必须如实说：苏州全市在招 1495 条，但按「装配电工」只有 2 条（昆山、常熟各一）。
//      它的价值是权威和直连电话，不是数量。前端不要让它看起来像主力源。
const MO = SEL.mohrss;

function moArea(city) {
  if (!city) return '';
  return (MO.areaCodes || {})[city] || '';
}

// 抠出 input#findjoblist 的 JSON。
// 为什么不用正则：属性值是 &#034; 实体，非贪婪正则会停在内容里的第一个引号上，
// 实测把 32KB 的 JSON 截断、JSON.parse 直接报「Unexpected non-whitespace character」。
// 改用括号配平扫描，遇到字符串里的括号跳过。
function moParseList(html) {
  const anchor = html.indexOf('id="findjoblist"');
  // 找不到这份 JSON 说明页面结构变了，和「本地真没有岗位」是两回事，必须让调用方区分
  if (anchor < 0) return { rows: [], total: 0, ok: false };
  const start = html.indexOf('[', anchor);
  if (start < 0) return { rows: [], total: 0, ok: false };
  let depth = 0, end = -1, inStr = false, esc = false;
  for (let k = start; k < html.length; k++) {
    const c = html[k];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') { depth--; if (depth === 0) { end = k + 1; break; } }
  }
  if (end < 0) return { rows: [], total: 0, ok: false };
  const raw = html.slice(start, end)
    .replace(/&#034;/g, '"').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  let rows = [];
  try { rows = JSON.parse(raw); } catch (e) { console.log('[公共招聘网] 内嵌 JSON 解析失败：' + e.message); }
  const m = html.match(/id="totalcount"[^>]*value="(\d+)"/);
  return { rows, total: m ? Number(m[1]) : rows.length, ok: true };
}

// 查询。textfield=关键词（能把全国 113692 条筛到 42 条，实测有效）；
// AREA=国标区划码（320500 只返回苏州辖区，实测有效）。
// 招生单位类型是 aab019，别和 AREA 搞混 —— 这个我踩过一次。
async function moFetchList(keyword, area, pageNo) {
  const qs = new URLSearchParams();
  qs.set('pageNo', String(pageNo));
  qs.set('orderType', 'score');
  if (keyword) qs.set('textfield', keyword);
  if (area) qs.set('AREA', area);
  const url = MO.baseUrl + MO.listPath + '?' + qs.toString();
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error('公共招聘网返回 HTTP ' + r.status);
  return moParseList(await r.text());
}

function moCard(x, city) {
  const n = Number(x.acb241) || 0;
  const area = String(x.aab302 || '');
  const jd = String(x[MO.jdField] || '').replace(/\s+/g, ' ').trim();
  const edu = (MO.eduDict || {})[String(x.aac011)] || '未说明';
  const workType = (MO.workTypeDict || {})[String(x.acb239)] || '';
  return {
    id: 'mohrss-' + (x.acb200 || x.aab001),
    title: x.aca112 || '未命名岗位',
    company: x.aab004 || '未说明',
    city: city || area || '未说明',
    area,
    // 官方只给「月薪下限」（页面写「6000元以上/月」），所以 lo=hi=n，另存原文避免显示成 6000–6000
    salary: n ? [n, n] : [0, 0],
    salaryText: n ? `${n.toLocaleString()} 元以上/月` : '面议',
    time: workType || '未说明',
    experience: '未说明',
    edu,
    // 福利看不出结构化字段，但 JD 正文里常写「五险一金、提供食宿」，用同一套关键词识别。
    // 注意 tagFlags 收的是数组（内部 .join(' ')），给它传字符串会报 is not a function。
    ...tagFlags([jd, String(x.aca111_ || '')]),
    source: '中国公共招聘网',
    updated: '未说明',
    desc: jd
      ? jd.slice(0, 120) + (jd.length > 120 ? '…' : '')
      : (String(x.aca111_ || '') || '官方平台未提供岗位描述'),
    url: MO.baseUrl + MO.detailPath + (x.acb200 || ''),
    official: true,
    publisher: String(x.org_ || x.org || ''),
    contactName: String(x.aae004 || ''),
    contactPhone: String(x.aae005 || ''),
    jd,
  };
}

// 按标签配平截取 <span id="gwms">…</span> 的内容。
// 不用非贪婪正则：JD 正文里可能再套 span，正则会在内层 </span> 就截断，正文被腰斩。
function moCutSpan(html, id) {
  const open = new RegExp(`<span[^>]*id="${id}"[^>]*>`, 'i').exec(html);
  if (!open) return '';
  const from = open.index + open[0].length;
  const tagRe = /<\/?span\b[^>]*>/gi;
  tagRe.lastIndex = from;
  let depth = 1, t;
  while ((t = tagRe.exec(html))) {
    if (t[0][1] === '/') depth--;
    else depth++;
    if (depth === 0) return html.slice(from, t.index);
  }
  return html.slice(from, Math.min(html.length, from + 8000));
}

async function searchMohrss(keyword, city) {
  const area = moArea(city);
  const first = await moFetchList(keyword, area, 1);
  if (!first.ok) throw new Error('公共招聘网列表页结构变了（找不到内嵌岗位数据），需要检查解析逻辑');
  let rows = first.rows.slice();
  let note = '';

  if (!area && city) {
    // 城市没验证过区划码：退化成全国搜索 + 本地按城市名/地址筛，并如实说明只看了一页
    const re = new RegExp(city);
    rows = rows.filter(x => re.test(String(x.aab302 || '') + String(x.aab202 || '')));
    note = `官方平台还没有验证过「${city}」的区划码，这里是从全国前 ${first.rows.length} 条里筛出的，会不全。`;
  }

  // 该站固定一页 20 条。按 total 决定翻几页，但不越过配置上限 —— 政府站也怕被刷。
  const total = area ? first.total : rows.length;
  const pages = Math.min(MO.maxPages, Math.max(1, Math.ceil(total / 20)));
  for (let p = 2; p <= pages; p++) {
    try {
      const nxt = await moFetchList(keyword, area, p);
      if (!nxt.rows.length) break;
      rows.push(...nxt.rows);
      await sleep(400);
    } catch { break; }
  }

  const seen = new Set();
  const jobs = rows.map(x => moCard(x, city)).filter(c => {
    if (seen.has(c.id)) return false;
    seen.add(c.id);
    return true;
  });
  return { jobs, note, total };
}

// ---------- 扩展自动推送登录态：按 token 隔离存储 ----------
// 长辈/朋友在浏览器装扩展，登录后扩展把 cookie 推到本站；本站按每人自己的 token
// 分开存到 .cache/cookies.json。token 是随机长串，只有本人知道，互相看不到对方登录态。
// 与「粘贴登录态」的关系：粘贴那份只活在单次请求里；这份会落盘，过期自动失效（TTL）。
const COOKIE_STORE = path.join(__dirname, '.cache', 'cookies.json');
const COOKIE_TTL_MS = 30 * 24 * 3600 * 1000; // 30 天没更新就过期，避免长期留存凭证
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;    // token 只认 URL 安全字符，挡住路径穿越/注入
const SITE_ALLOW = new Set(['zhaopin', 'boss']); // 只存这两家（前程无忧 WAF 在线版读不到）

function readCookieStore() {
  try {
    const j = JSON.parse(fs.readFileSync(COOKIE_STORE, 'utf8'));
    return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {};
  } catch { return {}; }
}
function writeCookieStore(store) {
  try {
    fs.mkdirSync(path.dirname(COOKIE_STORE), { recursive: true });
    // 先写临时文件再 rename，避免并发读时读到半截 JSON
    const tmp = COOKIE_STORE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
    fs.renameSync(tmp, COOKIE_STORE);
  } catch (e) { logLine('[cookie-store] 写入失败 ' + e.message); }
}
// 取某人某站的 cookie：过期返回空串。不会把整份凭证写进日志。
function getPushedCookie(token, site) {
  if (!TOKEN_RE.test(String(token || '')) || !SITE_ALLOW.has(site)) return '';
  const store = readCookieStore();
  const rec = store[token] && store[token][site];
  if (!rec || typeof rec.value !== 'string') return '';
  if (Date.now() - Number(rec.updatedAt || 0) > COOKIE_TTL_MS) return '';
  return rec.value;
}

async function search(query, cookies, token) {
  const keyword = (query.keyword || '').trim();
  const city = (query.city || '').trim();
  // 登录态来源二选一：① 扩展按 token 推来的（落盘、自动）；② 本次请求粘贴的（临时）。
  // 本次粘贴的优先，方便临时覆盖；没粘就用扩展推来的那份。都不落日志、不进分享链接。
  const pushed = TOKEN_RE.test(String(token || '')) ? readCookieStore()[token] : null;
  const ck = {};
  if (pushed) {
    for (const site of SITE_ALLOW) {
      const rec = pushed[site];
      if (rec && typeof rec.value === 'string' && Date.now() - Number(rec.updatedAt || 0) <= COOKIE_TTL_MS) {
        ck[site] = rec.value;
      }
    }
  }
  if (cookies && typeof cookies === 'object') Object.assign(ck, cookies);
  const sources = [];
  const jobs = [];
  if (!keyword) return { mode: 'live', jobs: [], sources };

  // 猎聘：公开接口，不需要登录态
  try {
    const t0 = Date.now();
    const got = await searchLiepin(keyword, city);
    jobs.push(...got);
    sources.push({ name: '猎聘（公开搜索接口）', state: 'ok', count: got.length, ms: Date.now() - t0 });
  } catch (e) {
    sources.push({ name: '猎聘（公开搜索接口）', state: 'error', message: String(e.message).slice(0, 160) });
  }

  // 中国公共招聘网：官方，普通 HTTP，不需要登录态也不碰浏览器
  try {
    const t0 = Date.now();
    const got = await searchMohrss(keyword, city);
    jobs.push(...got.jobs);
    sources.push({
      name: '中国公共招聘网（人社部官方）',
      state: 'ok',
      count: got.jobs.length,
      ms: Date.now() - t0,
      message: got.note || (got.total ? `官方平台在该地共 ${got.total} 条在招岗位` : ''),
    });
  } catch (e) {
    sources.push({ name: '中国公共招聘网（人社部官方）', state: 'error', message: String(e.message).slice(0, 160) });
  }

  // 前程无忧：在线版纯服务端解不开阿里云 WAF，如实说明（本机版仍走 CDP 那套）。
  sources.push({
    name: '前程无忧', state: 'info',
    message: '在线版暂不支持——该站有阿里云 WAF 校验，粘贴登录态也读不到。要搜它请用本机版工作台。',
  });

  // BOSS 对机房 IP 风控太严，在线版不提供（实测直连很快 code=37）；只做智联。
  sources.push({
    name: 'BOSS直聘', state: 'info',
    message: '在线版不可用——BOSS 对云端机房 IP 风控很严，粘贴登录态也大多被拦。请用本机版或点「打开平台」自己搜。',
  });

  // 智联：粘贴了登录态就走纯 HTTP 直连（实测机房 IP 可用），没粘贴就提示去设置。
  const browserPlans = [
    {
      src: 'zhaopin', name: '智联招聘（登录态直连）',
      code: CITY_ZHAOPIN[city], need: '智联', cookie: ck.zhaopin,
      run: () => fetchZhaopinDirect(keyword, CITY_ZHAOPIN[city], String(ck.zhaopin).trim()),
      noCookie: '还没粘贴智联登录态——点上方「设置登录态」把 cookie 贴进去就能搜这家。',
    },
  ];

  for (const plan of browserPlans) {
    if (!plan.code) {
      sources.push({ name: plan.name, state: 'not-configured', message: `城市「${city || '全国'}」不在${plan.need}已配置的城市里（下拉列表外的城市需先补官方城市码）` });
      continue;
    }
    if (!plan.cookie || !String(plan.cookie).trim()) {
      sources.push({ name: plan.name, state: 'needs-login', message: plan.noCookie });
      continue;
    }
    const t0 = Date.now();
    try {
      const items = await plan.run();
      const cards = items.map(it => browserCard(plan.src, it, city));
      jobs.push(...cards);
      sources.push({ name: plan.name, state: 'ok', count: cards.length, ms: Date.now() - t0 });
      await sleep(800); // 别把风控踩响
    } catch (e) {
      sources.push({ name: plan.name, state: 'error', message: String(e.message || '').slice(0, 160) });
    }
  }

  return { mode: 'live', jobs: dedupe(jobs), sources };
}


// ---------- 详情：首次抓取 → 落盘 → 后续读缓存 ----------
function cacheKey(url) {
  return String(url).replace(/[^a-zA-Z0-9]/g, '_').slice(-120);
}

function readCache(url) {
  try {
    const p = path.join(CACHE_DIR, cacheKey(url) + '.json');
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch { return null; }
}

function writeCache(url, payload) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(path.join(CACHE_DIR, cacheKey(url) + '.json'), JSON.stringify(payload, null, 2), 'utf8');
  } catch (e) {
    console.error('[缓存写入失败]', url, e.message);
  }
}

function decodeEntities(s) {
  return s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

// 取某个 class 的 div 内部片段（按标签深度配对，避免截断）
function extractDivByClass(html, cls) {
  const at = html.indexOf('class="' + cls + '"');
  if (at < 0) return '';
  const start = html.lastIndexOf('<', at);
  const re = /<\/?div\b[^>]*>/gi;
  re.lastIndex = start;
  let depth = 0;
  let m;
  while ((m = re.exec(html))) {
    if (m[0][1] === '/') {
      depth -= 1;
      if (depth === 0) return html.slice(start, m.index + m[0].length);
    } else if (!m[0].endsWith('/>')) {
      depth += 1;
    }
  }
  return '';
}

function htmlToText(frag) {
  return decodeEntities(
    String(frag).replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h\d)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  ).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function getDetail(url) {
  const hit = readCache(url);
  if (hit) return { ...hit, cached: true };

  await throttle();
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(20000),
  });
  const html = await r.text();

  let text = '';
  let note = '';
  let gone = false;

  if (/zhaopin\.com\/jobdetail\//.test(url)) {
    // 智联详情页是服务端渲染；正文容器类名就是 describtion（智联自己拼错的，不是 description）
    const frag = extractDivByClass(html, SEL.zhaopin.detailBodyClass);
    if (frag) {
      text = htmlToText(frag);
      const wall = SEL.zhaopin.detailLoginWall;
      if (wall && text.includes(wall)) {
        text = text.split(wall).join('').trim();
        note = '该岗位的公开部分已全部展示；平台要登录才给看剩余内容。';
      }
    } else {
      note = '取到页面但没解析出正文，可能智联改版了（检查 selectors.json 的 zhaopin.detailBodyClass）。';
    }
  } else if (/job\.mohrss\.gov\.cn\/cjobs\/jobinfolist\/cb21\/showgw/i.test(url)) {
    // 官方站：正文在 <span id="gwms">，标签写的是「岗位描述」不是「工作职责」（搜后者会以为没有正文）
    const jd = htmlToText(moCutSpan(html, MO.jdContainer));
    if (jd) {
      text = jd;
      const idx = html.indexOf('单位简介');
      if (idx > 0) {
        const after = html.slice(idx, idx + 3000);
        const m2 = after.match(/<div[^>]*class="[^"]*gwmsDiv[^"]*"[^>]*>\s*<span[^>]*>([\s\S]*?)<\/span>/i);
        if (m2) {
          const intro = htmlToText(m2[1]);
          if (intro && !/暂无介绍/.test(intro)) text += '\n\n【单位简介】' + intro;
        }
      }
      note = '这是人社部门公共就业平台发布的岗位，页面上的联系人电话可直接联系。';
    } else {
      note = '取到页面但没解析出正文，可能公共招聘网改版了（检查 selectors.json 的 mohrss.jdContainer）。';
    }
  } else {
    const tag = SEL.liepin.detailBodyTag;
    const attr = SEL.liepin.detailBodyAttr;
    const m = html.match(new RegExp(`<${tag}[^>]*data-selector="${attr}"[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
    if (m) {
      text = htmlToText(m[1]);
    } else {
      gone = SEL.liepin.goneWords.some(w => String(html).includes(w));
      note = gone
        ? '猎聘返回「此页面似乎不存在」——该岗位大概率已下线，不是抓取失败。'
        : '取到页面但没解析出正文，可能猎聘改版了（检查 selectors.json 的 liepin.detailBodyAttr）。';
    }
  }

  // 失败也要落缓存，避免每次点都白跑一趟
  const payload = { url, fetchedAt: new Date().toISOString(), gone, text, note };
  writeCache(url, payload);
  return { ...payload, cached: false };
}

// ---------- 公司页：四平台统一的「标签 + 值」解析 ----------
// 实测结论（2026-12-11）：
//   猎聘 www.liepin.com/company/<id>/        裸抓 95KB，无验证墙，服务端渲染
//   智联 www.zhaopin.com/companydetail/CZ….htm  裸抓 438KB，无验证墙，服务端渲染
//   前程 jobs.51job.com/all/co….html          裸抓是阿里云 WAF 壳（_waf_），必须已登录窗口
//   BOSS  www.zhipin.com/gongsi/<id>.html     要登录态，但不像岗位详情那样跳 security 页
// 四家的公司页都不含员工评价，只有企业自述 + 福利标签 + 工商信息。这里只取这三块。
const COMPANY_CACHE_DIR = path.join(__dirname, '.cache', 'company');
const COMPANY_HOSTS = /^https?:\/\/(www\.liepin\.com|(www|company)\.zhaopin\.com|jobs\.51job\.com|www\.zhipin\.com)\//i;

function companyPlatform(u) {
  const s = String(u || '');
  if (/^https?:\/\/www\.liepin\.com\/company\/\d+\/?$/i.test(s)) return 'liepin';
  if (/^https?:\/\/(www|company)\.zhaopin\.com\/(companydetail\/|CC[A-Za-z0-9]+)/i.test(s)) return 'zhaopin';
  if (/^https?:\/\/jobs\.51job\.com\/all\/co[A-Za-z0-9]+\.html/i.test(s)) return '51job';
  if (/^https?:\/\/www\.zhipin\.com\/gongsi\/[A-Za-z0-9~]+\.html(\?|$)/i.test(s)) return 'zhipin';
  return '';
}

function readCompanyCache(url) {
  try {
    const p = path.join(COMPANY_CACHE_DIR, cacheKey(url) + '.json');
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch { return null; }
}

function writeCompanyCache(url, payload) {
  try {
    fs.mkdirSync(COMPANY_CACHE_DIR, { recursive: true });
    fs.writeFileSync(path.join(COMPANY_CACHE_DIR, cacheKey(url) + '.json'), JSON.stringify(payload, null, 2), 'utf8');
  } catch (e) {
    console.log('[公司缓存写入失败] ' + url + ' ' + e.message);
  }
}

// 页脚必须先切掉。实测教训：BOSS 公司页底部有自己的「公司地址：北京市朝阳区太阳宫…」，
// 和页面上的「违法和不良信息举报邮箱」，按标签取值会把页脚当成公司信息取出来。
function trimPageFooter(t) {
  const s = String(t || '');
  const marks = ['违法和不良信息举报', 'Copyright', '© 20', 'ICP备', '举报邮箱', '未经授权禁止转载'];
  let cut = s.length;
  for (const m of marks) {
    const i = s.indexOf(m);
    if (i > 300 && i < cut) cut = i;
  }
  return s.slice(0, cut);
}

// 按「标签 → 值」切段：某个标签出现处，到下一个标签出现处之间的文本就是它的值。
// 为什么不按 DOM 类名取：四家的类名各不相同且都改过版，而标签文字（注册资本 / 统一信用代码）是稳定的。
// 两个实测出来的坑，在这里一起处理：
//   ①如「注册地」是「注册地址」的前缀，命中后会把值截成「址 苏州市…」——先滤掉被更长标签包含的短标签；
//   ②如「所属行业」在公司简介正文里也会作为普通词出现，第一次命中是正文句子——同一标签收所有候选，再挑最干净的一条。
function extractRegistry(text, labels) {
  const t = trimPageFooter(text);
  const useLabels = labels.filter(lb => !labels.some(o => o !== lb && o.length > lb.length && o.startsWith(lb)));
  const hits = [];
  for (const lb of useLabels) {
    let from = 0;
    for (;;) {
      const i = t.indexOf(lb, from);
      if (i < 0) break;
      hits.push({ lb, i });
      from = i + lb.length;
    }
  }
  hits.sort((a, b) => a.i - b.i);

  const groups = new Map();
  for (let k = 0; k < hits.length; k++) {
    const cur = hits[k];
    const next = hits[k + 1];
    const end = Math.min(next ? next.i : cur.i + 260, cur.i + 260);
    let v = t.slice(cur.i + cur.lb.length, end).trim()
      .replace(/^[:：\s]+/, '')
      .replace(/\s+/g, ' ')
      .replace(/(?:\s*(?:查看地图|工商信息))+$/g, '')
      .replace(/(登录查看[^\n]{0,20}|查看全部|展开全部|收起|查看更多)$/g, '')
      .replace(/(人资证信息|证书编号|发证机关)[\s\S]*$/, '')
      .trim();
    if (!v || v.length > 200) continue;
    if (v === '--' || v === '-') continue;
    // 统一社会信用代码后面常跟着「核准日期 / 曾用名」，只取那 18 位
    if (cur.lb.includes('信用代码')) {
      const m = v.match(/[0-9A-Z]{18}/);
      if (m) v = m[0];
    }
    if (!groups.has(cur.lb)) groups.set(cur.lb, []);
    groups.get(cur.lb).push(v);
  }

  // 挑最干净的一条：短、没有句读、不是「…为…」这种正文句式、不是「址 …」这种被截断的
  const score = v => {
    let s = 0;
    if (v.length <= 40) s += 3;
    if (!/[。！？；]/.test(v)) s += 2;
    if (!/^(为|是|址|于)/.test(v)) s += 2;
    if (v.length >= 2) s += 1;
    return s;
  };
  const out = {};
  for (const [lb, list] of groups) {
    const best = list.slice().sort((a, b) => score(b) - score(a) || a.length - b.length)[0];
    if (best) out[lb] = best;
  }
  return out;
}

// 福利：先在「公司福利 / 我们提供的福利待遇」之后 400 字里扫，扫不到再全页扫一遍。
// 四家的板块名不同，锚点全部写进配置，改版时不用动代码。
function pickWelfare(text, words, anchors) {
  const t = String(text || '');
  const scan = s => [...new Set(words.filter(w => s.includes(w)))];
  for (const a of (anchors || [])) {
    const i = t.indexOf(a);
    if (i > -1) {
      const hit = scan(t.slice(i, i + 400));
      if (hit.length) return hit;
    }
  }
  return scan(t.slice(0, 6000));
}

// 公司简介：找「公司介绍/公司简介/简介」之后，截到下一个板块标题。
// 猎聘的「简介」在导航里也出现一次（「简介 职位(7) 请填写在线简历」），所以这里要反复剥掉这些导航碎片再判断。
function pickIntro(text, heads, ends) {
  const t = String(text || '');
  // 导航/按钮碎片：猎聘「简介 职位(7) 请填写在线简历」、前程「在招职位 12 公司介绍 屏蔽该公司」
  const NOISE = /^\s*(职位\s*[\(（]?\d+[\)）]?|请填写在线简历|简介|职位|展开|收起|在招职位\s*\d*|公司介绍|公司简介|企业介绍|企业简介|屏蔽该公司)\s*/;
  for (const h of (heads || [])) {
    let from = 0;
    for (;;) {
      const i = t.indexOf(h, from);
      if (i < 0) break;
      from = i + h.length;
      let body = t.slice(i + h.length).replace(/^[:：\s]+/, '');
      let prev, guard = 0;
      do { prev = body; body = body.replace(NOISE, ''); } while (body !== prev && ++guard < 12);
      let cut = body.length;
      for (const e of (ends || [])) {
        const j = body.indexOf(e);
        if (j > 3 && j < cut) cut = j;
      }
      body = body.slice(0, Math.min(cut, 900)).replace(/\s*\n{2,}/g, '\n').trim();
      if (body.replace(/\s/g, '').length > 30) return body;
    }
  }
  return '';
}

// 规模写法五花八门，统一归一化成「100-499人」这种口径；做不到就留空。
function pickScale(text) {
  const m = String(text || '').match(/(\d+\s*-\s*\d+\s*人|\d+\s*人以上|少于\s*\d+\s*人|10000人以上)/);
  return m ? m[1].replace(/\s+/g, '') : '';
}

// 公司页取文本：猎聘 / 智联裸抓，前程 / BOSS 走已登录窗口（读完立刻关标签，不堆积）
async function fetchCompanyPageText(target) {
  const plat = companyPlatform(target);
  if (plat === 'liepin' || plat === 'zhaopin') {
    const r = await fetch(target, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    });
    const html = await r.text();
    if (/^_waf_/.test(html.trim()) || /<textarea id="renderData">/.test(html)) {
      throw new Error('取到的是 WAF 验证页，不是公司页');
    }
    return htmlToText(html);
  }

  const base = await cdpBase();
  const r = await fetch(`${base}/json/new?${encodeURIComponent(target)}`, {
    method: 'PUT', signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) throw new Error(`新开标签页失败 HTTP ${r.status}`);
  const created = await r.json();
  let wsUrl = '';
  const deadline = Date.now() + 22000;
  while (Date.now() < deadline) {
    await sleep(700);
    const t = (await cdpPages()).find(p => p.id === created.id);
    if (!t || !(t.url || '').startsWith('http')) continue;
    if (await pageReady(t.webSocketDebuggerUrl, 4000)) { wsUrl = t.webSocketDebuggerUrl; break; }
  }
  if (!wsUrl) {
    await fetch(`${base}/json/close/${created.id}`).catch(() => {});
    throw new Error('公司页 22 秒内没加载完，多半被验证页/WAF 挡住了——请在调试浏览器里手动过一次验证');
  }
  try {
    const text = String(await cdpEval(wsUrl, "document.body.innerText || ''", 15000) || '');
    if (!text.trim()) throw new Error('公司页打开了但正文是空的');
    return text;
  } finally {
    // 读完就关，别把用户浏览器塞满标签
    await fetch(`${base}/json/close/${created.id}`).catch(() => {});
  }
}

async function getCompany(target, fallbackName) {
  const plat = companyPlatform(target);
  if (!plat) throw new Error('只支持四平台的公司页地址');

  const hit = readCompanyCache(target);
  if (hit) return { ...hit, cached: true };

  await throttle();
  const text = await fetchCompanyPageText(target);

  const C = SEL.company;
  // BOSS 公司页底部有一条它自己的「公司地址：北京市朝阳区太阳宫…」，和岗位所属公司无关；
  // 它的真实地址在工商信息里叫「注册地址」，所以这个平台不取「公司地址」。
  const labels = plat === 'zhipin'
    ? C.registryLabels.filter(l => l !== '公司地址')
    : C.registryLabels;

  const registry = extractRegistry(text, labels);
  const welfare = pickWelfare(text, C.welfareWords, C.welfareAnchors);
  const intro = pickIntro(text, C.introHeads, C.introEnds);
  const size = pickScale(text);

  const name = registry['企业全称'] || registry['企业名称'] || registry['公司全称']
    || registry['公司名称'] || fallbackName || '';

  // 光有框架没有任何内容时，如实说明，别让前端显示一个空壳
  const empty = !Object.keys(registry).length && !welfare.length && !intro;
  const payload = {
    url: target,
    platform: plat,
    name,
    size,
    welfare,
    intro,
    registry,
    fetchedAt: new Date().toISOString(),
    note: empty ? '打开了公司页但没解析出内容——可能平台改版了，也可能这家公司没填写资料。' : '',
  };
  writeCompanyCache(target, payload);
  return { ...payload, cached: false };
}

// ---------- 崩溃兜底 ----------
// 为什么需要：createServer 的回调若是 async 函数，里面任何 rejection 都会变成
// unhandledRejection，而 Node 15+ 默认把它升级成进程退出。实测表现就是「页面刷一下
// 服务就没了、端口没监听、node 进程也不剩」—— 极容易误判成"被系统回收"。
const LOG_PATH = path.join(__dirname, '.cache', 'server.log');
function logLine(s) {
  const line = `[${new Date().toISOString()}] ${s}`;
  try { fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true }); fs.appendFileSync(LOG_PATH, line + '\n'); } catch {}
  console.log(line);
}
process.on('uncaughtException', e => logLine('[未捕获异常] ' + ((e && e.stack) || e)));
process.on('unhandledRejection', e => logLine('[未处理拒绝] ' + ((e && e.stack) || e)));

const server = http.createServer((request, response) => {
  handleRequest(request, response).catch(e => {
    logLine('[请求失败] ' + ((e && e.stack) || e));
    try {
      if (!response.writableEnded) {
        response.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify({ mode: 'error', message: String((e && e.message) || e) }));
      }
    } catch {}
  });
});

async function handleRequest(request, response) {
  const url = new URL(request.url, `http://${request.headers.host}`);
  // CORS：扩展从 zhaopin.com / zhipin.com 页面跨域 POST 推送 cookie，必须放行。
  // 只对 /api/cookie/* 放行且不允许携带浏览器凭证（我们用 URL 里的 token 鉴权，不靠 cookie）。
  const isCookieApi = url.pathname.startsWith('/api/cookie/');
  const corsHeaders = isCookieApi ? {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  } : {};
  if (isCookieApi && request.method === 'OPTIONS') {
    response.writeHead(204, corsHeaders);
    response.end();
    return;
  }
  const json = (code, obj) => {
    if (response.writableEnded) return;                 // 客户端已断开就别再写，否则又是一次异常
    response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders });
    response.end(JSON.stringify(obj));
  };
  // 纯文本响应（扩展把返回文本弹成通知，给人看"成功/失败"）
  const text = (code, s) => {
    if (response.writableEnded) return;
    response.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders });
    response.end(s);
  };

  // 扩展推送登录态：POST /api/cookie/push?token=<本人token>&site=zhaopin
  // body 是扩展固定格式 {"cookie":"name=value; ..."}（字段名可在扩展里配，默认 cookie）。
  if (url.pathname === '/api/cookie/push' && request.method === 'POST') {
    const token = url.searchParams.get('token') || '';
    const site = url.searchParams.get('site') || 'zhaopin';
    if (!TOKEN_RE.test(token)) return text(400, 'token 不合法');
    if (!SITE_ALLOW.has(site)) return text(400, '只支持 zhaopin / boss');
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 16000) return text(413, '内容过大');
      chunks.push(chunk);
    }
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return text(400, '格式不是 JSON'); }
    // 取 cookie：认 body.cookie，也兼容扩展把字段名改成 cookies/value/data 的情况
    const raw = body.cookie || body.cookies || body.value || body.data || '';
    const val = (typeof raw === 'string' ? raw : '').trim();
    if (!val || val.length < 20) return text(400, 'cookie 太短，没收到');
    const store = readCookieStore();
    if (!store[token]) store[token] = {};
    store[token][site] = { value: val, updatedAt: Date.now() };
    writeCookieStore(store);
    logLine(`[cookie-push] token=${token.slice(0, 6)}... site=${site} len=${val.length}`);
    return text(200, `OK 已保存 ${site} 登录态（${val.length} 字节）`);
  }

  // 前端查询：本人 token 已推送哪些站点、更新时间（不返回 cookie 正文）
  if (url.pathname === '/api/cookie/status' && request.method === 'GET') {
    const token = url.searchParams.get('token') || '';
    if (!TOKEN_RE.test(token)) return json(400, { ok: false, error: 'token 不合法' });
    const store = readCookieStore();
    const rec = store[token] || {};
    const out = {};
    for (const site of SITE_ALLOW) {
      const r = rec[site];
      const fresh = r && typeof r.value === 'string' && Date.now() - Number(r.updatedAt || 0) <= COOKIE_TTL_MS;
      out[site] = fresh ? { ok: true, updatedAt: r.updatedAt } : { ok: false };
    }
    return json(200, { ok: true, sites: out });
  }

  // 在已登录的调试浏览器里开标签页。前端「打开原平台」走这里，
  // 避免在预览面板/日常 Edge 里点开时被要求重新登录。
  if (url.pathname === '/api/open') {
    const target = url.searchParams.get('url') || '';
    if (!OPEN_ALLOW.test(target)) {
      return json(400, { ok: false, error: '只允许打开猎聘 / 前程无忧 / BOSS / 智联 的地址' });
    }
    try {
      await openInLoggedInBrowser(target);
      json(200, { ok: true, url: target });
    } catch (e) {
      json(502, { ok: false, error: e.message });
    }
    return;
  }

  if (url.pathname === '/api/search') {
    try {
      let query = Object.fromEntries(url.searchParams.entries());
      let cookies = null;
      let token = url.searchParams.get('token') || '';
      if (request.method === 'POST') {
        // cookie 只在 POST body 里传，绝不写日志、不落盘。限制体积防滥用。
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 64000) throw new Error('提交内容过大');
          chunks.push(chunk);
        }
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new Error('请求格式不对'); }
        query = body.query && typeof body.query === 'object' ? body.query : query;
        cookies = body.cookies && typeof body.cookies === 'object' ? body.cookies : null;
        if (!token && body.token) token = String(body.token);
      }
      // token 来自 body（前端 POST）或 URL query；扩展推送的登录态按它隔离取用。
      json(200, await search(query, cookies, token));
    } catch (e) {
      json(502, { mode: 'error', message: e.message });
    }
    return;
  }

  if (url.pathname === '/api/detail') {
    const target = url.searchParams.get('url');
    if (!target) return json(400, { error: '缺少 url' });
    const isLiepin = /^https:\/\/www\.liepin\.com\/(a|job)\/\d+\.shtml$/.test(target);
    const isZhaopin = /^https:\/\/www\.zhaopin\.com\/jobdetail\/[A-Za-z0-9]+\.htm(\?|$)/.test(target);
    // 公共招聘网：官方站是 HTTP（https 不可用），岗位页形如 …/cb21/showgw?id=<数字>
    const isMohrss = /^https?:\/\/job\.mohrss\.gov\.cn\/cjobs\/jobinfolist\/cb21\/showgw\?id=\d+$/.test(target);
    if (!isLiepin && !isZhaopin && !isMohrss) {
      // BOSS 是安全验证页、前程无忧是阿里云 WAF 页，裸抓拿不到正文；如实说明，别假装抓到了
      return json(200, {
        url: target,
        fetchedAt: new Date().toISOString(),
        gone: false,
        text: '',
        external: true,
        note: 'BOSS 和前程无忧的详情页有风控校验（安全验证页 / WAF 拦截），程序取不到正文，请点「打开原平台」看。',
      });
    }
    try {
      json(200, await getDetail(target));
    } catch (e) {
      json(502, { error: String(e.message).slice(0, 300) });
    }
    return;
  }

  // 公司信息：四平台的公司页统一走这里。
  // 与 /api/detail 不同，这里不返回「拿不到」——四家实测都能读，只是前程/BOSS 需要登录态。
  if (url.pathname === '/api/company') {
    const target = url.searchParams.get('url') || '';
    const name = url.searchParams.get('name') || '';
    if (!companyPlatform(target)) {
      return json(400, { ok: false, error: '只允许猎聘 / 智联 / 前程无忧 / BOSS 的公司页地址' });
    }
    try {
      json(200, { ok: true, ...(await getCompany(target, name)) });
    } catch (e) {
      json(502, { ok: false, error: String(e.message).slice(0, 300) });
    }
    return;
  }

  // 排查用：一眼看清当前生效的是哪套选择器、哪些键被外部覆盖、哪些被忽略
  if (url.pathname === '/api/selectors') {
    return json(200, {
      source: SEL_INFO.source,
      applied: SEL_INFO.applied || [],
      rejected: SEL_INFO.rejected || [],
      unknown: SEL_INFO.unknown || [],
      values: SEL,
    });
  }

  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(fs.readFileSync(pagePath, 'utf8'));
}

// 云端发布：必须绑定 0.0.0.0，只绑 127.0.0.1 外部访问不到
server.listen(port, '0.0.0.0', () => logLine(`招聘工作台：http://0.0.0.0:${port}`));
server.on('error', e => logLine('[监听失败] ' + ((e && e.stack) || e)));
