/* 报价助手前端逻辑：登录 / DS 风格对话报价 / 缺项手动填价 / 历史回看 / 管理员账号管理 */
(function () {
  'use strict';

  let API = String((window.APP_CONFIG && window.APP_CONFIG.API_BASE) || '').replace(/\/+$/, '');

  // ---------- 状态 ----------
  // 模拟登录：地址栏 ?imp=<token> → 存入本标签页的 sessionStorage（不影响 admin 自己标签页的登录态），并立即从地址栏抹掉
  (function () {
    const m = location.search.match(/[?&]imp=([^&]+)/);
    if (m) {
      try { sessionStorage.setItem('legendary_imp_token', decodeURIComponent(m[1])); } catch (e) {}
      try { history.replaceState(null, '', location.pathname); } catch (e) {}
    }
  })();

  let token = localStorage.getItem('legendary_token') || '';
  let impToken = sessionStorage.getItem('legendary_imp_token') || '';
  const isTauriApp=false;
  let favUsers=null;
  let me = null;              // {username, role}
  let chatContext = [];       // 发给后端的对话上下文 [{role, content}]
  let history = [];
  let cardSeq = 0;
  const cards = {};           // cardId -> { quote, manual, overrides, editing, ... }
  let sending = false;
  let picture='',pictureVersion=0,preparing=false;
  let priceData = null;       // 配件价格表缓存（/api/catalog）
  let pricePerms = null;      // 价格页权限标志（canEditPrice/canEditMachine/canEditTotal/canChat，功能权限表驱动）
  let priceMachineId = null;  // 价格表当前查看的机型
  let priceKeyword = '';      // 价格表搜索关键词

  // ---------- 工具 ----------
  const $ = (s) => document.querySelector(s);

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  function roleText(role) {
    return role === 'admin' ? '管理员' : (role === 'uploader' ? '库存上传员' : (role === 'exporter' ? '库存导出员' : (role === 'referrer' ? '参考者' : '普通用户')));
  }

  function fmt(n) {
    if(n==null)return "待定";
    return Number(n || 0).toLocaleString('zh-CN');
  }

  // 价格统一比较：null/undefined/空串都视为「未填」
  function normPrice(v) {
    return v === null || v === undefined || v === '' ? '' : String(v);
  }

  const pendingReads = new Map();
  let cloudQueue=Promise.resolve();
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  function api(method, path, body) {
    const accountToken=impToken||token;
    const run=async()=>{
      const attempts=method==='GET'?3:1;
      for(let attempt=0;attempt<attempts;attempt++){
        if(accountToken!==(impToken||token))throw new Error('登录账号发生变化');
        try{
          return await requestApi(method,path,body,accountToken);
        }catch(err){
          const retryable=err.network||[429,502,503,504].includes(err.status);
          if(!retryable||attempt===attempts-1||accountToken!==(impToken||token))throw err;
          await delay(400*(attempt+1));
        }
      }
    };
    const enqueue=()=>{
      if(!window.APP_CONFIG?.CLOUD)return run();
      // 云端 COS 使用单实例，限制浏览器内同时发起的请求。
      const request=cloudQueue.then(run);
      cloudQueue=request.catch(()=>{});
      return request;
    };
    if (method !== 'GET') {
      pendingReads.clear();
      return enqueue();
    }
    const key = JSON.stringify([accountToken, path]);
    if (!pendingReads.has(key)) {
      const request = enqueue().finally(() => {
        if (pendingReads.get(key) === request) pendingReads.delete(key);
      });
      pendingReads.set(key, request);
    }
    return pendingReads.get(key);
  }

  async function requestApi(method, path, body, t) {
    const headers = { 'Content-Type': 'application/json' };
    if (t) headers['Authorization'] = 'Bearer ' + t;
    const opts = { method, headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' };
    const controller=method==='GET'?new AbortController():null;
    const timer=controller?setTimeout(()=>controller.abort(),30000):null;
    if(controller)opts.signal=controller.signal;
    let res,data;
    try {
      res = await fetch(API + path, opts);
      try { data = await res.json(); } catch (e) {
        if(res.ok)throw e;
        data={};
      }
    } catch (e) {
      if(t!==(impToken||token))throw new Error('登录账号发生变化');
      const location=window.APP_CONFIG?.CLOUD?'云端':'本地';
      const err=new Error(controller?.signal.aborted?'连接'+location+'报价服务超时，请重试':'无法连接'+location+'报价服务，请检查网络或稍后重试');
      err.network=true;
      throw err;
    }finally{
      if(timer!==null)clearTimeout(timer);
    }
    if (t !== (impToken || token)) throw new Error('登录账号发生变化');
    if (!res.ok) {
      if (res.status === 401 && me && path !== '/api/login') doLogout(true);
      const err = new Error(data?.error || ('请求失败（' + res.status + '）')); err.status = res.status; throw err;
    }
    return data;
  }

  function copyText(text, btn) {
    const done = () => {
      if (!btn) return;
      const old = btn.textContent;
      btn.textContent = '已复制 ✓';
      setTimeout(() => (btn.textContent = old), 1200);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }

  function fallbackCopy(text, done) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* ignore */ }
    document.body.removeChild(ta);
    done();
  }

  // ---------- 登录 / 登出 ----------
  function setLoginPasswordVisible(visible) {
    $('#login-pass').type = visible ? 'text' : 'password';
    const toggle = $('#login-pass-toggle');
    const label = visible ? '隐藏密码' : '显示密码';
    toggle.dataset.visible = String(visible);
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
  }

  async function doLogin() {
    const btn = $('#login-btn');
    if (btn.disabled) return;
    const u = $('#login-user').value.trim();
    const p = $('#login-pass').value;
    if (!u || !p) {
      $('#login-err').textContent = '请输入账号和密码';
      $(u ? '#login-pass' : '#login-user').focus();
      return;
    }
    $('#login-err').textContent = '';
    setLoginPasswordVisible(false);
    btn.disabled = true;
    $('#login-btn-label').textContent = '正在登录…';
    $('#login-pass-toggle').disabled = true;
    try {
      const r = await api('POST', '/api/login', { username: u, password: p });
      token = r.token;
      localStorage.setItem('legendary_token', token);
      sessionStorage.removeItem('legendary_imp_token'); // 正式登录会覆盖模拟登录态
      impToken = '';
      me = { username: r.username, role: r.role, mustChange: !!r.mustChange };
      if (r.mustChange) { forceChangePassword(p); return; } // 仍用初始密码：必须先改密才能进入系统
      enterApp();
    } catch (e) {
      $('#login-err').textContent = e.message;
    } finally {
      btn.disabled = false;
      $('#login-btn-label').textContent = '登录';
      $('#login-pass-toggle').disabled = false;
    }
  }

  // 强制修改密码（未按安全规则设置过）：改成功前不进入系统
  function pwdPolicyClientError(pw) {
    const p = String(pw || '');
    if (p.length < 10) return '密码需至少 10 位';
    if (!/[a-z]/.test(p) || !/[A-Z]/.test(p)) return '密码需同时包含大写字母和小写字母';
    if (!/[0-9]/.test(p)) return '密码需包含数字';
    if (!/[^A-Za-z0-9]/.test(p)) return '密码需包含符号（如 !@#$% 等）';
    return '';
  }

  function forceChangePassword(prefillOld) {
    openModal('安全要求：密码检查');
    const body = $('#modal-body');
    body.appendChild(el('div', 'modal-hint', '为保障账号安全，密码需至少 10 位且同时包含大写字母、小写字母、数字和符号（如 !@#$%）。如你的当前密码已符合要求，输入后点「下一步」即可直接进入，无需修改；不符合则需设置一个符合规则的新密码。'));
    const iOld = el('input'); iOld.type = 'password'; iOld.placeholder = '当前密码'; iOld.value = prefillOld || '';
    body.appendChild(iOld);
    const rowNext = el('div', 'form-row');
    const bNext = el('button', 'primary', '下一步');
    rowNext.appendChild(bNext);
    body.appendChild(rowNext);
    // 第二步：当前密码不合规（或是初始/临时密码）→ 设置新密码
    const step2 = () => {
      const iNew = el('input'); iNew.type = 'password'; iNew.placeholder = '新密码（≥10位，含大小写字母+数字+符号）';
      const iNew2 = el('input'); iNew2.type = 'password'; iNew2.placeholder = '确认新密码';
      body.appendChild(iNew); body.appendChild(iNew2);
      const foot = el('div', 'form-row');
      const bOk = el('button', 'primary', '修改密码并进入系统');
      bOk.onclick = async () => {
        const np = iNew.value;
        const perr = pwdPolicyClientError(np);
        if (perr) { alert(perr); return; }
        if (np !== iNew2.value) { alert('两次输入的新密码不一致'); return; }
        if (np === iOld.value) { alert('新密码不能与当前密码相同'); return; }
        bOk.disabled = true;
        try {
          await api('POST', '/api/change-password', { oldPassword: iOld.value, newPassword: np });
          me.mustChange = false;
          closeModal();
          enterApp();
        } catch (e) { alert(e.message); }
        finally { bOk.disabled = false; }
      };
      foot.appendChild(bOk);
      body.appendChild(foot);
      iNew.focus();
    };
    bNext.onclick = async () => {
      bNext.disabled = true;
      try {
        const r = await api('POST', '/api/password-policy-check', { oldPassword: iOld.value });
        if (r && r.compliant) { // 当前密码已符合要求：免改，直接进入
          me.mustChange = false;
          closeModal();
          enterApp();
          return;
        }
        rowNext.remove();
        step2();
      } catch (e) { alert(e.message); }
      finally { bNext.disabled = false; }
    };
  }

  function doLogout(expired) {
    closeModal();
    resetUserData();
    cardsClear();
    $('#messages').replaceChildren();
    $('#dispatch-content').replaceChildren();
    token = '';
    me = null;
    chatContext = [];
    clearPicture();
    $('#input').value='';
    localStorage.removeItem('legendary_token');
    sessionStorage.removeItem('legendary_imp_token');
    impToken = '';
    $('#app-view').classList.add('hidden');
    $('#login-view').classList.remove('hidden');
    $('#login-pass').value = '';
    setLoginPasswordVisible(false);
    if (expired) $('#login-err').textContent = '登录已失效，请重新登录';
  }

  function enterApp() {
    $('#login-view').classList.add('hidden');
    $('#app-view').classList.remove('hidden');
    const who = $('#whoami');
    who.textContent = me.username;
    if (me.role === 'admin') {
      const b = el('span', 'badge', '管理员');
      who.appendChild(b);
      $('#btn-admin').classList.remove('hidden');
    } else {
      $('#btn-admin').classList.add('hidden');
    }
    // 模拟登录按需求与正常页面完全一致：不显示任何横幅/提示；桌面端用左下角「退出模拟」返回 admin
    $('#btn-exit-imp').classList.toggle('hidden', !impToken);
    resetUserData();
    newChat();
    loadHistory(); // 历史报价体积大，按需求不参与并行预取（避免压力过大），仅在登录时正常加载
    applyCachedPrefs(); // 先按本地缓存摆好侧栏顺序/开关（无闪动），云端确认紧随其后
    loadPrefs();
    prefetchAll();
    $('#input').focus();
  }

  function prefetchAll() {
    // 登录后限并发预取只读数据。
    const account = me;
    const queue=[loadStock,loadDispatch,loadPriceData];
    async function warm() {
      while (queue.length && account === me) {
        const load = queue.shift();
        try { await load(); } catch { /* 切页时重试 */ }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    const workers=window.APP_CONFIG?.CLOUD?1:3;
    for (let i = 0; i < workers; i++) warm();
    if (me && me.role === 'admin') {
      refreshDispatchHistory(); // admin 预取历史记录缓存（打开秒渲染）
      prefetchDispatchStats(); // admin 预取本月统计（打开秒渲染）
    }
  }

  async function prefetchDispatchStats() {
    // 预取默认区间（本月 1 日 ～ 今天）的统计，打开统计弹窗秒渲染
    if (dispatchStatsCache) return;
    const now = new Date();
    const from = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-01';
    const to = now.toLocaleDateString('sv-SE'); // 本地时区 YYYY-MM-DD
    try { dispatchStatsCache = { from, to, data: await api('POST', '/api/dispatch-stats', { from, to }) }; } catch (e) { /* 失败时打开弹窗仍会正常加载 */ }
  }
  function resetUserData() {
    stockData = null;
    stockBatchMode = null;
    stockEdits = {};
    stockDelSel = new Set();
    stockWhEdits = {};
    favUsers=null; dispatchData = null;
    dispatchHistory = null;
    dispatchStatsCache = null;
    priceData = null;
    priceTotal = [];
    priceMachineId = null;
    priceTotalMode = false;
    priceEdit = null;
    priceBatch = null;
    dragMachineId = null;
    history = [];
    $('#history-list').innerHTML = '';
    $('#history-search').value = '';
    $('#history-count').textContent = '';
    $('#price-content').innerHTML = '';
    $('#stock-content').innerHTML = '';
    $('#stock-info').innerHTML = '';
    showPage('chat');
  }

  // ---------- 对话 ----------
  function scrollBottom() {
    const m = $('#messages');
    m.scrollTop = m.scrollHeight;
  }

  function showWelcome() {
    const wrap = el('section', 'quote-start');
    wrap.append(el('div', 'quote-kicker', '传奇天地 · 报价工作台'), el('h2', '', '创建新报价'),
      el('p', '', window.APP_CONFIG?.CLOUD?'输入机型、配件规格和数量，生成双价格报价。':'本地模拟模式 · 输入机型和完整配件名，每行一项，数量用 ×2 表示。'));
    const links = el('div', 'quote-links');
    for (const [id, name] of [['btn-prices','查询配件价格'],['btn-history','查看历史报价']]) {
      const link = el('button', '', name + '  →');
      link.onclick = () => document.getElementById(id).click();
      links.appendChild(link);
    }
    wrap.appendChild(links);
    $('#messages').appendChild(wrap);
  }

  function newChat() {
    chatContext = [];
    clearPicture();
    $('#input').value='';
    cardsClear();
    $('#messages').innerHTML = '';
    showWelcome();
  }

  function cardsClear() {
    Object.keys(cards).forEach((k) => delete cards[k]);
  }

  function appendUserMsg(text) {
    $('#messages .quote-start')?.remove();
    const wrap = el('div', 'msg user');
    wrap.appendChild(el('div', 'bubble', text));
    $('#messages').appendChild(wrap);
    scrollBottom();
  }

  function appendTyping() {
    const wrap = el('div', 'msg assistant');
    const avatar = el('div', 'avatar', 'AI');
    const content = el('div', 'assistant-content');
    const t = el('div', 'typing');
    t.appendChild(el('i'));
    t.appendChild(el('i'));
    t.appendChild(el('i'));
    content.appendChild(t);
    wrap.appendChild(avatar);
    wrap.appendChild(content);
    $('#messages').appendChild(wrap);
    scrollBottom();
    return wrap;
  }

  function appendAssistantMsg(reply, quote) {
    const wrap = el('div', 'msg assistant');
    const avatar = el('div', 'avatar', 'AI');
    const content = el('div', 'assistant-content');
    if (reply) content.appendChild(el('div', 'reply-text', reply));
    if (quote) content.appendChild(buildQuoteCard(quote));
    if (!reply && !quote) content.appendChild(el('div', 'reply-text', '（空回复）'));
    wrap.appendChild(avatar);
    wrap.appendChild(content);
    $('#messages').appendChild(wrap);
    scrollBottom();
  }

  function setSending(on) {
    $('#send').disabled = on||preparing;
    $('#picture-pick').disabled = on;
    $('#picture-strip button').disabled = on;
  }

  function clearPicture(){
    pictureVersion++;picture='';preparing=false;
    const thumb=$('#picture-strip img');
    thumb.removeAttribute('src');thumb.classList.add('hidden');
    $('#picture-strip').classList.add('hidden');
    setSending(sending);
  }
  async function choosePicture(file){
    if(!file||sending)return;
    clearPicture();
    const version=pictureVersion,label=$('#picture-strip span');
    $('#picture-strip').classList.remove('hidden');
    preparing=true;setSending(false);label.textContent='正在处理图片…';
    try{
      if(!['image/jpeg','image/png','image/webp'].includes(file.type)||file.size>15*1024*1024)
        throw Error('请选择 15 MB 以内的 JPG、PNG 或 WebP 图片');
      const source=new Image(),url=URL.createObjectURL(file);
      try{source.src=url;await source.decode();}finally{URL.revokeObjectURL(url);}
      if(version!==pictureVersion)return;
      if(!source.naturalWidth||!source.naturalHeight||source.naturalWidth*source.naturalHeight>40000000)
        throw Error('图片尺寸过大，请裁剪后重试');
      const canvas=document.createElement('canvas'),size=Math.max(source.naturalWidth,source.naturalHeight);
      for(const limit of [2400,2000,1600,1280]){
        const scale=Math.min(1,limit/size);
        canvas.width=Math.max(1,Math.round(source.naturalWidth*scale));
        canvas.height=Math.max(1,Math.round(source.naturalHeight*scale));
        const ctx=canvas.getContext('2d');ctx.fillStyle='white';ctx.fillRect(0,0,canvas.width,canvas.height);
        ctx.drawImage(source,0,0,canvas.width,canvas.height);
        const jpeg=canvas.toDataURL('image/jpeg',.9);
        if(jpeg.startsWith('data:image/jpeg;base64,')&&jpeg.length<=1900000){picture=jpeg;break;}
      }
      if(!picture)throw Error('请裁剪配置区域后重试');
      const thumb=$('#picture-strip img');thumb.src=picture;thumb.classList.remove('hidden');
      label.textContent='发送后由 DeepSeek 识别配置，可补充文字。请先遮挡敏感信息。';
    }catch(e){if(version===pictureVersion)label.textContent='图片处理失败：'+e.message;}
    finally{if(version===pictureVersion){preparing=false;setSending(sending);}}
  }
  $('#picture-pick').onclick=()=>$('#picture-file').click();
  $('#picture-file').onchange=e=>{choosePicture(e.target.files[0]);e.target.value='';};
  $('#picture-strip button').onclick=clearPicture;
  $('#input').addEventListener('paste',e=>{
    const file=Array.from(e.clipboardData?.files||[]).find(f=>f.type.startsWith('image/'));
    if(file){e.preventDefault();choosePicture(file);}
  });
  async function send() {
    const ta=$('#input'),context=chatContext,account=me;
    let text=ta.value.trim();
    if((!text&&!picture)||sending||preparing)return;
    const image=picture,version=pictureVersion;
    const current=()=>context===chatContext&&me===account;
    sending = true;
    setSending(true);
    try {
      if(image){
        ta.readOnly=true;
        const label=$('#picture-strip span');label.textContent='正在识别机型、规格和数量…';
        try{
          const result=await api('POST','/api/quote-image',{image});
          if(!current()||version!==pictureVersion)return;
          if(!result.specs)throw Error('未获取配置，请确认后端版本');
          text=(text||'请按图片配置报价')+'\n图片识别结果：\n'+result.specs;
          clearPicture();
          if(result.uncertain||text.length>8000){
            ta.value=text;ta.dispatchEvent(new Event('input'));
            appendAssistantMsg('请核对输入框中的识别内容，补充模糊信息并控制在 8000 字以内，再发送报价。',null);
            return;
          }
        }catch(e){
          if(current()&&version===pictureVersion)label.textContent=e.status===404?'图片报价需要更新云函数，文字报价仍可使用。':e.message;
          return;
        }finally{ta.readOnly=false;}
      }
      ta.value='';ta.style.height='auto';
      appendUserMsg(text);
      const tip=appendTyping(),msg={role:'user',content:text};
      try{
        const r=await api('POST','/api/chat',{messages:[...context,msg]});
        if(!current())return;
        appendAssistantMsg(r.reply,r.quote||null);
        context.push(msg,{role:'assistant',content:r.contextSummary||r.reply||''});
      }catch(e){
        if(current()){
          appendAssistantMsg('出错了：'+e.message,null);
          if(!ta.value){ta.value=text;ta.dispatchEvent(new Event('input'));}
        }
      }finally{tip.remove();}
    } finally {
      sending = false;
      setSending(false);
      if(current()&&!$('#chat-page').classList.contains('hidden'))ta.focus();
    }
  }

  // ---------- 报价卡片 ----------
  function buildQuoteCard(quote) {
    const id = 'c' + (++cardSeq);
    const c = {
      id, quote,
      manual: {},      // 缺项手动填价 {name:{price,qty}}
      overrides: {},   // 改价（仅本次报价生效）{name: price}
      editing: null,   // 正在改价的行 {name, value}
      pre: null, tableWrap: null, totalEl: null,
      currentSimple: '', currentDetail: '',
    };
    cards[id] = c;

    const card = el('div', 'quote-card');
    card.dataset.cardId = id;

    const head = el('div', 'qc-head');
    head.appendChild(el('span', 'qc-machine',
      (quote.machineFamily || quote.machine) + (quote.machineVariant ? '（' + quote.machineVariant + '）' : '')));
    const total = el('span', 'qc-total', '合计：¥ ' + fmt(quote.total));
    total.dataset.role = 'total';
    head.appendChild(total);
    card.appendChild(head);
    c.totalEl = total;

    const tabs = el('div', 'qc-tabs');
    const tabSimple = el('button', 'qc-tab', '简洁版');
    const tabDetail = el('button', 'qc-tab active', '复杂版');
    tabs.appendChild(tabSimple);
    tabs.appendChild(tabDetail);
    card.appendChild(tabs);

    const paneSimple = el('div', 'qc-pane hidden');
    const pre = el('pre', 'simple-pre');
    paneSimple.appendChild(pre);
    const paneDetail = el('div', 'qc-pane');
    const tableWrap = el('div');
    tableWrap.style.overflowX='auto';
    paneDetail.appendChild(tableWrap);
    if (quote.missing && quote.missing.length) {
      paneDetail.appendChild(buildMissingSection(id, quote.missing));
    }
    card.appendChild(paneSimple);
    card.appendChild(paneDetail);
    c.pre = pre;
    c.tableWrap = tableWrap;
    // 渲染初始简洁版/复杂版（与后端格式一致）

    if (quote.checks && quote.checks.length) {
      const d = el('div', 'qc-checks');
      d.appendChild(el('div', 'qc-sub', '✅ 规则自查'));
      quote.checks.forEach((c) => d.appendChild(el('div', 'qc-line', '· ' + c)));
      card.appendChild(d);
    }
    if (quote.notes && quote.notes.length) {
      const d = el('div', 'qc-notes');
      d.appendChild(el('div', 'qc-sub', 'ℹ️ 提醒'));
      quote.notes.forEach((c) => d.appendChild(el('div', 'qc-line', '· ' + c)));
      card.appendChild(d);
    }

    const foot = el('div', 'qc-foot');
    const bCopyS = el('button', 'qc-btn', '复制简洁版');
    const bCopyD = el('button', 'qc-btn', '复制售价报价');
    const bSave = actionButton('保存到历史', 'save', 'qc-btn primary');
    bCopyS.onclick = () => copyText(c.currentSimple, bCopyS);
    bCopyD.onclick = () => copyText(c.currentDetail, bCopyD);
    bSave.onclick = () => saveCard(id, bSave);
    foot.appendChild(bCopyS);
    foot.appendChild(bCopyD);
    foot.appendChild(downloadButton('售价报价',()=>c.saleRows));
    bSave.lastChild.nodeValue=quote.costQuote?'保存双价到历史':'保存到历史';
    foot.appendChild(bSave);
    if(quote.costQuote){
      c.costs=new Map(quote.costQuote.items.map(i=>[i.name,i.price]));
      foot.append(downloadButton('成本报价',()=>c.costRows));
    }
    card.appendChild(foot);
    recomputeCard(id);

    tabSimple.onclick = () => {
      tabSimple.classList.add('active'); tabDetail.classList.remove('active');
      paneSimple.classList.remove('hidden'); paneDetail.classList.add('hidden');
    };
    tabDetail.onclick = () => {
      tabDetail.classList.add('active'); tabSimple.classList.remove('active');
      paneDetail.classList.remove('hidden'); paneSimple.classList.add('hidden');
    };

    return card;
  }

  function costCell(row,tag,value){
    const cell=el(tag,'num',value);
    cell.style.userSelect='none';
    cell.style.whiteSpace='nowrap';
    cell.style.borderLeft='1px solid #e9e5e3';
    row.append(cell);
    return cell;
  }

  function buildDetailTable(items, total, costQuote) {
    const tbl = el('table');
    const thead = el('thead');
    const trh = el('tr');
    ['配件', '售价', '数量', '售价小计'].forEach((h, i) => {
      const th = el('th', i >= 1 ? 'num' : '', h);
      trh.appendChild(th);
    });
    if(costQuote)costCell(trh,'th','成本价');
    thead.appendChild(trh);
    tbl.appendChild(thead);
    const tbody = el('tbody');
    (items || []).forEach((it,index) => {
      const tr = el('tr');
      tr.appendChild(el('td', '', it.name));
      tr.appendChild(el('td', 'num', fmt(it.price)));
      tr.appendChild(el('td', 'num', '×' + it.qty));
      tr.appendChild(el('td', 'num', fmt(it.subtotal)));
      if(costQuote)costCell(tr,'td',fmt(costQuote.items[index]?.price));
      tbody.appendChild(tr);
    });
    {
      const trT = el('tr', 'qc-total-row');
      const tdT = el('td', 'qc-total-label', '合计金额');
      tdT.colSpan = 3;
      trT.appendChild(tdT);
      trT.appendChild(el('td', 'num qc-total-num', fmt(total)));
      if(costQuote)costCell(trT,'td','成本 '+fmt(costQuote.total));
      tbody.appendChild(trT);
    }
    tbl.appendChild(tbody);
    return tbl;
  }

  function buildMissingSection(cardId, missing) {
    const sec = el('div', 'qc-missing');
    sec.appendChild(el('div', 'qc-sub warn', '⚠️ 缺项（知识库中无价格，填价后将计入简洁版、复杂版表格与合计）'));
    missing.forEach((m) => {
      const row = el('div', 'missing-row');
      row.appendChild(el('span', 'm-name', m.name + (m.reason ? '（' + m.reason + '）' : '')));
      const qty = el('input', 'm-input');
      qty.type = 'number'; qty.min = '1'; qty.value = '1'; qty.title = '数量';
      const price = el('input', 'm-input');
      price.type = 'number'; price.min = '0'; price.placeholder = '单价'; price.title = '单价';
      const update = () => updateManual(cardId, m.name, price.value, qty.value);
      qty.oninput = update;
      price.oninput = update;
      row.appendChild(qty);
      row.appendChild(price);
      sec.appendChild(row);
    });
    return sec;
  }

  function updateManual(cardId, name, priceVal, qtyVal) {
    const c = cards[cardId];
    if (!c) return;
    const price = Math.max(0, Number(priceVal) || 0);
    const qty = Math.max(1, parseInt(qtyVal, 10) || 1);
    if (priceVal.trim()!=="" && price>=0) c.manual[name] = { price, qty };
    else delete c.manual[name];
    recomputeCard(cardId);
  }

  function manualEntries(c) {
    return Object.keys(c.manual).map((name) => {
      const m = c.manual[name];
      return { name, note: '手动填价', price: m.price, qty: m.qty, subtotal:m.price==null?null:Math.round(m.price*m.qty*100)/100 };
    });
  }

  // 目录件按「本次改价」计算生效单价（知识库价格本身不变）
  function effectiveItems(c) {
    return (c.quote.items || []).map((i) => {
      const overridden = c.overrides && c.overrides[i.name] !== undefined;
      const price = overridden ? c.overrides[i.name] : i.price;
      return Object.assign({}, i, { price, subtotal: price==null?null:Math.round(price*i.qty*100)/100, overridden });
    });
  }

  function originalPrice(c, name) {
    const it = (c.quote.items || []).find((i) => i.name === name);
    return it ? it.price : null;
  }

  // 单价/数量就地编辑：点击单元格直接进入输入状态（Enter/失焦保存，Esc 取消），目录件与手动件都支持
  function startEditCell(c, row, field) {
    c.nameEditing = null;
    c.editing = { name: row.name, field, value: field === 'qty' ? String(row.qty) : String(row.price??'') };
    renderCardTable(c);
  }

  function confirmEditCell(c) {
    if (!c.editing) return;
    const e = c.editing;
    c.editing = null; // 先清状态，防止 Enter 与失焦双重提交
    const num = Number(String(e.value).trim());
    const arr = c.quote.items || [];
    const k = arr.findIndex((i) => i.name === e.name);
    const isCatalog = k >= 0;
    if (e.field === 'qty') {
      const v = parseInt(e.value, 10);
      if (!isFinite(v) || v < 1) { renderCardTable(c); return; } // 非法数量视为取消
      if (isCatalog) arr[k].qty = v;
      else if (c.manual[e.name]) c.manual[e.name].qty = v;
    } else {
      if (String(e.value).trim() === '' || !isFinite(num) || num < 0) { renderCardTable(c); return; } // 非法价格视为取消
      if (isCatalog) {
        const orig = originalPrice(c, e.name);
        if (orig !== null && num === orig) delete c.overrides[e.name]; // 改回原价 = 取消改价
        else c.overrides[e.name] = num; // 仅本次报价生效，不改知识库价格
      } else if (c.manual[e.name]) {
        c.manual[e.name].price = num;
      }
    }
    recomputeCard(c.id);
  }

  function cancelEditCell(c) {
    c.editing = null;
    renderCardTable(c);
  }

  // 报价卡里替换配件：点配件名 → 输入关键词模糊搜索目录 → 点选即替换（数量保留）
  function pickSuggestion(c, oldName, s) {
    const arr = c.quote.items || [];
    const k = arr.findIndex((i) => i.name === oldName);
    c.nameEditing = null;
    if (k < 0) { renderCardTable(c); return; }
    const qty = arr[k].qty;
    arr[k] = {
      name: s.name, short: s.name, category: s.category || 'other', qty,
      price: s.price, note: s.note || '', subtotal: s.price==null?null:s.price*qty,
    };
    if (c.overrides) delete c.overrides[oldName]; // 换配件后旧改价不再适用
    recomputeCard(c.id);
  }

  // 报价卡里删除一行配件（目录件与手动填价行都可以删）
  function deleteCardRow(c, row) {
    if (!confirm('从本次报价中删除「' + row.name + '」？')) return;
    if (row.manual) {
      delete c.manual[row.name];
    } else {
      c.quote.items = (c.quote.items || []).filter((i) => i.name !== row.name);
      if (c.overrides) delete c.overrides[row.name];
    }
    recomputeCard(c.id);
  }

  // 复杂版表格（可改价）：每行带「改价/插入/删除」，仅影响本次报价
  function buildEditableTable(c) {
    const rows = effectiveItems(c).concat(manualEntries(c));
    const total = sumQuote(rows);
    const tbl = el('table');
    const thead = el('thead');
    const trh = el('tr');
    ['配件', '售价', '数量', '售价小计', '操作'].forEach((h, i) => {
      const th = el('th', i >= 1 && i <= 3 ? 'num' : (i === 4 ? 'op-col' : ''), h);
      trh.appendChild(th);
    });
    if(c.costs)costCell(trh,'th','成本价');
    thead.appendChild(trh);
    tbl.appendChild(thead);
    const tbody = el('tbody');

    // 「插入配件」输入行：点某行的「插入」后显示在该行下方（可搜目录，也可自定义名称手填价）
    let addRowPlaced = false;
    const appendAddRow = () => {
      addRowPlaced = true;
      const tr = el('tr', 'add-row');
      const tdN = el('td');
      const wrap = el('div', 'fz-wrap');
      const inN = el('input', 'edit-input fz-input');
      inN.type = 'text';
      inN.placeholder = '配件名：可搜索目录，也可自定义';
      inN.value = c.adding.name;
      const list = el('div', 'fz-list hidden');
      const renderList = () => {
        list.innerHTML = '';
        const sugs = c.adding.suggestions || [];
        // 搜索不准时的两种出路：总表里有 → 浏览总表选一个；总表里没有 → 自定义加入
        const addBtn = el('button', 'fz-add-custom', '➕ 把「' + (c.adding.name || '').trim() + '」按上方单价/数量加入本次报价');
        addBtn.type = 'button';
        addBtn.onmousedown = (e) => { e.preventDefault(); confirmAdd(c); };
        const tpBtn = el('button', 'fz-add-custom', '📚 从总表中加入…（浏览总表全部配件）');
        tpBtn.type = 'button';
        tpBtn.onmousedown = (e) => { e.preventDefault(); openTotalPicker(c, 'add'); };
        if (!sugs.length) {
          if ((c.adding.name || '').trim()) {
            list.classList.remove('hidden');
            list.appendChild(el('div', 'fz-hint', '未匹配到目录配件：'));
            list.appendChild(tpBtn);
            list.appendChild(addBtn);
          } else {
            list.classList.add('hidden');
          }
          return;
        }
        list.classList.remove('hidden');
        sugs.forEach((s) => {
          const opt = el('div', 'fz-item', s.name);
          opt.appendChild(el('span', 'fz-price', '¥' + fmt(s.price)));
          opt.onmousedown = (e) => { e.preventDefault(); pickAddSuggestion(c, s); };
          list.appendChild(opt);
        });
        if ((c.adding.name || '').trim()) {
          list.appendChild(tpBtn);
          list.appendChild(addBtn);
        }
      };
      inN.oninput = () => {
        c.adding.name = inN.value;
        c.adding.picked = null;
        if (c.adding.timer) clearTimeout(c.adding.timer);
        c.adding.timer = setTimeout(async () => {
          try {
            const r = await api('GET', '/api/catalog-search?machine=' +
              encodeURIComponent(c.quote.machine) + '&q=' + encodeURIComponent(c.adding.name));
            c.adding.suggestions = r.items || [];
          } catch (e) { c.adding.suggestions = []; }
          renderList();
        }, 200);
      };
      inN.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); confirmAdd(c); } };
      wrap.appendChild(inN);
      wrap.appendChild(list);
      tdN.appendChild(wrap);
      tr.appendChild(tdN);

      const tdP = el('td', 'num');
      const inP = el('input', 'edit-input');
      inP.type = 'number';
      inP.min = '0';
      inP.placeholder = '单价';
      inP.value = c.adding.price;
      inP.oninput = () => { c.adding.price = inP.value; c.adding.picked = null; };
      tdP.appendChild(inP);
      tr.appendChild(tdP);

      const tdQ = el('td', 'num');
      const inQ = el('input', 'edit-input');
      inQ.type = 'number';
      inQ.min = '1';
      inQ.value = String(c.adding.qty || 1);
      inQ.oninput = () => { c.adding.qty = inQ.value; };
      tdQ.appendChild(inQ);
      tr.appendChild(tdQ);

      tr.appendChild(el('td', 'num', ''));
      const tdO = el('td', 'op-col');
      const ok = el('button', 'btn-edit ok', '确定');
      ok.onclick = () => confirmAdd(c);
      const cancel = el('button', 'btn-edit', '取消');
      cancel.onclick = () => { c.adding = null; renderCardTable(c); };
      tdO.appendChild(ok);
      tdO.appendChild(document.createTextNode(' '));
      tdO.appendChild(cancel);
      tr.appendChild(tdO);
      if(c.costs)costCell(tr,'td','');
      tbody.appendChild(tr);
      setTimeout(() => { inN.focus(); }, 0);
    };

    rows.forEach((row) => {
      const tr = el('tr');

      // 配件名列：点击可改（模糊搜索目录后点选替换），手动填价行不可改
      const tdName = el('td', 'qc-name-cell');
      const editingName = !!(c.nameEditing && c.nameEditing.oldName === row.name && !row.manual);
      if (editingName) {
        const wrap = el('div', 'fz-wrap');
        const input = el('input', 'edit-input fz-input');
        input.type = 'text';
        input.value = c.nameEditing.value;
        const list = el('div', 'fz-list hidden');
        const renderList = () => {
          list.innerHTML = '';
          const sugs = c.nameEditing.suggestions || [];
          // 搜索不准时的两种出路：总表里有 → 浏览总表选一个替换；总表里没有 → 自定义替换
          const addBtn = el('button', 'fz-add-custom', '➕ 用「' + (c.nameEditing.value || '').trim() + '」替换该配件（保留数量与改价）');
          addBtn.type = 'button';
          addBtn.onmousedown = (e) => { e.preventDefault(); commitCustomName(c, row.name, c.nameEditing.value); };
          const tpBtn = el('button', 'fz-add-custom', '📚 从总表中选择替换…（浏览总表全部配件）');
          tpBtn.type = 'button';
          tpBtn.onmousedown = (e) => { e.preventDefault(); openTotalPicker(c, 'rename', row.name); };
          if (!sugs.length) {
            // 没有匹配：显示提示（按 Enter 保存自定义），不隐藏下拉
            if ((c.nameEditing.value || '').trim()) {
              list.classList.remove('hidden');
              list.appendChild(el('div', 'fz-hint', '未匹配到目录配件：'));
              list.appendChild(tpBtn);
              list.appendChild(addBtn);
            } else {
              list.classList.add('hidden');
            }
            return;
          }
          list.classList.remove('hidden');
          sugs.forEach((s) => {
            const opt = el('div', 'fz-item', s.name);
            opt.appendChild(el('span', 'fz-price', '¥' + fmt(s.price)));
            opt.onmousedown = (e) => { e.preventDefault(); pickSuggestion(c, row.name, s); };
            list.appendChild(opt);
          });
          if ((c.nameEditing.value || '').trim()) {
            list.appendChild(tpBtn);
            list.appendChild(addBtn);
          }
        };
        input.oninput = () => {
          c.nameEditing.value = input.value;
          if (c.nameEditing.timer) clearTimeout(c.nameEditing.timer);
          c.nameEditing.timer = setTimeout(async () => {
            try {
              const r = await api('GET', '/api/catalog-search?machine=' +
                encodeURIComponent(c.quote.machine) + '&q=' + encodeURIComponent(c.nameEditing.value));
              c.nameEditing.suggestions = r.items || [];
            } catch (e) { c.nameEditing.suggestions = []; }
            renderList();
          }, 200);
        };
        input.onkeydown = (e) => {
          if (e.key === 'Enter') {
            // 模糊匹配不到也允许保存：按 Enter 即用输入内容作为自定义配件名
            e.preventDefault();
            commitCustomName(c, row.name, input.value);
          }
          if (e.key === 'Escape') { e.preventDefault(); c.nameEditing = null; renderCardTable(c); }
        };
        wrap.appendChild(input);
        wrap.appendChild(list);
        tdName.appendChild(wrap);
        setTimeout(() => { input.focus(); input.select(); }, 0);
        renderList();
      } else {
        const nameSpan = el('span', row.manual ? '' : 'qc-name-editable', row.name);
        if (!row.manual) {
          nameSpan.title = '点击修改配件（输入关键词模糊搜索目录）';
          nameSpan.onclick = () => {
            c.nameEditing = { oldName: row.name, value: row.name, suggestions: [], timer: null };
            renderCardTable(c);
          };
        }
        tdName.appendChild(nameSpan);
      }
      tr.appendChild(tdName);

      const tdPrice = el('td', 'num');
      const isEditing = !!(c.editing && c.editing.name === row.name);
      if (isEditing && c.editing.field === 'price') {
        const input = el('input', 'edit-input');
        input.type = 'number';
        input.min = '0';
        input.value = c.editing.value;
        input.oninput = () => { c.editing.value = input.value; };
        input.onkeydown = (e) => {
          if (e.key === 'Enter') { e.preventDefault(); confirmEditCell(c); }
          if (e.key === 'Escape') { e.preventDefault(); cancelEditCell(c); }
        };
        input.onblur = () => confirmEditCell(c);
        tdPrice.appendChild(input);
        setTimeout(() => { input.focus(); input.select(); }, 0);
      } else {
        const pSpan = el('span', 'cell-edit', fmt(row.price));
        pSpan.title = '点击修改单价（仅本次报价生效）';
        pSpan.onclick = () => startEditCell(c, row, 'price');
        tdPrice.appendChild(pSpan);
      }
      tr.appendChild(tdPrice);

      const tdQty = el('td', 'num');
      if (isEditing && c.editing.field === 'qty') {
        const input = el('input', 'edit-input');
        input.type = 'number';
        input.min = '1';
        input.value = c.editing.value;
        input.oninput = () => { c.editing.value = input.value; };
        input.onkeydown = (e) => {
          if (e.key === 'Enter') { e.preventDefault(); confirmEditCell(c); }
          if (e.key === 'Escape') { e.preventDefault(); cancelEditCell(c); }
        };
        input.onblur = () => confirmEditCell(c);
        tdQty.appendChild(input);
        setTimeout(() => { input.focus(); input.select(); }, 0);
      } else {
        const qSpan = el('span', 'cell-edit', '×' + row.qty);
        qSpan.title = '点击修改数量';
        qSpan.onclick = () => startEditCell(c, row, 'qty');
        tdQty.appendChild(qSpan);
      }
      tr.appendChild(tdQty);

      tr.appendChild(el('td', 'num', fmt(row.subtotal)));

      const tdOp = el('td', 'op-col');
      if (editingName) {
        const cancel = el('button', 'btn-edit', '取消');
        cancel.onclick = () => { c.nameEditing = null; renderCardTable(c); };
        tdOp.appendChild(cancel);
      } else if (isEditing) {
        const ok = el('button', 'btn-edit ok', '确定');
        ok.onclick = () => confirmEditCell(c);
        const cancel = el('button', 'btn-edit', '取消');
        cancel.onclick = () => cancelEditCell(c);
        tdOp.appendChild(ok);
        tdOp.appendChild(document.createTextNode(' '));
        tdOp.appendChild(cancel);
      } else if (!row.manual) {
        const ins = el('button', 'btn-edit', '插入');
        ins.title = '在这行下面插入一个新配件';
        ins.onclick = () => {
          c.adding = { name: '', qty: 1, price: '', picked: null, suggestions: [], timer: null, after: row.name };
          renderCardTable(c);
        };
        const del = el('button', 'btn-edit danger', '删除');
        del.onclick = () => deleteCardRow(c, row);
        tdOp.appendChild(ins);
        tdOp.appendChild(document.createTextNode(' '));
        tdOp.appendChild(del);
      } else {
        const ins = el('button', 'btn-edit', '插入');
        ins.title = '在这行下面插入一个新配件';
        ins.onclick = () => {
          c.adding = { name: '', qty: 1, price: '', picked: null, suggestions: [], timer: null, after: row.name };
          renderCardTable(c);
        };
        const del = el('button', 'btn-edit danger', '删除');
        del.onclick = () => deleteCardRow(c, row);
        tdOp.appendChild(el('span', 'op-hint', '手动 '));
        tdOp.appendChild(ins);
        tdOp.appendChild(document.createTextNode(' '));
        tdOp.appendChild(del);
      }
      tr.appendChild(tdOp);
      if(c.costs){
        const cell=costCell(tr,'td','');
        if(me.role!=='admin')cell.textContent=fmt(c.costs.get(row.name));
        else cell.append(priceButton(c.costs.get(row.name),n=>{
          c.costs.set(row.name,n);
          recomputeCard(c.id);
        }));
      }
      tbody.appendChild(tr);
      // 行级插入：在点击「插入」的那行下面显示输入行
      if (c.adding && c.adding.after === row.name) appendAddRow();
    });
    if (c.adding && !addRowPlaced) appendAddRow(); // 兜底：引用行不存在时显示在末尾

    // 合计金额行：所有配件之下
    const trT = el('tr', 'qc-total-row');
    const tdT = el('td', 'qc-total-label', '合计金额');
    tdT.colSpan = 3;
    trT.appendChild(tdT);
    trT.appendChild(el('td', 'num qc-total-num', '¥' + fmt(total)));
    trT.appendChild(el('td', ''));
    if(c.costs)costCell(trT,'td','成本 '+fmt(c.costTotal));
    tbody.appendChild(trT);

    tbl.appendChild(tbody);
    return tbl;
  }

  // 把某行改名保存为自定义配件（目录里没有也能存）：转为手动填价行，价格沿用当前价
  function commitCustomName(c, oldName, rawName) {
    const newName = String(rawName || '').trim();
    if (!newName || newName === oldName) { c.nameEditing = null; renderCardTable(c); return; }
    const arr = c.quote.items || [];
    const k = arr.findIndex((i) => i.name === oldName);
    if (k >= 0) {
      const it = arr[k];
      const price = (c.overrides && c.overrides[oldName] !== undefined) ? c.overrides[oldName] : it.price;
      arr.splice(k, 1);
      if (c.overrides) delete c.overrides[oldName];
      c.manual[newName] = { qty: it.qty, price };
    }
    c.nameEditing = null;
    recomputeCard(c.id);
  }

  // 补配件：点选目录建议 → 按目录价加入；自定义名 → 按手填价加入
  function pickAddSuggestion(c, s) {
    c.adding.name = s.name;
    c.adding.price = String(s.price != null ? s.price : '');
    c.adding.picked = s;
    confirmAdd(c);
  }

  // 从总表选择配件加入本次报价（搜索不准但总表里有时用）：mode 'add'=新增一行 / 'rename'=替换某行
  async function openTotalPicker(c, mode, oldName) {
    if (!priceTotal || !priceTotal.length) await loadPriceData(); // 报价页可能还没加载过目录
    openModal('从总表选择配件');
    const body = $('#modal-body');
    body.appendChild(el('div', 'modal-hint',
      mode === 'add'
        ? '在总表中找到想要的配件，点一下即按总表价加入本次报价（不影响总表）。'
        : '在总表中找到想要的配件，点一下即替换该配件（保留数量；本次改价失效）。'));
    const inQ = el('input', 'edit-input wide');
    inQ.type = 'text';
    inQ.placeholder = '在总表中搜索（名称/简称/描述）';
    const listBox = el('div', 'imp-list total-pick-list');
    body.appendChild(inQ);
    body.appendChild(listBox);
    const renderL = () => {
      listBox.innerHTML = '';
      const kw = inQ.value.trim().toLowerCase();
      const rows = priceTotal.filter((t) => !kw ||
        ((t.name + ' ' + (t.short || '') + ' ' + (t.note || '')).toLowerCase().includes(kw)));
      if (!rows.length) {
        listBox.appendChild(el('div', 'modal-hint', '总表中没有匹配的配件——关闭本窗，用下拉里的「把输入内容加入本次报价」自定义。'));
        return;
      }
      const groups = [];
      CAT_ORDER.forEach((cat) => {
        const list = rows.filter((t) => (t.category || 'other') === cat);
        list.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'));
        if (list.length) groups.push([CAT_LABELS[cat] || cat, list]);
      });
      rows.filter((t) => CAT_ORDER.indexOf(t.category || 'other') === -1).forEach((t) => {
        groups.push([t.category || 'other', [t]]);
      });
      groups.forEach(([label, list]) => {
        listBox.appendChild(el('div', 'imp-group', label));
        list.forEach((t) => {
          const r = el('div', 'imp-row total-pick-row');
          const lab = el('label', '', t.name);
          lab.onmousedown = (e) => { e.preventDefault(); pickTotal(c, mode, oldName, t); };
          r.appendChild(lab);
          r.appendChild(el('span', 'fz-price', t.price === null || t.price === undefined ? '—' : '¥' + fmt(t.price)));
          listBox.appendChild(r);
        });
      });
    };
    inQ.oninput = () => renderL();
    renderL();
    setTimeout(() => { inQ.focus(); }, 0);
  }

  function pickTotal(c, mode, oldName, t) {
    closeModal();
    const s = { name: t.name, category: t.category || 'other', price: t.price, note: t.note || '' };
    if (mode === 'add') {
      c.adding = c.adding || { name: '', qty: 1, price: '', picked: null, suggestions: [], timer: null, after: null };
      pickAddSuggestion(c, s); // 按总表价加入本次报价（数量沿用输入行的数量）
    } else {
      pickSuggestion(c, oldName, s); // 替换该配件（保留数量）
    }
  }

  function confirmAdd(c) {
    const name = String(c.adding.name || '').trim();
    if (!name) { alert('请填写配件名（可搜索目录或自定义）'); return; }
    const qty = Math.max(1, parseInt(c.adding.qty, 10) || 1);
    const after = c.adding.after || null;
    if (c.adding.picked && c.adding.picked.name === name) {
      const s = c.adding.picked;
      const newItem = { name: s.name, short: s.name, category: s.category || 'other', qty, price: s.price, note: s.note || '' };
      c.quote.items = c.quote.items || [];
      // 插在引用行（目录件）的下面
      const k = after ? c.quote.items.findIndex((i) => i.name === after) : -1;
      if (k >= 0) c.quote.items.splice(k + 1, 0, newItem);
      else c.quote.items.push(newItem);
    } else {
      const entry = {qty,price:String(c.adding.price??'').trim()===''?null:Math.max(0,Number(c.adding.price))};
      if (after && c.manual[after]) {
        // 引用行是手动件：保持手动件之间的先后顺序，插在它后面
        const next = {};
        Object.keys(c.manual).forEach((k) => {
          next[k] = c.manual[k];
          if (k === after) next[name] = entry;
        });
        c.manual = next;
      } else {
        c.manual[name] = entry; // 手动件统一显示在目录件之后
      }
    }
    c.adding = null;
    recomputeCard(c.id);
  }

  function renderCardTable(c) {
    if (!c.tableWrap) return;
    c.tableWrap.innerHTML = '';
    c.tableWrap.appendChild(buildEditableTable(c));
  }

  // 缺项填价/改价后：重算合计，并同步进简洁版文字与复杂版表格
  function recomputeCard(cardId) {
    const c = cards[cardId];
    if (!c) return;
    const manual = manualEntries(c);
    const items = effectiveItems(c);
    const all=items.concat(manual);
    const total=sumQuote(all)??'待定';
    c.saleRows=quoteRows(all);
    if(c.costs){
      const costs=all.map(i=>{
        const item=priceData?.find(m=>m.id===c.quote.machine)?.items.find(x=>x.name===i.name);
        const price=c.costs.has(i.name)?c.costs.get(i.name):item?.costPrice??priceTotal.find(t=>t.name===i.name)?.costPrice??null;
        c.costs.set(i.name,price);
        return {...i,price,subtotal:price==null?null:Math.round(i.qty*price*100)/100};
      });
      c.costRows=quoteRows(costs);
      c.costTotal=sumQuote(costs);
    }
    // 简洁版：目录件用简称，缺项用名称，空格分隔 + 总价行
    const parts = items.map((i) => (i.qty > 1 ? i.short + '×' + i.qty : i.short));
    manual.forEach((m) => parts.push(m.qty > 1 ? m.name + '×' + m.qty : m.name));
    c.currentSimple = parts.join(' ') + '\n总价：' + total;
    if (c.pre) c.pre.textContent = c.currentSimple;

    // 复杂版表格（含改价与缺项行）
    renderCardTable(c);

    // 复杂版复制用 TSV（制表符分隔，粘贴进 Excel/WPS 自动分列成表格），不含备注列
    c.currentDetail = c.saleRows.map(r=>r.join('\t')).join('\n');

    if (c.totalEl) c.totalEl.textContent = '售价合计：¥ ' + (total==='待定'?total:fmt(total));
  }

  // 保存报价：先问一句「这份报价给谁」，便于历史记录按客户查找
  function saveCard(cardId, btn) {
    const c = cards[cardId];
    if (!c) return;
    openModal('保存报价到历史');
    const body = $('#modal-body');
    body.appendChild(el('div', 'modal-hint', '记录这份报价是给谁的（客户/单位名称），便于以后按客户查找；可留空。'));
    const row = el('div', 'form-row item-field');
    row.appendChild(el('label', '', '客户'));
    const inClient = el('input', 'edit-input wide');
    inClient.type = 'text';
    inClient.maxLength = 60;
    inClient.placeholder = '如：济南某某科技有限公司';
    row.appendChild(inClient);
    body.appendChild(row);
    const btns = el('div', 'form-row');
    const ok = el('button', 'btn-edit ok', '保存');
    const cancel = el('button', 'btn-edit', '取消');
    btns.appendChild(ok);
    btns.appendChild(document.createTextNode(' '));
    btns.appendChild(cancel);
    body.appendChild(btns);
    cancel.onclick = closeModal;
    ok.onclick = async () => {
      const clientName = inClient.value.trim();
      closeModal();
      btn.disabled = true;
      btn.lastChild.nodeValue = '保存中…';
      try {
        await api('POST', '/api/history', {
          clientName,
          text: (c.quote.requirement && c.quote.requirement.summary) || '',
          machine: c.quote.machine,
          machineVariant: c.quote.machineVariant,
          items:collectCardItems(c).map((r,index)=>({...r,override:true,price:c.saleRows[index+1][1]==='待定'?null:c.saleRows[index+1][1],...(c.costs?{costPrice:c.costs.get(r.name)}:{})})),
          missing: c.quote.missing || [],
        });
        btn.lastChild.nodeValue = '已保存 ✓';
        loadHistory();
      } catch (e) {
        alert('保存失败：' + e.message);
        btn.disabled = false;
        btn.lastChild.nodeValue = '保存到历史';
      }
    };
    setTimeout(() => { inClient.focus(); }, 0);
  }

  // 收集本次报价的配件（目录件 + 手动件），供服务端按生效价重渲染
  function collectCardItems(c) {
    const items = effectiveItems(c).map((i) => {
      const o = { name: i.name, qty: i.qty };
      if (i.overridden) { o.price = i.price; o.override = true; } // 改价仅本次生效，随本次报价入库
      return o;
    });
    Object.keys(c.manual).forEach((name) => {
      const m = c.manual[name];
      items.push({ name, qty: m.qty, price: m.price });
    });
    return items;
  }

  // ---------- 历史 ----------
  // ---------- 库存表（独立于报价/LLM） ----------
  // ROLE_LABELS 已退役：岗位仅作历史模板标签显示（roleText），不再参与任何权限判断
  let stockData = null;      // GET /api/stock 结果：{items, lastImportAt, lastImportBy, lastPriceChangeAt, lastPriceChangeBy, canSeePrice, canImport, canExport, canEdit}
  let stockBatchMode = null; // null | 'edit'（admin：整行改+标记删除） | 'wh'（库存导出员：仅改备注库房）
  let stockQtySort = null;   // null | 'desc' | 'asc'：点击「库存量」表头切换排序（仅普通浏览模式）
  let stockNameSort = null;  // null | 'desc' | 'asc'：点击「货品名称」表头切换排序（中文拼音序；与库存量排序互斥）
  let stockEdits = {};       // 批量修改进行中的整行副本 {原始货品名称: {name, qty, cost, price, note, wh}}
  let stockDelSel = new Set(); // 批量删除勾选
  let stockWhEdits = {};     // 导出员的库房备注编辑副本 {原始货品名称: 新wh}

  async function loadStock() {
    const box = $('#stock-content');
    if (stockData) { renderStockPage(); refreshStock(); return; } // 缓存秒开 + 后台静默刷新
    box.innerHTML = '';
    box.appendChild(el('div', 'modal-hint', '加载中…'));
    try {
      stockData = await api('GET', '/api/stock');
    } catch (e) {
      box.innerHTML = '';
      box.appendChild(el('div', 'modal-hint', '加载失败：' + e.message));
      return;
    }
    renderStockPage();
  }

  function refreshStock() {
    api('GET', '/api/stock').then((d) => { stockData = d; renderStockPage(); }).catch(() => {});
  }

  function stockFiltered() {
    const kw = ($('#stock-search').value || '').trim().toLowerCase();
    const items = (stockData && stockData.items) || [];
    if (!kw) return items;
    return items.filter((it) => String(it.name).toLowerCase().indexOf(kw) !== -1
      || String(it.note || '').toLowerCase().indexOf(kw) !== -1);
  }

  function fmtQty(n) { const x = Number(n) || 0; return Number.isInteger(x) ? x.toLocaleString('zh-CN') : String(x); }
  function fmtCost(n) { if(n==null)return "待定"; const x = Number(n) || 0; return x.toLocaleString('zh-CN', { maximumFractionDigits: 4 }); } // 千分位分隔（如 1,234.5）
  function fmtSale(p) {
    const s = String(p == null ? '' : p).trim();
    if (s === '') return '—'; // 价格列不带人民币符号；数字统一千分位分隔
    const n = Number(s);
    if (Number.isFinite(n)) return n.toLocaleString('zh-CN', { maximumFractionDigits: 4 });
    return s; // 非数字内容原样显示
  }

  const actionIcons = {
    'add': 'M12 4v16M4 12h16',
    'edit': 'M14 6l4 4M4 20l4-1L21 6l-4-4L4 15zM13 20h8',
    'upload': 'M12 16V3M7 8l5-5 5 5M4 14v6h16v-6',
    'download': 'M12 3v13M7 11l5 5 5-5M4 14v6h16v-6',
    'report': 'M4 3h16v18H4zM8 16v-4m4 4V7m4 9v-6',
    'save': 'M4 3h12l5 5v13H3V3zM8 3v6h8V3M8 21v-7h8v7',
    'people': 'M15 20v-2a6 5 0 0 0-12 0v2M9 4a3.5 3.5 0 1 0 .01 0M16 4a3.5 3.5 0 0 1 0 7M17 14q5 1 4 6',
    'remove': 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
    'find': 'M10 3a7 7 0 1 0 .01 0M15 15l6 6',
    'folder': 'M2 5h8l2 2h10v13H2z',
    'back': 'M20 12H4l6-6M4 12l6 6',
    'history': 'M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2',
    'mail': 'M2 5h20v14H2zM2 5l10 8L22 5',
    'close': 'M6 6l12 12M6 18L18 6',
    'key': 'M14 12a5 5 0 1 0-2-2L3 19v2h4v-3h3z',
    'eye': 'M2 12Q12-3 22 12Q12 27 2 12zM12 9a3 3 0 1 0 .01 0'
  };

  function actionButton(label, kind, tone = '') {
    const button = el('button', ('ui-action ' + tone).trim(), label);
    if (kind === 'add') button.classList.add('ui-report');
    const ns = 'http://www.w3.org/2000/svg';
    const icon = document.createElementNS(ns, 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    const line = document.createElementNS(ns, 'path');
    line.setAttribute('d', actionIcons[kind]);
    if (!label && kind === 'remove') {
      button.classList.add('icon-only');
      button.setAttribute('aria-label', '删除');
    }
    icon.appendChild(line);
    button.prepend(icon);
    return button;
  }

  function renderStockPage() {
    const box = $('#stock-content');
    box.innerHTML = '';
    if (!stockData) return;
    const info = $('#stock-info');
    info.innerHTML = '';
    const t = stockData.lastImportAt
      ? new Date(stockData.lastImportAt).toLocaleString('zh-CN') + (stockData.lastImportBy ? '（' + stockData.lastImportBy + '）' : '')
      : '尚未导入过';
    info.appendChild(el('span', 'stock-import-time', '🕐 最近一次导入：' + t));
    const pt = stockData.lastPriceChangeAt
      ? new Date(stockData.lastPriceChangeAt).toLocaleString('zh-CN') + (stockData.lastPriceChangeBy ? '（' + stockData.lastPriceChangeBy + '）' : '')
      : '尚未修改过';
    info.appendChild(el('span', 'stock-import-time', '　💰 最后一次修改售价：' + pt));

    const bar = el('div', 'stock-toolbar');
    if (stockData.canEdit && stockBatchMode === 'edit') {
      bar.classList.add('sticky'); // 悬浮：向下滚动时保存按钮仍可点击
      const nChg = stockChangedRows().length;
      const nDel = stockDelSel.size;
      const bSave = actionButton('保存全部修改' + (nDel ? '（改 ' + nChg + ' / 删 ' + nDel + '）' : '（' + nChg + '）'), 'save', 'primary');
      bSave.id = 'stock-save-btn';
      bSave.onclick = saveStockBatchEdit;
      const bCancel = el('button', '', '取消');
      bCancel.onclick = exitStockBatch;
      bar.appendChild(bSave);
      bar.appendChild(bCancel);
    } else if (!stockData.canEdit && stockData.canWhEdit && stockBatchMode === 'wh') {
      // 「备注（库房）」批量模式（功能权限表驱动）：只能修改库房列
      bar.classList.add('sticky');
      const n = stockChangedWh().length;
      const bSave = actionButton('保存库房备注（' + n + '）', 'save', 'primary');
      bSave.onclick = saveStockWhEdit;
      const bCancel = el('button', '', '取消');
      bCancel.onclick = exitStockBatch;
      bar.appendChild(bSave);
      bar.appendChild(bCancel);
    } else {
      if (stockData.canEdit) {
        const bAdd = actionButton('新增配件', 'add', 'primary');
        bAdd.classList.add('desk-only'); // 手机端隐藏：新增配件是桌面管理操作
        bAdd.onclick = openStockItemModal;
        bar.appendChild(bAdd);
        const bEdit = actionButton('批量修改', 'edit');
        bEdit.classList.add('desk-only'); // 手机端隐藏：批量修改是桌面管理操作
        bEdit.onclick = enterStockBatchEdit;
        bar.appendChild(bEdit);
      }
      if (!stockData.canEdit && stockData.canWhEdit) {
        const bWh = actionButton('修改库房备注', 'edit');
        bWh.classList.add('desk-only'); // 手机端隐藏
        bWh.onclick = enterStockWhEdit;
        bar.appendChild(bWh);
      }
      if (stockData.canImport) {
        const bImport = actionButton('导入 Excel', 'upload');
        bImport.classList.add('desk-only'); // 手机端隐藏
        bImport.onclick = () => $('#stock-file').click();
        bar.appendChild(bImport);
      }
      if (stockData.canExport) {
        const bExport = actionButton('导出 Excel', 'download');
        bExport.classList.add('desk-only'); // 手机端隐藏
        bExport.onclick = exportStockExcel;
        bar.appendChild(bExport);
      }
    }
    // 普通浏览模式：工具栏（新增配件/批量修改等）也悬浮在滚动区顶部，下滑时保持可见
    // 悬浮工具栏：滚动区顶部常驻（普通浏览模式 = 新增配件/批量修改等；批量模式 = 保存/取消行）。
    // 表头 sticky 的 top 用工具栏实际高度（CSS 变量），表头悬浮在工具栏正下方不重叠、不留缝。
    if (stockBatchMode === null && bar.children.length) bar.classList.add('sticky', 'main-sticky');
    if (bar.children.length) {
      box.classList.add('has-toolbar');
      box.appendChild(bar);
      requestAnimationFrame(() => {
        try { box.style.setProperty('--stock-bar-h', Math.round(bar.getBoundingClientRect().height) + 'px'); } catch (e) { /* 忽略 */ }
      });
    } else {
      box.classList.remove('has-toolbar');
    }

    if (stockData.canImport && stockBatchMode === null && !$('#stock-file')) {
      const fi = el('input');
      fi.type = 'file';
      fi.id = 'stock-file';
      fi.accept = '.xls,.xlsx';
      fi.classList.add('hidden');
      fi.onchange = onStockFilePicked;
      box.appendChild(fi);
    }

    const plainView = stockBatchMode === null;
    let items = stockFiltered();
    // 表头点击排序（仅普通浏览模式）：货品名称与库存量互斥，后点的生效；各在 倒序/正序 间循环
    if (plainView && stockNameSort) {
      items = [...items].sort((a, b) => {
        const c = String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN') || String(a.name || '').localeCompare(String(b.name || ''));
        return stockNameSort === 'desc' ? -c : c;
      });
    } else if (plainView && stockQtySort) {
      items = [...items].sort((a, b) => {
        const x = Number(a.qty) || 0;
        const y = Number(b.qty) || 0;
        return stockQtySort === 'desc' ? y - x : x - y;
      });
    }
    // 成本价仅 admin 可见；售价 admin 和普通用户可见；库存上传员/导出员两者都不可见（服务端不下发字段）
    const heads = [];
    if (plainView) heads.push('序号'); // 极窄序号列：顺序向下排序，占货品名称的行空间
    heads.push('货品名称', '库存量');
    if (stockData.canSeeCost) heads.push('成本价');
    if (stockData.canSeePrice) heads.push('售价');
    heads.push('备注');
    heads.push('备注（库房）'); // 所有人可见；仅 admin/库存导出员可修改
    if (stockBatchMode === 'edit') heads.unshift('删?'); // 勾选列（标记删除）
    const trh = el('tr');
    heads.forEach((h) => {
      let cls = '';
      if (h === '货品名称') cls = 'col-name';
      else if (h === '库存量' || h === '成本价' || h === '售价') cls = 'col-num';
      else if (h === '删?') cls = 'col-check'; // 勾选列固定窄宽（表格为 fixed 布局）
      else if (h === '序号') cls = 'col-seq';
      const th = el('th', cls, h === '删?' ? '删' : h);
      if (plainView && h === '库存量') {
        th.style.cursor = 'pointer';
        th.title = '点击按库存量倒序，再次点击改为正序（货品名称/库存量排序互斥）';
        th.textContent = '库存量' + (stockQtySort === 'desc' ? ' ▼' : (stockQtySort === 'asc' ? ' ▲' : ''));
        th.onclick = () => { stockQtySort = stockQtySort === 'desc' ? 'asc' : 'desc'; stockNameSort = null; renderStockPage(); };
      }
      if (plainView && h === '货品名称') {
        th.style.cursor = 'pointer';
        th.title = '点击按货品名称倒序，再次点击改为正序（货品名称/库存量排序互斥）';
        th.textContent = '货品名称' + (stockNameSort === 'desc' ? ' ▼' : (stockNameSort === 'asc' ? ' ▲' : ''));
        th.onclick = () => { stockNameSort = stockNameSort === 'desc' ? 'asc' : 'desc'; stockQtySort = null; renderStockPage(); };
      }
      trh.appendChild(th);
    });
    if (stockBatchMode === 'edit') {
      const allDel = items.length > 0 && items.every((it) => stockDelSel.has(it.name));
      const cbAll = el('input');
      cbAll.type = 'checkbox';
      cbAll.checked = allDel;
      cbAll.title = '全选/全不选（标记删除）';
      cbAll.onchange = () => {
        items.forEach((it) => { if (cbAll.checked) stockDelSel.add(it.name); else stockDelSel.delete(it.name); });
        renderStockPage();
      };
      trh.firstChild.appendChild(cbAll);
    }
    const tbl = el('table', 'stock-table');
    const thead = el('thead');
    thead.appendChild(trh);
    tbl.appendChild(thead);
    const tbody = el('tbody');
    items.forEach((it, idx) => {
      const marked = stockDelSel.has(it.name);
      if (stockBatchMode === 'edit') tbody.appendChild(marked ? stockPlainRow(it, true, true) : stockEditRow(it));
      else if (stockBatchMode === 'wh') tbody.appendChild(stockWhRow(it));
      else tbody.appendChild(stockPlainRow(it, false, false, idx + 1));
    });
    if (!items.length) {
      const tr = el('tr');
      const td = el('td', 'modal-hint', ($('#stock-search').value || '').trim() ? '没有匹配的货品' : '库存表还是空的');
      td.colSpan = heads.length;
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
    // 库存合计（仅 admin）：追加到工具栏「无库存产品统计」按钮右侧（工具栏悬浮 → 合计随其常驻可见）。
    // 库存量=Σ库存量；成本总和=Σ库存量×成本价；售价总和=Σ库存量×售价（负数/非数字行忽略）。
    if (plainView && me && me.role === 'admin' && stockData.canSeeCost && stockData.canSeePrice && items.length && bar.children.length) {
      let costSum = 0;
      let priceSum = 0;
      let qtySum = 0;
      items.forEach((it) => {
        const q = Number(it.qty);
        const c = Number(it.cost);
        const p = Number(it.price);
        if (Number.isFinite(q)) qtySum += q;
        if (Number.isFinite(q) && Number.isFinite(c) && c >= 0) costSum += q * c;
        if (Number.isFinite(q) && Number.isFinite(p) && p >= 0) priceSum += q * p;
      });
      const grp = el('span', 'stock-total-inline');
      grp.appendChild(el('span', 'stock-total-label', '合计'));
      grp.appendChild(el('span', 'stock-total-item', '库存量 ' + fmtQty(Math.round(qtySum * 1000) / 1000)));
      const cEl = el('span', 'stock-total-item', '成本 ' + fmtCost(Math.round(costSum)));
      cEl.title = '成本总和（Σ 库存量×成本价，取整；成本价为负或非数字的行已忽略）';
      grp.appendChild(cEl);
      const pEl = el('span', 'stock-total-item', '售价 ' + fmtCost(Math.round(priceSum)));
      pEl.title = '售价总和（Σ 库存量×售价，取整；售价为负或非数字的行已忽略）';
      grp.appendChild(pEl);
      bar.appendChild(grp);
    }
    tbl.appendChild(tbody);
    box.appendChild(tbl);
  }

  function stockPlainRow(it, withCheckbox, marked, seq) {
    const zero = Number(it.qty) === 0; // 库存量为 0 的行整行标红提示
    const modRed = it.lastModAt && (Date.now() - it.lastModAt) < 86400000; // admin 修改后 24 小时内
    // 一一对应：只有真正被改过的列才标红（lastModFields 记录 cost/price/note 哪些变了；旧数据无此字段则三列都红）
    const redField = (f) => modRed && (!it.lastModFields || !!it.lastModFields[f]);
    const tr = el('tr', marked ? 'stock-row-del' : (zero ? 'stock-row-zero' : ''));
    if (seq !== undefined) {
      const tdSeq = el('td', 'col-seq');
      tdSeq.textContent = String(seq);
      tr.appendChild(tdSeq);
    }
    if (withCheckbox) {
      const tdSel = el('td', 'col-check');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = !!marked;
      cb.title = '取消标记则恢复为可编辑行';
      cb.onchange = () => {
        if (cb.checked) stockDelSel.add(it.name);
        else stockDelSel.delete(it.name);
        renderStockPage();
      };
      tdSel.appendChild(cb);
      tr.appendChild(tdSel);
    }
    const addLabeled = (cls, text, label) => {
      const td = el('td', cls);
      td.dataset.label = label; // 手机卡片模式显示字段名（桌面表格不受影响）
      td.appendChild(el('span', 'cell-v', text)); // 数值包一层：手机端可靠收缩对齐
      tr.appendChild(td);
    };
    addLabeled('col-name-t', it.name || '', '货品名称');
    addLabeled('num col-qty', fmtQty(it.qty), '库存量');
    if (stockData.canSeeCost) addLabeled('num' + (redField('cost') ? ' stock-mod-red' : ''), fmtCost(it.cost), '成本价');
    if (stockData.canSeePrice) addLabeled('num' + (redField('price') ? ' stock-mod-red' : ''), fmtSale(it.price), '售价');
    addLabeled('stock-note' + (redField('note') ? ' stock-mod-red' : ''), it.note || '', '备注');
    addLabeled('stock-note stock-wh', it.wh || '', '备注（库房）'); // 所有人可见
    return tr;
  }

  function stockCellInput(value, oninput, wide) {
    const i = el('input', 'edit-input stock-cell-input' + (wide ? ' wide' : ''));
    i.value = value;
    i.oninput = oninput;
    return i;
  }

  function stockEditRow(orig) {
    const e = stockEdits[orig.name];
    const tr = el('tr', Number(orig.qty) === 0 ? 'stock-row-zero' : ''); // 库存量为 0 的行标红提示
    // 首列：删除标记勾选框（勾选后该行转为红色只读行）
    const tdSel = el('td', 'col-check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.title = '勾选=标记此行删除';
    cb.onchange = () => {
      if (cb.checked) stockDelSel.add(orig.name);
      else stockDelSel.delete(orig.name);
      renderStockPage();
    };
    tdSel.appendChild(cb);
    tr.appendChild(tdSel);
    // 注意：el() 第三参数会变成 textContent，元素必须用 appendChild 挂进去
    const tdName = el('td', 'col-name-t');
    tdName.appendChild(stockCellInput(e.name, (ev) => { e.name = ev.target.value; }, true));
    tr.appendChild(tdName);
    const tdQty = el('td', 'num col-qty');
    tdQty.appendChild(stockCellInput(e.qty, (ev) => { e.qty = ev.target.value; }));
    tr.appendChild(tdQty);
    if (stockData.canSeeCost) {
      const tdCost = el('td', 'num');
      if(stockData.canEditCost||me?.role==='admin')tdCost.appendChild(stockCellInput(e.cost, (ev) => { e.cost = ev.target.value; }));
      else tdCost.textContent=fmtCost(orig.cost);
      tr.appendChild(tdCost);
    }
    if (stockData.canSeePrice) {
      const tdPrice = el('td', 'num');
      tdPrice.appendChild(stockCellInput(e.price, (ev) => { e.price = ev.target.value; }));
      tr.appendChild(tdPrice);
    }
    const noteTd = el('td', 'stock-note');
    noteTd.appendChild(stockCellInput(e.note, (ev) => { e.note = ev.target.value; }, true));
    tr.appendChild(noteTd);
    const tdWh = el('td', 'stock-note stock-wh');
    tdWh.appendChild(stockCellInput(e.wh, (ev) => { e.wh = ev.target.value; }));
    tr.appendChild(tdWh);
    return tr;
  }

  function stockOrigRaw(it) {
    return {
      name: it.name,
      qty: String(Number(it.qty) || 0),
      cost: String(it.cost??""),
      price: it.price == null ? '' : String(it.price).trim(),
      note: it.note == null ? '' : String(it.note),
      wh: it.wh == null ? '' : String(it.wh).trim(),
    };
  }

  function stockChangedRows() {
    const out = [];
    (stockData.items || []).forEach((it) => {
      if (stockDelSel.has(it.name)) return; // 标记删除的行不再参与修改
      const e = stockEdits[it.name];
      if (!e) return;
      const orig = stockOrigRaw(it);
      const fields = ['name', 'qty', 'cost', 'price', 'note', 'wh'];
      // 两边都 trim 后再比较：Excel 导入常带首尾空格，否则刚进批量修改就会误报“已修改”
      const eq = (f) => String(e[f] == null ? '' : e[f]).trim() === String(orig[f] == null ? '' : orig[f]).trim();
      if (!fields.every(eq)) {
        out.push({ name: it.name, item: { name: String(e.name).trim(), qty: e.qty, cost: e.cost, price: String(e.price).trim(), note: e.note, wh: String(e.wh || '').trim() } });
      }
    });
    return out;
  }

  function enterStockBatchEdit() {
    stockBatchMode = 'edit';
    stockEdits = {};
    stockDelSel = new Set();
    (stockData.items || []).forEach((it) => { stockEdits[it.name] = { ...stockOrigRaw(it) }; });
    renderStockPage();
  }

  function exitStockBatch() {
    stockBatchMode = null;
    stockEdits = {};
    stockDelSel = new Set();
    stockWhEdits = {};
    renderStockPage();
  }

  // 库存导出员：仅修改「备注（库房）」列（服务端 wh-batch 只写 wh 字段）
  function stockChangedWh() {
    const out = [];
    (stockData.items || []).forEach((it) => {
      if (stockWhEdits[it.name] === undefined) return;
      // 两边都 trim 后再比较（同批量修改：原始值可能带首尾空格）
      if (String(stockWhEdits[it.name]).trim() !== String(it.wh == null ? '' : it.wh).trim()) {
        out.push({ name: it.name, wh: String(stockWhEdits[it.name]).trim() });
      }
    });
    return out;
  }

  function enterStockWhEdit() {
    stockBatchMode = 'wh';
    stockWhEdits = {};
    stockDelSel = new Set();
    (stockData.items || []).forEach((it) => { stockWhEdits[it.name] = it.wh == null ? '' : String(it.wh); });
    renderStockPage();
  }

  async function saveStockWhEdit() {
    const changes = stockChangedWh();
    if (!changes.length) { alert('还没有改动：请先在「备注（库房）」列修改内容'); return; }
    if (!confirm('保存 ' + changes.length + ' 行库房备注？')) return;
    try {
      const r = await api('POST', '/api/stock-wh-batch', { changes });
      alert('已保存 ' + r.applied + ' 行库房备注');
      exitStockBatch();
      loadStock();
    } catch (e) { alert('保存失败：' + e.message); }
  }

  function stockWhRow(orig) {
    const tr = el('tr');
    tr.appendChild(el('td', 'col-name-t', orig.name || ''));
    tr.appendChild(el('td', 'num', fmtQty(orig.qty)));
    if (stockData.canSeeCost) tr.appendChild(el('td', 'num', fmtCost(orig.cost)));
    if (stockData.canSeePrice) tr.appendChild(el('td', 'num', fmtSale(orig.price)));
    tr.appendChild(el('td', 'stock-note', orig.note || ''));
    const td = el('td', 'stock-note stock-wh');
    td.appendChild(stockCellInput(stockWhEdits[orig.name] || '', (ev) => { stockWhEdits[orig.name] = ev.target.value; }));
    tr.appendChild(td);
    return tr;
  }

  async function saveStockBatchEdit() {
    const changes = stockChangedRows();
    const deletes = Array.from(stockDelSel);
    if (!changes.length && !deletes.length) { alert('还没有改动：请先在表格里修改格子，或勾选要删除的行'); return; }
    const msg = (changes.length ? '修改 ' + changes.length + ' 行' : '') + (changes.length && deletes.length ? '、' : '') + (deletes.length ? '删除 ' + deletes.length + ' 行' : '');
    if (!confirm('保存' + msg + '？')) return;
    try {
      const r = await api('POST', '/api/stock-item', { action: 'batch-save', changes, deletes });
      alert('已保存：修改 ' + r.applied + ' 行' + (r.deleted ? '，删除 ' + r.deleted + ' 行' : ''));
      exitStockBatch();
      loadStock();
    } catch (e) { alert('保存失败：' + e.message); }
  }

  async function confirmStockEdit() {
    // 已由批量修改取代（保留空实现避免遗留调用报错）
  }

  function openStockItemModal() {
    openModal('新增库存配件');
    const body = $('#modal-body');
    body.appendChild(el('div', 'modal-hint', '新增一行库存（五列都可填；售价/备注可留空，之后用「批量修改」调整）。'));
    const mk = (ph) => { const i = el('input'); i.placeholder = ph; body.appendChild(i); return i; };
    const iName = mk('货品名称（必填）');
    const iQty = mk('库存量（如 40）');
    const iCost = (stockData.canEditCost||me?.role==='admin')?mk('成本价（可留空）'):{value:null};
    const iPrice = stockData.canSeePrice?mk('售价（可留空）'):{value:''};
    const iNote = mk('备注（可留空）');
    const iWh = mk('备注（库房）（可留空）');
    const foot = el('div', 'form-row');
    const bOk = el('button', 'primary', '保存');
    const bCancel = el('button', '', '取消');
    bCancel.onclick = closeModal;
    bOk.onclick = async () => {
      const name = iName.value.trim();
      if (!name) { alert('请输入货品名称'); return; }
      try {
        await api('POST', '/api/stock-item', {
          action: 'upsert', name: '',
          item: { name, qty: iQty.value, cost: iCost.value, price: iPrice.value, note: iNote.value, wh: iWh.value },
        });
        closeModal();
        loadStock();
      } catch (e) { alert('保存失败：' + e.message); }
    };
    foot.appendChild(bOk);
    foot.appendChild(bCancel);
    body.appendChild(foot);
  }

  async function onStockFilePicked(e) {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    let b64;
    try {
      b64 = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result).split(',')[1] || '');
        r.onerror = () => reject(new Error('读取文件失败'));
        r.readAsDataURL(f);
      });
    } catch (err) { alert(err.message); return; }
    try {
      const r = await api('POST', '/api/stock-import', { dataBase64: b64 });
      alert('导入完成：共 ' + r.total + ' 行（更新 ' + r.updated + '，新增 ' + r.added + '，库存清零 ' + r.zeroed + '）');
      loadStock();
    } catch (err) { alert('导入失败：' + err.message); }
  }

  async function exportStockExcel() {
    try {
      const r = await api('POST', '/api/stock-export', {});
      const bin = atob(r.dataBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const a = el('a');
      a.href = URL.createObjectURL(blob);
      a.download = r.filename || '库存导出.xlsx';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    } catch (e) { alert('导出失败：' + e.message); }
  }

  async function loadHistory() {
    try {
      const r = await api('GET', '/api/history');
      history = r.history || [];
      renderHistoryList();
    } catch (e) { /* 忽略 */ }
  }

  function renderHistoryList() {
    const list = $('#history-list');
    list.innerHTML = '';
    const q = $('#history-search').value.trim().toLowerCase();
    const visible = history.filter(h => !q || [h.clientName,h.machineName,h.machine,h.total,fmt(h.total)].join(' ').toLowerCase().includes(q));
    $('#history-count').textContent = '共 ' + visible.length + ' 份报价';
    if (!visible.length) {
      list.appendChild(el('div', 'todo-empty', q ? '未找到匹配的报价' : '暂无历史报价'));
      return;
    }
    visible.forEach((h) => {
      const item = el('div', 'history-item');
      const d = new Date(h.createdAt);
      const dateStr = d.getMonth() + 1 + '-' + d.getDate() + ' ' +
        String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      item.appendChild(el('div', 'hi-title',
        (h.clientName ? '给「' + h.clientName + '」· ' : '') + (h.machineName || h.machine || '报价') + ' · ¥' + fmt(h.total)));
      item.appendChild(el('div', 'hi-sub', dateStr));
      const del = el('button', 'hi-del', '✕');
      del.title = '删除这条历史报价';
      del.setAttribute('aria-label', del.title);
      del.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm('删除这条历史报价？删除后不可恢复。')) return;
        try {
          await api('DELETE', '/api/history/' + encodeURIComponent(h.id));
          loadHistory();
        } catch (err) { alert(err.message); }
      };
      item.appendChild(del);
      item.tabIndex = 0;
      item.onkeydown = e => { if (e.target === item && e.key === 'Enter') openHistoryModal(h); };
      item.onclick = () => openHistoryModal(h);
      list.appendChild(item);
    });
  }

  // ---------- 页面切换与配件价格表 ----------
  const CAT_LABELS = {
    bare: '空机', cpu: 'CPU', memory: '内存', disk: '硬盘', backplane: '硬盘背板',
    raid: '阵列卡/RAID', nic: '网卡', hba: 'HBA卡', power: '电源', riser: 'PCI转接卡',
    other: '其他',
  };
  const CAT_ORDER = ['bare', 'cpu', 'memory', 'disk', 'backplane', 'raid', 'nic', 'hba', 'power', 'riser', 'other'];

  // ---------- 设置（左下角 ⚙️；个人偏好存后端跟账号走，之后可扩展更多设置项） ----------
  let prefs = null;
  const PREFS_CACHE_PREFIX = 'legendary_prefs_cache_'; // 按用户名缓存侧栏顺序/开关：登录瞬间先按缓存摆好，消除“先默认后跳变”的闪动

  function savePrefsCache() {
    if (!me || !me.username || !prefs) return;
    try { localStorage.setItem(PREFS_CACHE_PREFIX + me.username, JSON.stringify(prefs)); } catch (e) { /* 隐私模式等场景忽略 */ }
  }

  function applyCachedPrefs() {
    // enterApp 起始同步调用：先用本地缓存的个人设置摆好侧栏，再等云端确认（无声刷新）
    if (!me || !me.username) return;
    prefs = null;
    try {
      const raw = localStorage.getItem(PREFS_CACHE_PREFIX + me.username);
      const cached = raw ? JSON.parse(raw) : null;
      if (cached && typeof cached === 'object' && !Array.isArray(cached)) prefs = cached;
    } catch (e) { prefs = null; }
    if (prefs) applyPrefs();
  }

  const PAGE_ORDER_KEYS=['btn-stock','btn-dispatch'];

  function applyPageOrder() {
    // 个人侧栏功能排序（仅桌面侧栏；手机抽屉与侧栏同源跟随，底部导航不变）
    const sidebar = document.querySelector('.sidebar');
    if (!sidebar) return;
    const btns = PAGE_ORDER_KEYS.map((id) => document.getElementById(id)).filter(Boolean);
    if (!btns.length) return;
    let seq = (prefs && Array.isArray(prefs.pageOrder)) ? prefs.pageOrder.filter((id) => btns.some((b) => b.id === id)) : [];
    PAGE_ORDER_KEYS.forEach((id) => { if (!seq.includes(id)) seq.push(id); }); // 新增按钮自动补到末尾
    const anchor = sidebar.querySelector('.side-label'); // 「历史报价」标签：功能按钮排在其之前
    seq.forEach((id) => {
      const b = document.getElementById(id);
      if (b) sidebar.insertBefore(b, anchor);
    });
  }

  function applyPrefs() {
    applyPageOrder();
  }

  async function loadPrefs() {
    try {
      const r = await api('GET', '/api/prefs');
      prefs = r.prefs || {};
    } catch (e) { prefs = prefs || {}; }
    applyPrefs();
  }
  function aiPanel(box){
    box.classList.add('migration');
    const current=el('strong'),input=el('input','edit-input wide'),model=el('select');
    const status=el('div','modal-hint'),log=el('details'),buttons=el('div');
    input.type='password';input.autocomplete='new-password';
    input.placeholder='新 API Key，留空保留当前密钥';
    input.setAttribute('aria-label','DeepSeek API Key');
    model.setAttribute('aria-label','DeepSeek 模型');
    box.append(current,input,model,buttons,status,log);
    function display(r){
      current.textContent='DeepSeek · '+(r.mask||'尚未设置');
      model.replaceChildren(new Option(r.model||'测试连接后选择模型',r.model));
      log.replaceChildren(el('summary','','修改记录'));
      for(const e of r.log)log.append(el('p','',new Date(e.at).toLocaleString('zh-CN')+' · '+e.user+' · '+e.model+(e.changed?' · 更新密钥':'')));
    }
    async function request(action){
      const all=[...buttons.children,input,model];
      all.forEach(b=>b.disabled=true);
      status.textContent='请求中…';
      try{
        const r=await api('POST','/api/ai-settings',{action,key:input.value.trim(),model:model.value});
        if(action==='test'){
          const previous=model.value;
          model.replaceChildren(...r.models.map(id=>new Option(id,id)));
          if(r.models.includes(previous))model.value=previous;
          status.textContent='连接成功，选择模型并保存后生效。';
        }else if(action==='balance'){
          status.textContent=r.balances.map(b=>b.currency+' '+b.amount).join(' · ')||'暂无余额信息';
        }else{
          display(r);input.value='';
          status.textContent=action==='save'?'保存成功，下次报价使用新配置。':'管理员可更换密钥，页面仅显示末四位。';
        }
      }catch(e){status.textContent=e.message}
      finally{all.forEach(b=>b.disabled=false)}
    }
    for(const [action,label] of [['test','测试连接'],['balance','查询余额'],['save','保存配置']]){
      const button=el('button','btn-edit',label);
      button.onclick=()=>request(action);buttons.append(button);
    }
    request('status');
  }

  function migrationPanel(box) {
    box.classList.add('migration');
    const call=(action,extra={})=>api('POST','/api/migration',{action,...extra});
    const msg=el('div','modal-hint','正在读取本地迁移状态…');
    const files=el('div'),actions=el('div'),report=el('div'),backups=el('div');
    box.append(msg,files,actions,report,backups);
    function button(label,fn){
      const b=el('button','btn-edit',label);
      b.type='button';
      b.onclick=async()=>{
        b.disabled=true;
        try{await fn()}catch(err){msg.textContent=err.message;msg.scrollIntoView({block:'nearest'})}
        finally{b.disabled=false}
      };
      return b;
    }
    function picker(label,accept){
      const row=el('label','',label);
      const input=el('input');input.type='file';input.accept=accept;
      input.onchange=()=>report.replaceChildren();
      row.append(input);files.append(row);
      return input;
    }
    const summary=r=>['机型','配件','对应记录','总表'].map((k,i)=>k+' '+r.counts[i]).join(' · ');
    function details(title,lines){
      const d=el('details');d.append(el('summary','',title),el('pre','',lines.join('\n')||'无'));
      return d;
    }
    function done(r){
      priceData=null;priceTotal=[];priceMachineId=null;priceBatch=null;
      loadPriceData();
      render(r);
      msg.textContent=(r.counts?'导入后校验通过 · '+summary(r)+'，缺少规则 '+r.missing.length+' 台':'目录恢复完成')+'。操作前备份保存在本地。';
    }
    function render(status){
      for(const area of [files,actions,report,backups])area.replaceChildren();
      msg.textContent=status.imported?'当前目录已迁移。可核对当前数据或恢复备份。':'将替换本地机型、配件及总表。账号、库存、预约与历史报价保持原样。';
      if(status.imported)actions.append(button('核对迁移结果',async()=>{
        const r=await call('verify');
        msg.textContent=summary(r)+'，原价及配置与导入时一致。';
        report.replaceChildren(details('缺少规则 '+r.missing.length+' 台',r.missing));
      }));
      if(status.configured)actions.append(button('用原价补齐空白售价',async()=>{
        const plan=async()=>{
          const {machines,totalSheet}=await api('GET','/api/catalog');
          const master=new Map(totalSheet.map(i=>[i.name,i]));
          const batches=[];
          for(const {id,items} of [...machines,{id:'*',items:totalSheet}]){
            const rows=items.filter(i=>i.price==null && Number.isFinite(i.originalPrice) &&
              (id==='*'||master.get(i.name)?.originalPrice!==i.originalPrice))
              .map(i=>({name:i.name,salePrice:i.originalPrice}));
            if(rows.length)batches.push({machine:id,rows});
          }
          return batches;
        };
        const batches=await plan();
        if(!batches.length){msg.textContent='没有可补齐的空白售价。';return}
        if(!confirm('按迁移原价填入空白售价，总表同价配件跟随总表。保留现有售价和成本价。请暂停其他改价操作，继续填充？'))return;
        try{
          for(const [index,batch] of batches.entries()){
            msg.textContent='正在填充售价 '+(index+1)+' / '+batches.length;
            await api('POST','/api/prices',batch);
          }
          msg.textContent=(await plan()).length?'仍有未填售价，请核对。':'售价填充完成，成本价保持原样。';
        }finally{priceData=null;await loadPriceData()}
      }));
      if(!status.configured){
        const excel=status.imported?null:picker('原系统完整工作簿','.xlsx');
        const json=picker(status.imported?'补充离线配置':'离线配置，可选','.json');
        actions.append(button('预览并检查差异',async()=>{
          report.replaceChildren();
          const cloud={};
          if(json.files.length){
            const raw=JSON.parse((await json.files[0].text()).replace(/^\uFEFF/,''));
            for(const k of ['machineOverrides','catalogOverrides','priceOverrides','totalSheet']){
              if(Object.hasOwn(raw,k))cloud[k]=raw[k];
            }
            if(!Object.keys(cloud).length)throw Error('文件缺少旧目录配置');
          }
          let data;
          if(excel){
            if(!excel.files.length)throw Error('请选择 Excel 文件');
            const bytes=new Uint8Array(await excel.files[0].arrayBuffer());
            if(bytes.length>11000000)throw Error('工作簿过大');
            let raw='';
            for(let i=0;i<bytes.length;i+=16384)raw+=String.fromCharCode(...bytes.subarray(i,i+16384));
            data=btoa(raw);
          }else if(!json.files.length)throw Error('请选择 JSON 配置文件');
          const r=await call('preview',{data,cloud});
          msg.textContent='预览完成，尚未修改本地目录。';
          const agree=el('input');agree.type='checkbox';
          const label=el('label','');
          label.append(agree,' 确认差异和缺失规则，同意备份后替换目录');
          const submit=button('备份并导入',async()=>{
            if(agree.checked)done(await call('commit',{token:r.token,confirmed:true}));
          });
          submit.disabled=true;agree.onchange=()=>submit.disabled=!agree.checked;
          report.append(el('strong','',summary(r)),
            el('p','','缺少规则 '+r.missing+' 台 · 配置差异 '+r.notes.length+' 项。原价保留为迁移记录，并用于初始化售价，成本价留空。'),
            details('各机型配件数及规则来源',r.rules.map(i=>i.id+' · '+i.count+' 条 · '+i.source+' '+i.length+' 字')),
            details('本地目录差异',r.changes),details('本地移除和变更明细 '+r.diffs.length+' 条',r.diffs),details('配置冲突与覆盖明细',r.notes),
            details('仅在机型明细出现的配件 '+r.notInMaster.length+' 种',r.notInMaster),
            details('样例 · 机型、配件、类别、表内原价、最终原价',r.sample.map(row=>row.join(' · '))),label,submit);
        }));
      }
      if(status.backups.length){
        const select=el('select');
        for(const id of status.backups){
          const option=el('option','',new Date(Number(id.split('-')[0])).toLocaleString('zh-CN')+' · '+id.slice(14,20));
          option.value=id;select.append(option);
        }
        backups.append(el('p','','本地目录备份'),select,button('恢复所选备份',async()=>{
          if(confirm('恢复将替换当前目录和价格。恢复前将另存当前目录，继续恢复？'))done(await call('restore',{id:select.value,confirmed:true}));
        }));
      }
    }
    call('status').then(render).catch(e=>msg.textContent=e.message);
  }

  async function openSettingsModal() {
    openModal('设置');
    const body = $('#modal-body');
    // 可收起/展开的折叠区（默认收起，保持设置界面简洁）
    const mkCollapse = (title, defOpen) => {
      const head = el('div', 'settings-collapse');
      const arrow = el('span', 'settings-arrow', defOpen ? '▾' : '▸');
      head.appendChild(arrow);
      head.appendChild(el('span', 'settings-collapse-title', title));
      const sec = el('div', 'settings-section');
      let onExpand=null;
      head.onclick = () => {
        const open = sec.style.display !== 'none';
        sec.style.display = open ? 'none' : '';
        arrow.textContent = open ? '▸' : '▾';
        if(!open && onExpand)onExpand();
      };
      if (!defOpen) sec.style.display = 'none';
      return { head, sec, onExpand:fn=>{onExpand=fn;} };
    };
    const openCollapse = (c) => { // 程序化展开折叠区（返回上一级时用）
      c.sec.style.display = '';
      const a = c.head.querySelector('.settings-arrow');
      if (a) a.textContent = '▾';
    };
    // 个人侧栏功能排序（仅桌面侧栏）——可收起/展开，默认收起
    const ord = mkCollapse('侧栏功能排序（仅桌面侧栏生效）', false);
    body.appendChild(ord.head);
    body.appendChild(ord.sec);
    const secOrd = ord.sec;
    const curOrder = PAGE_ORDER_KEYS.map((id) => document.getElementById(id)).filter(Boolean).map((b) => b.id);
    const labelOf = (id) => { const b = document.getElementById(id); return b ? b.textContent.trim() : id; };
    const saveOrder = async (arr) => {
      try {
        await api('POST', '/api/prefs-item', { key: 'pageOrder', value: arr });
        prefs = prefs || {};
        prefs.pageOrder = arr;
        applyPageOrder();
      } catch (e) { alert(e.message); }
    };
    const renderOrd = () => {
      secOrd.innerHTML = '';
      secOrd.appendChild(el('div', 'modal-hint', '按住某一行上下拖动到目标位置，松手自动保存（仅桌面侧栏生效）。'));
      const list = el('div', 'order-list');
      secOrd.appendChild(list);
      let dragEl = null;
      curOrder.forEach((id) => {
        const row = el('div', 'order-row');
        row.dataset.id = id;
        row.textContent = labelOf(id);
        row.draggable = true;
        row.addEventListener('dragstart', (e) => {
          dragEl = row;
          row.classList.add('dragging');
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move';
            try { e.dataTransfer.setData('text/plain', id); } catch (err) { /* 忽略 */ }
          }
        });
        row.addEventListener('dragover', (e) => {
          e.preventDefault();
          if (!dragEl || dragEl === row) return;
          const rect = row.getBoundingClientRect();
          const before = (e.clientY - rect.top) < rect.height / 2; // 上半=插到前面，下半=插到后面
          list.insertBefore(dragEl, before ? row : row.nextSibling);
        });
        row.addEventListener('dragend', () => {
          row.classList.remove('dragging');
          dragEl = null;
          const newOrder = [...list.children].map((c) => c.dataset.id).filter(Boolean);
          if (newOrder.join(',') !== curOrder.join(',')) {
            curOrder.length = 0;
            newOrder.forEach((x) => curOrder.push(x));
            saveOrder(curOrder.slice());
          }
        });
        list.appendChild(row);
      });
    };
    renderOrd();
    // admin：功能权限管理（无库存产品统计的修改权也已并入其中）——标题同步渲染，名单异步填充，默认收起
    if (me && me.role === 'admin') {
      const permTop = mkCollapse('功能权限管理', false);
      body.appendChild(permTop.head);
      body.appendChild(permTop.sec);
      const secPerm = permTop.sec;
      if(window.APP_CONFIG?.CLOUD){
        const ai=mkCollapse('AI 配置管理',false);
        body.append(ai.head,ai.sec);
        let aiLoaded=false;
        ai.onExpand(()=>{if(!aiLoaded){aiLoaded=true;aiPanel(ai.sec)}});
      }
      const transfer=mkCollapse('旧系统数据迁移与恢复',false);
      body.append(transfer.head,transfer.sec);
      let transferLoaded=false;
      transfer.onExpand(()=>{if(!transferLoaded){transferLoaded=true;migrationPanel(transfer.sec)}});
      secPerm.appendChild(el('div', 'modal-hint', '加载中…'));
      // 展开时请求权限，集中处理加载失败和重试。
      let permLoaded=false, permLoading=false;
      async function loadPermissionTable(){
        if(permLoaded||permLoading)return;
        permLoading=true;
        secPerm.replaceChildren(el('div','modal-hint','加载中…'));
        try {
          const pr = await api('GET', '/api/perms');
          if(!secPerm.isConnected)return;
          if(!Array.isArray(pr.defs)||!Array.isArray(pr.users))throw new Error('权限服务返回的数据格式异常');
          const defs = pr.defs || [];
          const all = pr.all || {};
          const permUsers = pr.users || [];
          secPerm.innerHTML = '';
          secPerm.appendChild(el('div', 'modal-hint', '按功能勾选可用成员，改动立即生效；管理员始终拥有全部权限。'));
          if(!permUsers.length){
            const invite=el('button','btn-edit','打开账号管理');
            invite.onclick=openAdminModal;
            secPerm.append(el('p','modal-hint','当前仅有管理员账号。新增普通账号后，各项权限下将显示成员勾选框。成本仅限管理员查看。'),invite);
          }
          const groups = [];
          defs.forEach((p) => { if (!groups.includes(p.group)) groups.push(p.group); });
          groups.forEach((g) => {
            const gc = mkCollapse(g, false);
            secPerm.appendChild(gc.head);
            secPerm.appendChild(gc.sec);
            defs.filter((p) => p.group === g).forEach((p) => {
              gc.sec.appendChild(el('div', 'settings-label', p.name + (p.desc ? '：' + p.desc : '')));
              permUsers.forEach((un) => {
                const l = el('label', 'fav-vis-item');
                const c = el('input');
                c.type = 'checkbox';
                c.checked = (all[un] || []).includes(p.key);
                c.onchange = async () => {
                  try {
                    const rr = await api('POST', '/api/perms-item', { action: 'set', username: un, key: p.key, value: c.checked });
                    all[un] = rr.keys || [];
                  } catch (e) { c.checked = !c.checked; alert(e.message); }
                };
                l.appendChild(c);
                l.appendChild(el('span', '', un));
                gc.sec.appendChild(l);
              });
            });
          });
          if (!defs.length) secPerm.appendChild(el('div', 'modal-hint', '权限注册表为空'));
          permLoaded=true;
        } catch (e) {
          if(secPerm.isConnected){
            const retry=el('button','btn-edit','重新加载权限表');
            retry.onclick=loadPermissionTable;
            secPerm.replaceChildren(el('div','modal-hint','权限表加载失败：'+e.message),retry);
          }
        }finally{
          permLoading=false;
        }
      }
      permTop.onExpand(loadPermissionTable);
    }
  }

  function showPage(p) {
    curPage = p;
    for(const b of document.querySelectorAll('.mnav-btn')) b.classList.toggle('current',b.dataset.page===p);
    const titles = { chat:'智能报价', price:'配件价格表', history:'历史报价' };
    $('#work-title').textContent = titles[p] || document.getElementById('btn-' + p)?.textContent.trim() || '工作台';
    $('#work-date').textContent = new Date().toLocaleDateString('zh-CN', {year:'numeric',month:'long',day:'numeric',weekday:'long'});
    $('#history-page').classList.toggle('hidden', p !== 'history');
    $('#btn-history').classList.toggle('active', p === 'history');
    if (p === 'history') { renderHistoryList(); loadHistory(); }
    $('#chat-page').classList.toggle('hidden', p !== 'chat');
    $('#price-page').classList.toggle('hidden', p !== 'price');
    $('#stock-page').classList.toggle('hidden', p !== 'stock');
    $('#dispatch-page').classList.toggle('hidden', p !== 'dispatch');
    $('#new-chat').classList.toggle('active', p === 'chat');
    $('#btn-prices').classList.toggle('active', p === 'price');
    $('#btn-stock').classList.toggle('active', p === 'stock');
    $('#btn-dispatch').classList.toggle('active', p === 'dispatch');
    if (p === 'price') loadPriceData();
    if (p === 'stock') loadStock();
    if (p === 'dispatch') loadDispatch();
  }

  let curPage = '';
  // ---------- 外派预约申请（日期升序、过期自动废弃；客户名/地址按行可见名单；批准仅 admin） ----------
  let dispatchData = null;

  async function loadDispatch() {
    const box = $('#dispatch-content');
    if (dispatchData) { renderDispatchPage(); refreshDispatch(); return; } // 缓存秒开 + 后台静默刷新
    box.innerHTML = '';
    box.appendChild(el('div', 'modal-hint', '加载中…'));
    try {
      dispatchData = await api('GET', '/api/dispatch');
      renderDispatchPage();
    } catch (e) {
      box.innerHTML = '';
      box.appendChild(el('div', 'modal-hint', '加载失败：' + e.message));
    }
  }

  function refreshDispatch() {
    api('GET', '/api/dispatch').then((d) => { dispatchData = d; renderDispatchPage(); }).catch(() => {});
  }

  function dpApprText(v) { return v === true ? '✔ 是' : (v === false ? '✘ 否' : '— 未批'); }

  function renderDispatchPage() {
    const box = $('#dispatch-content');
    const info = $('#dispatch-info');
    info.innerHTML = '';
    const d = dispatchData || { items: [], me: '', canAdmin: false };
    const fmtDT = (t) => { try { return new Date(t).toLocaleString('zh-CN'); } catch (e) { return ''; } };
    info.appendChild(el('span', 'stock-import-time', '最近一次申请：' + (d.lastApply ? fmtDT(d.lastApply.at) + '（' + d.lastApply.by + '）' : '暂无')));
    info.appendChild(el('span', 'stock-import-time', '最近一次审批：' + (d.lastApprove ? fmtDT(d.lastApprove.at) + '（' + (d.lastApprove.by || 'admin') + '）' : '暂无')));
    const me = d.me || '';
    const bar = el('div', 'stock-toolbar');
    const bAdd = actionButton('新增申请', 'add', 'primary');
    bAdd.onclick = () => openDispatchFormModal(null);
    bar.appendChild(bAdd);
    if (d.canAdmin) {
      const bStats = actionButton('申请次数统计', 'report', 'ui-report');
      bStats.onclick = openDispatchStatsModal;
      bar.appendChild(bStats);
      const nVis = (d.visList || []).length;
      const bVis = actionButton('客户/地址可见性：' + (nVis ? nVis + ' 人可见' : '所有人可见'), 'people');
      bVis.title = '统一设置所有外派申请「客户名称/详细地址」对哪些成员可见（名单外显示 *******）';
      bVis.onclick = () => openDispatchVisModal(bVis);
      bar.appendChild(bVis);
      const bHist = actionButton('全部历史记录', 'history', 'ui-report');
      bHist.title = '查看所有外派申请（含已过期自动消失的），按日期从近到远；可删除单条';
      bHist.onclick = openDispatchHistoryModal;
      bar.appendChild(bHist);
    }
    box.innerHTML = '';
    box.appendChild(bar);
    const kw = (($('#dispatch-search') && $('#dispatch-search').value) || '').trim().toLowerCase();
    const items = (d.items || []).filter((it) => !kw
      || [it.date, it.by, it.clientName, it.address, it.matter, it.note].some((v) => String(v || '').toLowerCase().includes(kw)));
    if (!items.length) {
      box.appendChild(el('div', 'modal-hint', '当前没有待办的外派预约：点「＋ 新增申请」提交一个（已过期的申请会自动归档，不再显示）'));
      return;
    }
    const tbl = el('table', 'stock-table dispatch-table');
    const trh = el('tr');
    [['col-dp-date', '日期'], ['col-dp-by', '申请人'], ['col-dp-client', '客户名称'], ['col-dp-addr', '详细地址'], ['col-dp-matter', '事宜'], ['col-dp-note', '备注'], ['col-dp-appr', '批准']].forEach(([c, t]) => trh.appendChild(el('th', c, t)));
    trh.appendChild(el('th', 'col-dp-op', '操作'));
    const thead = el('thead');
    thead.appendChild(trh);
    tbl.appendChild(thead);
    const tbody = el('tbody');
    items.forEach((it) => {
      const tr = el('tr');
      const own = it.by === me; // 自己提交的：可修改/删除
      // 整行底色按批准状态：是=蓝底 / 否=红底 / 未批=无色（勾叉样式不变）
      if (it.approved === true) tr.classList.add('dp-row-yes');
      if (it.approved === false) tr.classList.add('dp-row-no');
      const mk = (cls, text, label) => {
        const td = el('td', cls);
        td.dataset.label = label;
        td.textContent = text;
        td.title = text;
        tr.appendChild(td);
        return td;
      };
      mk('col-dp-date-t', it.date, '日期');
      mk('col-dp-by-t', it.by, '申请人');
      mk('col-dp-client-t', it.clientName || '', '客户名称');
      mk('col-dp-addr-t', it.address || '', '详细地址');
      mk('col-dp-matter-t', it.matter || '', '事宜');
      mk('col-dp-note-t', it.note || '', '备注');
      const tdAppr = el('td', 'col-dp-appr-t');
      tdAppr.dataset.label = '批准';
      if (d.canAdmin) {
        // 与普通用户展示同风格：绿✔ / 红✘ / 灰—，点按钮即设置（当前状态高亮，重复点不提交）
        const btns = el('span', 'dp-appr-btns');
        const mk = (val, label, cls) => {
          const b = el('button', 'dp-appr-btn' + (it.approved === val ? ' ' + cls : ''), label);
          b.title = val === true ? '批准为是' : (val === false ? '批准为否' : '重置为未批');
          if (it.approved === val) b.disabled = true;
          b.onclick = async () => {
            try {
              await api('POST', '/api/dispatch-item', { action: 'approve', id: it.id, value: val });
              loadDispatch();
            } catch (e) { alert(e.message); loadDispatch(); }
          };
          return b;
        };
        btns.appendChild(mk(true, '✔', 'dp-yes-btn'));
        btns.appendChild(mk(false, '✘', 'dp-no-btn'));
        btns.appendChild(mk(null, '—', 'dp-null-btn'));
        tdAppr.appendChild(btns);
      } else {
        tdAppr.appendChild(el('span', 'dp-appr-text' + (it.approved === true ? ' dp-yes' : (it.approved === false ? ' dp-no' : '')), dpApprText(it.approved)));
      }
      tr.appendChild(tdAppr);
      const tdOp = el('td', 'col-dp-op');
      tdOp.dataset.label = '操作';
      if (own) {
        const bEdit = actionButton('修改', 'edit', 'btn-edit');
        bEdit.title = '修改内容后批准状态将重置，需管理员重新批准';
        bEdit.onclick = () => openDispatchFormModal(it);
        tdOp.appendChild(bEdit);
      }
      if (own || d.canAdmin) {
        const bDel = actionButton('', 'remove', 'fav-del danger');
        bDel.title = own ? '删除自己的申请' : '管理员删除';
        bDel.onclick = async () => {
          if (!confirm('删除「' + it.by + '」在 ' + it.date + ' 的外派申请？')) return;
          try {
            await api('POST', '/api/dispatch-item', { action: 'delete', id: it.id });
            loadDispatch();
          } catch (e) { alert(e.message); }
        };
        tdOp.appendChild(bDel);
      }
      tr.appendChild(tdOp);
      tbody.appendChild(tr);
    });
    tbl.appendChild(tbody);
    box.appendChild(tbl);
  }

  function openDispatchFormModal(existing) {
    openModal(existing ? '修改外派申请' : '新增外派申请');
    const body = $('#modal-body');
    body.appendChild(el('div', 'modal-hint', existing
      ? '内容一旦修改，批准状态将重置为「未批」，需管理员重新批准。'
      : '申请人默认为当前账号；提交后由管理员批准。客户名称/详细地址默认所有人可见，管理员可在工具栏统一设置可见名单。'));
    const grid = el('div', 'recv-edit-grid');
    body.appendChild(grid);
    const mk = (labelText, input, wide) => {
      const w = el('label', 'rf-field' + (wide ? ' rf-wide' : ''));
      w.appendChild(el('span', 'rf-label', labelText));
      w.appendChild(input);
      grid.appendChild(w);
    };
    const inDate = el('input');
    inDate.type = 'date';
    inDate.min = dispatchData ? dispatchData.today : '';
    inDate.value = existing ? existing.date : '';
    mk('日期（点击日历选择）', inDate);
    const inBy = el('input');
    inBy.value = dispatchData ? dispatchData.me : '';
    inBy.disabled = true;
    mk('申请人', inBy);
    const inClient = el('input');
    inClient.placeholder = '客户名称';
    inClient.value = existing ? (existing.clientName || '') : '';
    mk('客户名称', inClient, true);
    const inAddr = el('input');
    inAddr.placeholder = '详细地址';
    inAddr.value = existing ? (existing.address || '') : '';
    mk('详细地址', inAddr, true);
    const inMatter = el('input');
    inMatter.placeholder = '事宜（如：设备巡检 / 方案讲解）';
    inMatter.value = existing ? (existing.matter || '') : '';
    mk('事宜', inMatter, true);
    const inNote = el('input');
    inNote.placeholder = '备注（可选）';
    inNote.value = existing ? (existing.note || '') : '';
    mk('备注', inNote, true);
    const foot = el('div', 'form-row');
    const bOk = el('button', 'primary', existing ? '保存修改' : '提交申请');
    const bCancel = el('button', '', '取消');
    bCancel.onclick = closeModal;
    foot.appendChild(bOk);
    foot.appendChild(bCancel);
    body.appendChild(foot);
    bOk.onclick = async () => {
      const payload = { date: inDate.value, clientName: inClient.value, address: inAddr.value, matter: inMatter.value, note: inNote.value };
      try {
        if (existing) await api('POST', '/api/dispatch-item', { action: 'update', id: existing.id, item: payload });
        else await api('POST', '/api/dispatch-item', { action: 'add', item: payload });
        closeModal();
        loadDispatch();
      } catch (e) { alert(e.message); }
    };
  }

  async function openDispatchVisModal(visBtn) {
    openModal('客户名称/详细地址可见性（全部申请统一生效）');
    const body = $('#modal-body');
    if (!favUsers) {
      body.appendChild(el('div', 'modal-hint', '加载成员列表中…'));
      try {
        const ur = await api('GET', '/api/users');
        favUsers = (ur.users || []).map((u) => ({ username: u.username, role: u.role }));
      } catch (err) { favUsers = []; }
      if ($('#modal-title').textContent.indexOf('可见性') === -1) return;
      body.innerHTML = '';
    }
    const cur = new Set((dispatchData && dispatchData.visList) || []);
    body.appendChild(el('div', 'modal-hint', '这里的名单对**所有**外派申请统一生效：名单内成员与管理员能看到「客户名称/详细地址」明文；名单外成员这两列显示 *******。勾选「所有成员」= 全员可见。'));
    // 空名单 = 所有人可见 → 渲染成全员勾选，保证「所有人」与成员勾选框状态永远一致
    const sel = cur.size === 0 ? new Set((favUsers || []).map((u) => u.username)) : cur;
    const publicRow = el('label', 'fav-vis-item fav-vis-all');
    const cbAll = el('input');
    cbAll.type = 'checkbox';
    publicRow.appendChild(cbAll);
    publicRow.appendChild(el('span', '', '所有成员（勾选=全员可见，取消=全员不可见）'));
    body.appendChild(publicRow);
    const members = (favUsers || []).filter((u) => u.username !== me.username);
    members.forEach((u) => {
      const lab = el('label', 'fav-vis-item');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = sel.has(u.username);
      cb.onchange = () => {
        if (cb.checked) sel.add(u.username); else sel.delete(u.username);
        cbAll.checked = members.length > 0 && members.every((x) => sel.has(x.username));
      };
      lab.appendChild(cb);
      lab.appendChild(el('span', '', u.username));
      body.appendChild(lab);
    });
    cbAll.checked = members.length > 0 && members.every((x) => sel.has(x.username));
    cbAll.onchange = () => {
      members.forEach((u) => { if (cbAll.checked) sel.add(u.username); else sel.delete(u.username); });
      members.forEach((u, i) => { body.querySelectorAll('.fav-vis-item input[type=checkbox]')[i + 1].checked = cbAll.checked; });
    };
    const foot = el('div', 'form-row');
    const bOk = el('button', 'primary', '保存');
    const bCancel = el('button', '', '取消');
    bCancel.onclick = closeModal;
    foot.appendChild(bOk);
    foot.appendChild(bCancel);
    body.appendChild(foot);
    bOk.onclick = async () => {
      try {
        const r = await api('POST', '/api/dispatch-item', { action: 'vis', value: cbAll.checked ? [] : members.filter((x) => sel.has(x.username)).map((x) => x.username) });
        const n = (r.value || []).length;
        if (visBtn) visBtn.lastChild.nodeValue = '客户/地址可见性：' + (n ? n + ' 人可见' : '所有人可见');
        closeModal();
        loadDispatch();
      } catch (e) { alert(e.message); }
    };
  }

  let dispatchHistory = null; // 历史记录缓存：预取后打开秒渲染

  async function refreshDispatchHistory() {
    // 后台静默刷新历史缓存；若历史弹窗正开着则同步重渲染
    try {
      dispatchHistory = await api('GET', '/api/dispatch-history');
      if (!$('#modal-mask').classList.contains('hidden') && ($('#modal-title').textContent || '').indexOf('历史') !== -1) {
        const body = $('#modal-body');
        body.innerHTML = '';
        renderDispatchHistoryBody(body);
      }
    } catch (e) { /* 静默 */ }
  }

  function renderDispatchHistoryBody(body) {
    const items = (dispatchHistory && dispatchHistory.items) || [];
    if (!items.length) { body.appendChild(el('div', 'modal-hint', '还没有任何外派申请记录')); return; }
    const tbl = el('table', 'stock-table dispatch-table history-table');
    const trh = el('tr');
    [['col-dp-date', '日期'], ['col-dp-by', '申请人'], ['col-dp-client', '客户名称'], ['col-dp-addr', '详细地址'], ['col-dp-matter', '事宜'], ['col-dp-note', '备注'], ['col-dp-appr', '批准'], ['col-dp-op', '操作']].forEach(([c, t]) => trh.appendChild(el('th', c, t)));
    const thead = el('thead');
    thead.appendChild(trh);
    tbl.appendChild(thead);
    const tbody = el('tbody');
    items.forEach((it) => {
      const tr = el('tr');
      if (it.approved === true) tr.classList.add('dp-row-yes');
      if (it.approved === false) tr.classList.add('dp-row-no');
      const mk = (cls, text, label) => { const td = el('td', cls); td.dataset.label = label; td.textContent = text; td.title = text; tr.appendChild(td); };
      mk('col-dp-date-t', it.date, '日期');
      mk('col-dp-by-t', it.by, '申请人');
      mk('col-dp-client-t', it.clientName || '', '客户名称');
      mk('col-dp-addr-t', it.address || '', '详细地址');
      mk('col-dp-matter-t', it.matter || '', '事宜');
      mk('col-dp-note-t', it.note || '', '备注');
      mk('col-dp-appr-t', dpApprText(it.approved), '批准');
      const tdOp = el('td', 'col-dp-op');
      tdOp.dataset.label = '操作';
      const bDel = actionButton('', 'remove', 'fav-del danger');
      bDel.textContent = '删除';
      bDel.title = '删除这条申请（含已过期的），删除后不可恢复';
      bDel.onclick = async () => {
        if (!confirm('删除「' + it.by + '」在 ' + it.date + ' 的外派申请？删除后不可恢复。')) return;
        try {
          await api('POST', '/api/dispatch-item', { action: 'delete', id: it.id });
          await refreshDispatchHistory(); // 重新拉取并重渲染本弹窗
          loadDispatch(); // 若删的是未过期条目，主列表同步
        } catch (e) { alert(e.message); }
      };
      tdOp.appendChild(bDel);
      tr.appendChild(tdOp);
      tbody.appendChild(tr);
    });
    tbl.appendChild(tbody);
    body.appendChild(tbl);
  }

  async function openDispatchHistoryModal() {
    openModal('全部外派历史记录（含已过期，倒序）', true);
    const body = $('#modal-body');
    body.appendChild(el('div', 'modal-hint', '所有外派申请的存档（含已过期从列表自动消失的），按日期从近到远排列；可删除单条。'));
    if (dispatchHistory) { renderDispatchHistoryBody(body); refreshDispatchHistory(); return; } // 预取缓存秒开
    body.appendChild(el('div', 'modal-hint', '加载中…'));
    try {
      dispatchHistory = await api('GET', '/api/dispatch-history');
    } catch (e) {
      body.innerHTML = '';
      body.appendChild(el('div', 'modal-hint', '加载失败：' + e.message));
      return;
    }
    body.innerHTML = '';
    body.appendChild(el('div', 'modal-hint', '所有外派申请的存档（含已过期从列表自动消失的），按日期从近到远排列；可删除单条。'));
    renderDispatchHistoryBody(body);
  }

  let dispatchStatsCache = null; // 统计缓存 { from, to, data }：预取后打开秒渲染

  function renderDispatchStatsTable(zone, r, from, to) {
    zone.innerHTML = '';
    const rangeTxt = (from || to) ? ('统计范围：' + (from || '最早') + ' ～ ' + (to || '至今')) : '统计范围：全部历史申请';
    zone.appendChild(el('div', 'modal-hint', rangeTxt + '（含已过期/已完成的申请）'));
    const users = (r && r.users) || [];
    if (!users.length) { zone.appendChild(el('div', 'modal-hint', '该时间范围内还没有任何外派申请记录')); return; }
    const tbl = el('table', 'stock-table stats-table');
    const trh = el('tr');
    trh.appendChild(el('th', 'col-stats-user', '成员'));
    trh.appendChild(el('th', '', '申请次数'));
    const thead = el('thead');
    thead.appendChild(trh);
    tbl.appendChild(thead);
    const tbody = el('tbody');
    users.forEach((u) => {
      const tr = el('tr');
      tr.appendChild(el('td', 'col-stats-user-t', u.user));
      tr.appendChild(el('td', 'num stats-total', String(u.count || 0)));
      tbody.appendChild(tr);
    });
    tbl.appendChild(tbody);
    zone.appendChild(tbl);
  }

  async function renderDispatchStatsContent(zone, from, to) {
    zone.innerHTML = '';
    zone.appendChild(el('div', 'modal-hint', '统计中…'));
    try {
      const r = await api('POST', '/api/dispatch-stats', { from: from || '', to: to || '' });
      dispatchStatsCache = { from: from || '', to: to || '', data: r };
      renderDispatchStatsTable(zone, r, from, to);
    } catch (e) {
      zone.innerHTML = '';
      zone.appendChild(el('div', 'modal-hint', '加载失败：' + e.message));
    }
  }

  function refreshDispatchStats(zone, from, to) {
    // 后台静默刷新统计缓存；仅当统计弹窗仍开着时重渲染
    api('POST', '/api/dispatch-stats', { from: from || '', to: to || '' }).then((r) => {
      dispatchStatsCache = { from: from || '', to: to || '', data: r };
      if (!$('#modal-mask').classList.contains('hidden') && ($('#modal-title').textContent || '').indexOf('统计') !== -1) {
        renderDispatchStatsTable(zone, r, from, to);
      }
    }).catch(() => {});
  }

  function openDispatchStatsModal() {
    openModal('外派申请次数统计');    const body = $('#modal-body');
    const rangeRow = el('div', 'stats-range');
    body.appendChild(rangeRow);
    const mkDate = (labelText, value) => {
      const w = el('label', 'rf-field stats-date');
      w.appendChild(el('span', 'rf-label', labelText));
      const i = el('input');
      i.type = 'date';
      if (value) i.value = value;
      w.appendChild(i);
      rangeRow.appendChild(w);
      return i;
    };
    const now = new Date();
    const monthFirst = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-01';
    const todayStr = now.toLocaleDateString('sv-SE'); // 本地时区 YYYY-MM-DD
    const inFrom = mkDate('从', monthFirst);
    const inTo = mkDate('到', todayStr);
    const zone = el('div');
    const bGo = actionButton('查询', 'find', 'btn-query');
    bGo.onclick = () => {
      if (inFrom.value && inTo.value && inFrom.value > inTo.value) { alert('起始日期不能晚于结束日期'); return; }
      renderDispatchStatsContent(zone, inFrom.value, inTo.value);
    };
    rangeRow.appendChild(bGo);
    body.appendChild(zone);
    if (dispatchStatsCache && dispatchStatsCache.from === inFrom.value && dispatchStatsCache.to === inTo.value) {
      renderDispatchStatsTable(zone, dispatchStatsCache.data, inFrom.value, inTo.value); // 预取缓存秒开
      refreshDispatchStats(zone, inFrom.value, inTo.value); // 后台静默刷新
    } else {
      renderDispatchStatsContent(zone, inFrom.value, inTo.value);
    }
  }

  let priceEdit = null; // 价格表改价进行中 {name, value}
  let priceBatch = null; // 批量编辑进行中 {edits: {原始名: {name, price}}}
  let priceTotalMode = false; // 当前显示「总表」而不是某个机型
  let priceTotal = []; // 总表条目（apiCatalog 返回）
  let dragMachineId = null; // 拖动排序中正在拖的机型 id

  async function loadPriceData() {
    const box = $('#price-content');
    if (priceData && priceData.length) { renderPricePage(); refreshPrice(); return; } // 缓存秒开 + 后台静默刷新
    box.innerHTML = '';
    box.appendChild(el('div', 'modal-hint', '加载中…'));
    try {
      const r = await api('GET', '/api/catalog');
      priceData = r.machines || [];
      priceTotal = r.totalSheet || [];
      pricePerms = { canViewCost:me.role==='admin'||!!r.canViewCost, canEditPrice: !!r.canEditPrice, canEditMachine: !!r.canEditMachine, canEditTotal: !!r.canEditTotal, canChat: !!r.canChat }; // 功能权限表驱动
      if (!priceTotalMode && !priceMachineId || !priceData.some((m) => m.id === priceMachineId)) {
        const priced = priceData.find((m) => m.priced);
        priceMachineId = priced ? priced.id : (priceData[0] && priceData[0].id);
      }
    } catch (e) {
      box.innerHTML = '';
      box.appendChild(el('div', 'modal-hint', '加载失败：' + e.message));
      return;
    }
    renderPricePage();
  }

  function refreshPrice() {
    // 后台刷新：只更新数据重渲染；进行中的改价/批量编辑不被动覆盖（priceEdit/priceBatch 存在时跳过重渲染）
    api('GET', '/api/catalog').then((r) => {
      priceData = r.machines || [];
      priceTotal = r.totalSheet || [];
      pricePerms = { canViewCost:me.role==='admin'||!!r.canViewCost, canEditPrice: !!r.canEditPrice, canEditMachine: !!r.canEditMachine, canEditTotal: !!r.canEditTotal, canChat: !!r.canChat };
      if (!priceTotalMode && !priceMachineId || !priceData.some((m) => m.id === priceMachineId)) {
        const priced = priceData.find((m) => m.priced);
        priceMachineId = priced ? priced.id : (priceData[0] && priceData[0].id);
      }
      if (!priceEdit && !priceBatch) renderPricePage();
    }).catch(() => {});
  }

  function renderPricePage() {
    const canMachine = !!(pricePerms && pricePerms.canEditMachine); // 机型管理 = 功能权限表
    const tabs = $('#price-tabs');
    tabs.innerHTML = '';
    // 总表页签：与所有机型并列
    const bTotal = el('button', 'price-tab' + (priceTotalMode ? ' active' : ''), '📌 总表');
    bTotal.title = '所有已知配件的价格基准：改总表价格，所有同名配件同步';
    bTotal.onclick = () => { priceTotalMode = true; priceEdit = null; priceBatch = null; renderPricePage(); };
    tabs.appendChild(bTotal);
    (priceData || []).forEach((m) => {
      const b = el('button', 'price-tab' + (!priceTotalMode && m.id === priceMachineId ? ' active' : '') + (m.priced ? '' : ' disabled'),
        m.family + (m.priced ? '' : '（暂无价格）'));
      if (m.priced || canMachine) {
        b.onclick = () => { priceMachineId = m.id; priceTotalMode = false; priceEdit = null; priceBatch = null; renderPricePage(); };
      }
      // 有机型管理权限的人可拖动页签调整机型顺序
      if (canMachine) {
        b.draggable = true;
        b.title = m.family + '（拖动可调整机型顺序）';
        b.ondragstart = (e) => {
          dragMachineId = m.id;
          e.dataTransfer.effectAllowed = 'move';
          try { e.dataTransfer.setData('text/plain', m.id); } catch (err) { /* 忽略 */ }
        };
        b.ondragover = (e) => { e.preventDefault(); };
        b.ondrop = (e) => { e.preventDefault(); reorderMachineDrag(dragMachineId, m.id); };
        b.ondragend = () => { dragMachineId = null; };
      }
      tabs.appendChild(b);
    });

    if (canMachine && !priceTotalMode && priceMachineId) {
      const cur = (priceData || []).find((x) => x.id === priceMachineId);
      const ops = el('div', 'price-toolbar machine-ops');

      const bNew = actionButton('新增机型', 'add', 'btn-edit ok');
      bNew.onclick = () => openMachineModal();
      ops.appendChild(bNew);

      const bRules = actionButton('选型规则', 'edit', 'btn-edit');
      bRules.title = '查看/编辑该机型的报价原则（选型规则），可手动编辑或导入 md/txt 文件';
      bRules.onclick = () => openRulesModal();
      ops.appendChild(bRules);
      ops.appendChild(document.createTextNode(' '));

      const bRename = actionButton('改机型名', 'edit', 'btn-edit');
      bRename.title = '只改显示名，内部数据不受影响';
      bRename.onclick = () => openRenameModal();
      ops.appendChild(bRename);

      const bDel = actionButton('删除机型', 'remove', 'btn-edit danger');
      bDel.title = '删除该机型及其配件与改价记录（内置机型不支持）';
      bDel.onclick = () => deleteMachine();
      ops.appendChild(bDel);
      ops.appendChild(document.createTextNode(' '));

      if (cur && !cur.priced) {
        ops.appendChild(el('span', 'op-hint', ' 新机型还没有配件：用「批量导入」补充；未填选型规则时 AI 暂不自动选配它'));
      }
      ops.appendChild(el('span', 'op-hint', ' 机型顺序：直接拖动上方页签调整'));
      tabs.appendChild(ops);
    }
    renderPriceTable();
  }

  // 拖动排序：把 src 拖到 dst 的位置后整体保存
  async function reorderMachineDrag(srcId, dstId) {
    if (!srcId || !dstId || srcId === dstId) return;
    const ids = (priceData || []).map((m) => m.id);
    const from = ids.indexOf(srcId);
    const to = ids.indexOf(dstId);
    if (from < 0 || to < 0) return;
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    try {
      await api('POST', '/api/machine', { action: 'reorder', order: ids });
      await loadPriceData();
    } catch (e) { alert(e.message); }
  }

  // 删除机型（仅在线新增的机型；内置机型后端会拒绝）
  async function deleteMachine() {
    const m = (priceData || []).find((x) => x.id === priceMachineId);
    if (!m) return;
    if (!confirm('删除机型「' + m.family + '」？\n其配件、改价记录、选型规则将一并删除，且不可恢复。')) return;
    try {
      await api('DELETE', '/api/machine/' + encodeURIComponent(m.id));
      priceTotalMode = false;
      priceMachineId = null;
      await loadPriceData();
    } catch (e) { alert(e.message); }
  }

  // 查看/编辑机型选型规则（报价原则）：手动编辑或导入 md/txt 文件
  function openRulesModal() {
    const m = (priceData || []).find((x) => x.id === priceMachineId);
    if (!m) return;
    openModal('选型规则 — ' + m.family);
    const body = $('#modal-body');
    body.appendChild(el('div', 'modal-hint',
      '这是 AI 给该机型选配件时必须遵守的规则（报价原则）。改完立即对 AI 报价生效；填了规则、有配件的机型即可被 AI 选配。导入 .md/.txt 文件会【追加】到现有规则后面，不会覆盖（doc/docx 请先另存为 txt）。'));
    const ta = el('textarea', 'edit-input wide rules-ta');
    ta.rows = 12;
    ta.value = m.rulesMd || '';
    ta.placeholder = '报价原则（选型规则）：AI 选配该机型时必须遵守的规则';
    body.appendChild(ta);

    const fileRow = el('div', 'form-row');
    const file = el('input');
    file.type = 'file';
    file.accept = '.md,.markdown,.txt,.text,.doc,.docx';
    const bFile = actionButton('导入 md/txt 文件', 'folder', 'btn-edit');
    bFile.onclick = () => file.click();
    const fileHint = el('span', 'op-hint', '');
    file.onchange = () => {
      const f = file.files && file.files[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        const text = String(reader.result || '');
        if (text.indexOf('\u0000') !== -1) {
          alert('这个文件看起来是二进制格式（doc/docx）。请先用 Word/WPS「另存为 → 纯文本(.txt)」再导入。');
          return;
        }
        // 追加而不是替换：新内容粘在原有规则后面，管理员可再手动编辑后保存
        const cur = ta.value.replace(/\s+$/, '');
        ta.value = (cur ? cur + '\n\n' : '') + text.trim();
        fileHint.textContent = '已追加到现有规则后面：' + f.name + '（可继续编辑，点「保存规则」生效）';
      };
      reader.readAsText(f, 'utf-8');
    };
    fileRow.appendChild(bFile);
    fileRow.appendChild(document.createTextNode(' '));
    fileRow.appendChild(fileHint);
    file.style.display = 'none';
    fileRow.appendChild(file);
    body.appendChild(fileRow);

    const btns = el('div', 'form-row');
    const ok = el('button', 'btn-edit ok', '保存规则');
    const cancel = el('button', 'btn-edit', '取消');
    btns.appendChild(ok);
    btns.appendChild(document.createTextNode(' '));
    btns.appendChild(cancel);
    body.appendChild(btns);
    cancel.onclick = closeModal;
    ok.onclick = async () => {
      try {
        await api('POST', '/api/machine', { action: 'rules', id: m.id, rulesMd: ta.value });
        closeModal();
        await loadPriceData();
      } catch (e) { alert(e.message); }
    };
  }

  // 新增机型：名称必填；报价原则可粘贴或复制现有机型，留空则 AI 暂不选配该机型
  function openMachineModal() {
    openModal('新增机型');
    const body = $('#modal-body');
    body.appendChild(el('div', 'modal-hint',
      '建好后默认没有配件，用「批量导入」补充（配件内容与价格统一在总表维护）。报价原则可留空——留空时 AI 暂不自动选配它，用户点名时仍可报价。'));

    const mkField = (labelText, input) => {
      const row = el('div', 'form-row item-field');
      row.appendChild(el('label', '', labelText));
      row.appendChild(input);
      return row;
    };
    const inName = el('input', 'edit-input wide');
    inName.type = 'text';
    inName.placeholder = '机型名称，如：NF5180M6';
    const taRules = el('textarea', 'edit-input wide');
    taRules.rows = 5;
    taRules.placeholder = '报价原则（可留空）：AI 选配该机型时必须遵守的规则';
    const selCopy = el('select', 'edit-input wide');
    const o0 = el('option', '', '不复制报价原则');
    o0.value = '';
    selCopy.appendChild(o0);
    (priceData || []).forEach((m) => {
      const o = el('option', '', '复制「' + m.family + '」的报价原则');
      o.value = m.id;
      selCopy.appendChild(o);
    });
    body.appendChild(mkField('名称', inName));
    body.appendChild(mkField('报价原则', taRules));
    body.appendChild(mkField('或复制', selCopy));

    const row = el('div', 'form-row');
    const ok = actionButton('创建', 'add', 'btn-edit ok');
    const cancel = el('button', 'btn-edit', '取消');
    row.appendChild(ok);
    row.appendChild(document.createTextNode(' '));
    row.appendChild(cancel);
    body.appendChild(row);
    cancel.onclick = closeModal;
    ok.onclick = async () => {
      try {
        await api('POST', '/api/machine', {
          action: 'create',
          name: inName.value,
          rulesMd: taRules.value,
          copyFrom: selCopy.value || undefined,
        });
        closeModal();
        await loadPriceData();
      } catch (e) { alert(e.message); }
    };
  }

  // 改机型显示名（内部代号不变，改价/配件/历史数据不受影响）
  function openRenameModal() {
    const m = (priceData || []).find((x) => x.id === priceMachineId);
    if (!m) return;
    openModal('改机型名（只改显示名）');
    const body = $('#modal-body');
    const inName = el('input', 'edit-input wide');
    inName.type = 'text';
    inName.value = m.family;
    const row = el('div', 'form-row item-field');
    row.appendChild(el('label', '', '名称'));
    row.appendChild(inName);
    body.appendChild(row);
    const btns = el('div', 'form-row');
    const ok = el('button', 'btn-edit ok', '保存');
    const cancel = el('button', 'btn-edit', '取消');
    btns.appendChild(ok);
    btns.appendChild(document.createTextNode(' '));
    btns.appendChild(cancel);
    body.appendChild(btns);
    cancel.onclick = closeModal;
    ok.onclick = async () => {
      try {
        await api('POST', '/api/machine', { action: 'rename', id: m.id, name: inName.value });
        closeModal();
        await loadPriceData();
      } catch (e) { alert(e.message); }
    };
  }

  // 批量导入：从总表或其他机型勾选配件导入当前机型（机型来源的名称自动替换机型代号，总表原样导入）
  function openImportModal() {
    const target = priceMachineId;
    const targetM = (priceData || []).find((x) => x.id === target);
    if (!targetM) return;
    const sources = [{ id: '__TOTAL__', family: '📌 总表（按名字原样导入）' }]
      .concat((priceData || []).filter((m) => m.id !== target));
    openModal('批量导入配件到「' + targetM.family + '」');
    const body = $('#modal-body');

    const selRow = el('div', 'form-row item-field');
    selRow.appendChild(el('label', '', '来源机型'));
    const sel = el('select', 'edit-input wide');
    sources.forEach((m) => {
      const o = el('option', '', m.family);
      o.value = m.id;
      sel.appendChild(o);
    });
    selRow.appendChild(sel);
    body.appendChild(selRow);

    const checked = new Set();
    const info = el('div', 'modal-hint', '已勾选 0 项');
    const kwRow = el('div', 'form-row item-field');
    kwRow.appendChild(el('label', '', '搜索'));
    const inKw = el('input', 'edit-input wide');
    inKw.type = 'text';
    inKw.placeholder = '按名称/参数过滤';
    kwRow.appendChild(inKw);
    body.appendChild(kwRow);

    const list = el('div', 'imp-list');
    body.appendChild(list);

    const btnRow = el('div', 'form-row');
    const bAll = el('button', 'btn-edit', '全选(筛选结果)');
    const bNone = el('button', 'btn-edit', '清空勾选');
    const bGo = el('button', 'btn-edit ok', '导入勾选项');
    btnRow.appendChild(bAll);
    btnRow.appendChild(document.createTextNode(' '));
    btnRow.appendChild(bNone);
    btnRow.appendChild(document.createTextNode(' '));
    btnRow.appendChild(bGo);
    body.appendChild(btnRow);
    body.appendChild(info);

    function sourceItems() {
      const kw = inKw.value.trim().toLowerCase();
      let list;
      if (sel.value === '__TOTAL__') {
        list = priceTotal.filter((i) =>
          !kw || ((i.name + ' ' + (i.short || '') + ' ' + (i.note || '')).toLowerCase().includes(kw)));
      } else {
        const src = (priceData || []).find((m) => m.id === sel.value);
        list = ((src && src.items) || []).filter((i) =>
          !kw || ((i.name + ' ' + (i.short || '') + ' ' + (i.note || '')).toLowerCase().includes(kw)));
      }
      // 按名称字典序排列，与价格表一致，便于查找
      return list.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'));
    }
    function renderList() {
      list.innerHTML = '';
      const items = sourceItems();
      // 与价格表/总表一致：按配件分类分组（同一顺序），组内按名称字典序
      const groups = [];
      CAT_ORDER.forEach((cat) => {
        const g = items.filter((i) => (i.category || 'other') === cat);
        if (g.length) groups.push([CAT_LABELS[cat] || cat, g]);
      });
      items.filter((i) => CAT_ORDER.indexOf(i.category || 'other') === -1).forEach((i) => {
        groups.push([i.category || 'other', [i]]);
      });
      if (!items.length) {
        info.textContent = '没有匹配的配件，已勾选 ' + checked.size + ' 项';
        return;
      }
      groups.forEach(([label, g]) => {
        const head = el('div', 'imp-group');
        const allNames = g.map((i) => i.name);
        const cbAll = el('input');
        cbAll.type = 'checkbox';
        cbAll.checked = allNames.length > 0 && allNames.every((n) => checked.has(n));
        cbAll.title = '全选/取消本类';
        cbAll.onchange = () => {
          allNames.forEach((n) => (cbAll.checked ? checked.add(n) : checked.delete(n)));
          renderList();
        };
        head.appendChild(cbAll);
        head.appendChild(el('span', '', label + '（勾选=全选本类）'));
        list.appendChild(head);
        g.forEach((i) => {
          const r = el('div', 'imp-row');
          const cb = el('input');
          cb.type = 'checkbox';
          cb.checked = checked.has(i.name);
          cb.onchange = () => {
            if (cb.checked) checked.add(i.name); else checked.delete(i.name);
            info.textContent = '已勾选 ' + checked.size + ' 项';
          };
          const lab = el('label', '', i.name);
          r.appendChild(cb);
          r.appendChild(lab);
          r.appendChild(el('span', 'fz-price', i.price === null || i.price === undefined ? '—' : '¥' + fmt(i.price)));
          list.appendChild(r);
        });
      });
      info.textContent = '已勾选 ' + checked.size + ' 项';
    }
    sel.onchange = () => { checked.clear(); renderList(); };
    inKw.oninput = renderList;
    bAll.onclick = () => { sourceItems().forEach((i) => checked.add(i.name)); renderList(); };
    bNone.onclick = () => { checked.clear(); renderList(); };
    bGo.onclick = async () => {
      if (!checked.size) { alert('请先勾选要导入的配件'); return; }
      try {
        const r = await api('POST', '/api/catalog-items-import', {
          machine: target, source: sel.value, names: Array.from(checked),
        });
        closeModal();
        await loadPriceData();
        alert('导入完成：' + r.imported + ' 个' + (r.skipped && r.skipped.length ? '，跳过 ' + r.skipped.length + ' 个（目标机型已有同名或来源缺失）' : ''));
      } catch (e) { alert(e.message); }
    };
    renderList();
  }

  // 管理员改价（持久生效，存服务端）：报价与价格表口径同步；改价即彻底改，改错了就再改一次
  async function savePriceOverride(machineId, name, price) {
    await api('POST', '/api/price-override', { machine: machineId, name, price });
    priceEdit = null;
    await loadPriceData();
  }

  // 成本单独批量提交，避免仅改成本时触发总表对各机型售价的同步。
  async function saveBatchEdits(items, machineId) {
    const isTotal = !machineId;
    const changes = [], costs = [];
    for (const orig of Object.keys(priceBatch.edits)) {
      if (priceBatch.deletions && priceBatch.deletions.has(orig)) continue; // 待删行不提交修改
      const e = priceBatch.edits[orig];
      const cur = (items || []).find((i) => i.name === orig);
      if (!cur) continue; // 行已被其他操作删掉
      const newName = String(e.name || '').trim();
      const nameChanged = newName !== orig;
      const priceChanged = normPrice(e.price) !== normPrice(cur.price);
      if(isTotal && me.role==='admin' && normPrice(e.costPrice)!==normPrice(cur.costPrice)){
        const costPrice=normPrice(e.costPrice)===''?null:Number(e.costPrice);
        if(costPrice!=null&&(!Number.isFinite(costPrice)||costPrice<0||costPrice>1e12)){
          alert('成本价无效：'+orig);return;
        }
        costs.push({name:newName,costPrice});
      }
      if (!nameChanged && !priceChanged) continue;
      if (!newName) { alert('配件名不能为空（' + orig + '），请填好再保存'); return; }
      changes.push({
        oldName: orig,
        item: {
          name: newName,
          short: cur.short,
          category: cur.category,
          // 总表允许空价格（null）；机型配件必须要有价格
          price: isTotal ? (normPrice(e.price) === '' ? null : Number(e.price)) : (isFinite(Number(e.price)) ? e.price : cur.price),
          note: cur.note || '',
          attrs: cur.attrs || null,
          maxQty: cur.maxQty || null,
        },
      });
    }
    const deletions = isTotal && priceBatch.deletions ? Array.from(priceBatch.deletions) : [];
    if (!costs.length && !changes.length && !deletions.length) { priceBatch = null; renderPriceTable(); return; }
    if (deletions.length) {
      if (!confirm('将保存 ' + changes.length + ' 条修改，并删除 ' + deletions.length +
        ' 个配件：\n' + deletions.join('、') +
        '\n\n⚠️ 各机型里的同名配件将一并删除，且不可恢复。确定？')) return;
    }
    try {
      if (machineId) await api('POST', '/api/catalog-items-batch', { machine: machineId, changes });
      else if(changes.length||deletions.length){
        await api('POST', '/api/total-items-batch', { changes, deletions });
      }
      if(costs.length){
        try{await api('POST','/api/prices',{machine:'*',rows:costs})}
        catch(err){
          if(!changes.length&&!deletions.length)throw err;
          priceBatch=null;
          priceData=null;
          await loadPriceData();
          priceBatch={edits:Object.create(null),deletions:new Set()};
          for(const row of costs){
            const current=priceTotal.find(i=>i.name===row.name);
            if(current)priceBatch.edits[row.name]={...current,costPrice:row.costPrice};
          }
          renderPriceTable();
          alert('其他修改已保存，成本价保存失败，请核对后重试。'+err.message);
          return;
        }
      }
      priceData=null;
      priceBatch = null;
      await loadPriceData();
    } catch (e) { alert(e.message); }
  }

  // 机型内批量删除：仅从本机型移除所选配件，总表与其他机型完全不受影响
  async function confirmMachineDeletes(m) {
    const names = Array.from(priceBatch.deletions);
    if (!names.length) { alert('还没有标记要删除的配件：点每行的「删除」先标记'); return; }
    if (!confirm('将从机型「' + m.family + '」移除 ' + names.length + ' 个配件：\n' + names.join('、') +
      '\n\n仅影响本机型；总表与其他机型不受影响。确定？')) return;
    try {
      await api('POST', '/api/catalog-items-batch', { machine: m.id, deletions: names });
      priceBatch = null;
      await loadPriceData();
    } catch (e) { alert(e.message); }
  }

  // 管理员配件增删改（持久生效）：LLM 报价、价格表、校验统一使用生效目录。isTotal=true 时操作总表。
  function openItemModal(machineId, item, isTotal) {
    const isEdit = !!item;
    openModal(isEdit ? '编辑配件' : '新增配件');
    const body = $('#modal-body');
    const hint = el('div', 'modal-hint',
      '名称与参数说明要写清楚（型号/规格/容量/接口等），AI 报价按这里的内容理解并选用配件，无需改任何提示词。');
    body.appendChild(hint);

    const mkField = (labelText, input) => {
      const row = el('div', 'form-row item-field');
      const lab = el('label', '', labelText);
      row.appendChild(lab);
      row.appendChild(input);
      return row;
    };

    const inName = el('input', 'edit-input wide');
    inName.type = 'text';
    inName.value = isEdit ? item.name : '';
    inName.placeholder = '如：64GB DDR5 RDIMM 5600';

    const selCat = el('select', 'edit-input wide');
    const cats = CAT_ORDER.slice();
    if (isEdit && item.category && cats.indexOf(item.category) === -1) cats.push(item.category);
    cats.forEach((c) => {
      const opt = el('option', '', CAT_LABELS[c] || c);
      opt.value = c;
      if ((isEdit ? item.category : 'other') === c) opt.selected = true;
      selCat.appendChild(opt);
    });

    const inPrice = el('input', 'edit-input wide');
    inPrice.type = 'number';
    inPrice.min = '0';
    inPrice.value = isEdit && item.price !== null && item.price !== undefined ? String(item.price) : '';
    inPrice.placeholder = isTotal ? '售价（可留空）' : '单价（元）';

    const inNote = el('textarea', 'edit-input wide');
    inNote.rows = 3;
    inNote.placeholder = '参数说明：内存条数/频率、盘位接口、电源瓦数、槽位宽度等，AI 据此判断兼容与规则';
    inNote.value = isEdit ? (item.note || '') : '';

    const inAttrs = el('textarea', 'edit-input wide');
    inAttrs.rows = 2;
    inAttrs.placeholder = '附加参数 JSON（可选），如 {"capacityGB":64}';
    inAttrs.value = isEdit && item.attrs ? JSON.stringify(item.attrs) : '';

    body.appendChild(mkField('名称', inName));
    body.appendChild(mkField('分类', selCat));
    body.appendChild(mkField('售价', inPrice));
    body.appendChild(mkField('参数说明', inNote));
    body.appendChild(mkField('附加参数', inAttrs));

    const row = el('div', 'form-row');
    const ok = el('button', 'btn-edit ok', '保存');
    const cancel = el('button', 'btn-edit', '取消');
    row.appendChild(ok);
    row.appendChild(document.createTextNode(' '));
    row.appendChild(cancel);
    body.appendChild(row);

    cancel.onclick = closeModal;
    ok.onclick = async () => {
      if (isTotal) {
        // 客户端先行校验：空名 / 与总表重复，直接弹窗拒绝，不发请求
        const nm = inName.value.trim();
        if (!nm) { alert('配件名不能为空，请填写名称'); return; }
        if ((!isEdit || nm !== item.name) && priceTotal.some((t) => t.name === nm)) {
          alert('总表中已有同名配件：「' + nm + '」。\n请换一个名字，或直接编辑那个配件。');
          return;
        }
      }
      let attrs = null;
      const attrsRaw = inAttrs.value.trim();
      if (attrsRaw) {
        try { attrs = JSON.parse(attrsRaw); } catch (e) { alert('附加参数不是合法 JSON'); return; }
      }
      const payload = {
        machine: machineId,
        oldName: isEdit ? item.name : undefined,
        item: {
          name: inName.value,
          short: isEdit ? (item.short || undefined) : undefined, // 编辑时保留原简称
          category: selCat.value,
          price: inPrice.value,
          note: inNote.value,
          attrs,
          maxQty: isEdit ? (item.maxQty || undefined) : undefined,
        },
      };
      try {
        if (isTotal) await api('POST', '/api/total-item', { oldName: isEdit ? item.name : undefined, item: payload.item });
        else await api('POST', '/api/catalog-item', payload);
        closeModal();
        await loadPriceData();
      } catch (err) {
        alert(err.message);
      }
    };
  }

  async function deleteCatalogItem(machineId, item, isTotal) {
    if (isTotal) {
      if (!confirm('从总表删除「' + item.name + '」？\n⚠️ 所有机型里的同名配件将一并删除，且不可恢复！')) return;
      try {
        await api('DELETE', '/api/total-item/' + encodeURIComponent(item.name));
        await loadPriceData();
      } catch (e) { alert(e.message); }
      return;
    }
    if (!confirm('删除配件「' + item.name + '」？删除立即生效并同步给所有用户（AI 也不再选用它）。')) return;
    try {
      await api('DELETE', '/api/catalog-item/' + encodeURIComponent(machineId) + '/' + encodeURIComponent(item.name));
      await loadPriceData();
    } catch (err) {
      alert(err.message);
    }
  }

  // 把所有机型里有、总表里没有的配件加入总表
  async function syncTotal() {
    try {
      const r = await api('POST', '/api/total-sync');
      await loadPriceData();
      alert(r.added ? '已把 ' + r.added + ' 个新配件加入总表' : '总表已是最新（没有需要新增的配件）');
    } catch (e) { alert(e.message); }
  }

  // 总表视图：所有已知配件的价格基准。改总表价 → 所有机型同名配件的报价同步使用总表价。
  function renderTotalTable() {
    const box = $('#price-content');
    box.innerHTML = '';
    const canTotal = !!(pricePerms && pricePerms.canEditTotal); // 总表管理 = 功能权限表
    box.appendChild(el('div', 'price-banner admin',
      '总表 = 所有配件的唯一主数据：修改总表（价格/描述/名称/分类）会立即写穿到所有机型里的同名配件；删除总表配件时，所有机型里的同名配件一并删除。' +
      '机型页的「批量导入」可直接从总表选配件。'));

    if (canTotal) {
      const toolbar = el('div', 'price-toolbar');
      if (!priceBatch) {
        const addBtn = actionButton('新增配件', 'add', 'btn-edit ok');
        addBtn.classList.add('desk-only'); // 手机端隐藏：新增配件是桌面管理操作
        addBtn.onclick = () => openItemModal(null, null, true);
        toolbar.appendChild(addBtn);
        toolbar.appendChild(document.createTextNode(' '));
        const batchBtn = actionButton('批量编辑', 'edit', 'btn-edit');
        batchBtn.classList.add('desk-only'); // 手机端隐藏
        batchBtn.title = '直接在表格里一次改多个配件的名称和价格，也可勾选删除';
        batchBtn.onclick = () => { priceBatch = { edits: Object.create(null), deletions: new Set() }; renderPriceTable(); };
        toolbar.appendChild(batchBtn);
      } else {
        const saveBtn = el('button', 'btn-edit ok', '保存全部修改');
        saveBtn.onclick = async () => {
          saveBtn.disabled=cancelBtn.disabled=true;
          try{await saveBatchEdits(priceTotal,null)}
          finally{saveBtn.disabled=cancelBtn.disabled=false}
        };
        const cancelBtn = el('button', 'btn-edit', '取消批量');
        cancelBtn.onclick = () => { priceBatch = null; renderPriceTable(); };
        toolbar.appendChild(saveBtn);
        toolbar.appendChild(document.createTextNode(' '));
        toolbar.appendChild(cancelBtn);
        toolbar.appendChild(el('span', 'op-hint', ' 直接改名称和价格（可留空，稍后补）；点「删除」标记要删的行（再点撤销），改完点「保存全部修改」'));
      }
      box.appendChild(toolbar);
    }

    const kw = priceKeyword.trim().toLowerCase();
    const rows = priceTotal.filter((i) =>
      !kw || ((i.name + ' ' + (i.short || '') + ' ' + (i.note || '')).toLowerCase().includes(kw)));

    priceTools(box,'*',priceTotal,canTotal);
    const cols=priceColumns(canTotal);
    const tbl = el('table');
    const thead = el('thead');
    const trh = el('tr');
    cols.forEach((h, i) => {
      const th = el('th', i === 1 ? 'num' : (i === 2 ? 'op-col' : ''), h);
      trh.appendChild(th);
    });
    thead.appendChild(trh);
    tbl.appendChild(thead);

    const tbody = el('tbody');
    let shown = 0;
    const groups = [];
    CAT_ORDER.forEach((cat) => {
      const list = rows.filter((i) => (i.category || 'other') === cat);
      list.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'));
      if (list.length) groups.push([cat, list]);
    });
    rows.filter((i) => CAT_ORDER.indexOf(i.category || 'other') === -1).forEach((i) => {
      groups.push([i.category || 'other', [i]]);
    });

    groups.forEach(([cat, list]) => {
      const ctr = el('tr', 'cat-row');
      const ctd = el('td', '', '📌 ' + (CAT_LABELS[cat] || cat));
      ctd.colSpan = cols.length;
      ctr.appendChild(ctd);
      tbody.appendChild(ctr);
      list.forEach((i) => {
        const tr = el('tr');
        const toBeDeleted = !!(priceBatch && priceBatch.deletions && priceBatch.deletions.has(i.name));
        const tdName = el('td');
        if (priceBatch) {
          const e0 = priceBatch.edits[i.name] || (priceBatch.edits[i.name] = { name: i.name, price: i.price, costPrice:i.costPrice });
          const inN = el('input', 'edit-input batch-name');
          inN.type = 'text';
          inN.value = e0.name;
          inN.oninput = () => {
            e0.name = inN.value;
            tr.classList.toggle('batch-changed',
              e0.name !== i.name || normPrice(e0.price) !== normPrice(i.price) || normPrice(e0.costPrice)!==normPrice(i.costPrice));
          };
          tdName.appendChild(inN);
        } else {
          tdName.appendChild(document.createTextNode(i.name));
        }
        tr.appendChild(tdName);

        const tdPrice = el('td', 'num');
        if (priceBatch) {
          const e0 = priceBatch.edits[i.name];
          const inP = el('input', 'edit-input');
          inP.type = 'number';
          inP.min = '0';
          inP.placeholder = '可留空';
          inP.value = e0.price === null || e0.price === undefined ? '' : String(e0.price);
          inP.oninput = () => {
            e0.price = inP.value;
            tr.classList.toggle('batch-changed',
              e0.name !== i.name || normPrice(e0.price) !== normPrice(i.price) || normPrice(e0.costPrice)!==normPrice(i.costPrice));
          };
          tdPrice.appendChild(inP);
        } else {
          tdPrice.appendChild(el('span', '', i.price === null || i.price === undefined ? '—' : fmt(i.price)));
        }
        tr.appendChild(tdPrice);
        if(pricePerms?.canViewCost){
          if(priceBatch && me.role==='admin'){
            const e0=priceBatch.edits[i.name];
            const td=el('td','num');
            const input=el('input','edit-input');
            input.type='number';
            input.min='0';
            input.step='any';
            input.placeholder='可留空';
            input.setAttribute('aria-label',i.name+' 成本价');
            input.value=e0.costPrice??'';
            input.oninput=()=>{
              e0.costPrice=input.validity.badInput?'invalid':input.value;
              tr.classList.toggle('batch-changed',e0.name!==i.name ||
                normPrice(e0.price)!==normPrice(i.price)||normPrice(e0.costPrice)!==normPrice(i.costPrice));
            };
            td.append(input);
            tr.append(td);
          }else priceCell(tr,'*',i,'costPrice',me.role==='admin');
        }

        if (canTotal) {
          const tdOp = el('td', 'op-col');
          if (priceBatch) {
            const delBtn = el('button', 'btn-edit danger', toBeDeleted ? '撤销删除' : '删除');
            delBtn.onclick = () => {
              if (priceBatch.deletions.has(i.name)) priceBatch.deletions.delete(i.name);
              else priceBatch.deletions.add(i.name);
              renderPriceTable();
            };
            tdOp.appendChild(delBtn);
          } else {
            const editBtn = el('button', 'btn-edit', '编辑');
            editBtn.onclick = () => openItemModal(null, i, true);
            const delBtn = el('button', 'btn-edit danger', '删除');
            delBtn.onclick = () => deleteCatalogItem(null, i, true);
            tdOp.appendChild(editBtn);
            tdOp.appendChild(document.createTextNode(' '));
            tdOp.appendChild(delBtn);
          }
          tr.appendChild(tdOp);
        }
        if (toBeDeleted) tr.classList.add('batch-del');
        tbody.appendChild(tr);
        shown++;
      });
    });
    tbl.appendChild(tbody);
    if (!shown) {
      box.appendChild(el('div', 'modal-hint', '总表还没有配件：点「+ 新增配件」开始添加'));
      return;
    }
    box.appendChild(tbl);
  }


  function sumQuote(rows){
    return rows.some(r=>r.price==null)?null:Math.round(rows.reduce((sum,r)=>sum+r.subtotal,0)*100)/100;
  }
  function quoteRows(items){
    return [['配件','单价','数量','小计'],...items.map(i=>[i.name,i.price??'待定',i.qty,i.subtotal??'待定']),['合计金额','','',sumQuote(items)??'待定']];
  }
  function downloadButton(label,getRows){
    const button=el('button','qc-btn','导出'+label);
    button.onclick=()=>{
      const book=XLSX.utils.book_new();
      const sheet=XLSX.utils.aoa_to_sheet(getRows());
      sheet['!cols']=[{wch:42},{wch:16},{wch:16},{wch:16}];
      XLSX.utils.book_append_sheet(book,sheet,label);
      XLSX.writeFile(book,label+'.xlsx');
    };
    return button;
  }
  function priceColumns(op){
    return ['配件','售价',...(pricePerms?.canViewCost?['成本价']:[]),...(op?['操作']:[])];
  }
  function priceButton(price,save){
    const b=el('button','btn-edit',fmt(price));
    b.onclick=async e=>{
      e.stopPropagation();
      const input=prompt('输入价格，留空清除本项价格',price??'');
      if(input===null)return;
      const n=input.trim()===''?null:Number(input);
      if(n!==null&&(!Number.isFinite(n)||n<0))return alert('价格无效');
      try{await save(n)}catch(err){alert(err.message)}
    };
    return b;
  }
  async function savePrices(machine,rows){
    await api('POST','/api/prices',{machine,rows});
    priceData=null;
    await loadPriceData();
  }
  function priceCell(tr,id,item,key,edit){
    const price=key==='salePrice'?item.price:item.costPrice;
    const td=el('td','num');
    const display=price==null?'—':fmt(price);
    if(edit){
      const button=priceButton(price,n=>savePrices(id,[{name:item.name,[key]:n}]));
      button.className='price-value';
      button.type='button';
      button.textContent=display;
      button.title='点击修改'+(key==='salePrice'?'售价':'成本价');
      button.setAttribute('aria-label',item.name+' '+(key==='salePrice'?'售价':'成本价')+' '+display);
      td.append(button);
    }else td.append(display);
    tr.append(td);
  }
  function priceTools(box,id,items,canEdit){
    const admin=pricePerms?.canViewCost;
    const bar=el('div','price-toolbar');
    bar.append(downloadButton('配件价格',()=>[
      ['机型','配件','售价',...(admin?['成本价']:[])],
      ...items.map(i=>[id,i.name,i.price,...(admin?[i.costPrice]:[])])
    ]));
    if(canEdit){
      const pick=el('input');pick.type='file';pick.accept='.xlsx,.xls';
      const button=el('button','qc-btn','导入价格');
      button.onclick=()=>pick.click();
      pick.onchange=async()=>{
        try{
          const wb=XLSX.read(await pick.files[0].arrayBuffer(),{type:'array'});
          const rows=XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]).map(r=>{
            if(r['机型']!==id)throw Error('机型与当前表不符');
            const row={name:r['配件']};
            for(const [col,key] of [['售价','salePrice'],['成本价','costPrice']]){
              if(key==='costPrice'&&me.role!=='admin')continue;
              if(r[col]==null||String(r[col]).trim()==='')continue;
              if(!Number.isFinite(+r[col])||+r[col]<0)throw Error('价格无效 '+row.name);
              row[key]=+r[col];
            }
            return row;
          }).filter(r=>Object.keys(r).length>1);
          await savePrices(id,rows);
        }catch(err){alert(err.message)}
      };
      bar.append(button);
    }
    box.append(bar);
  }
  function renderPriceTable() {
    if (priceTotalMode) return renderTotalTable();
    const box = $('#price-content');
    box.innerHTML = '';
    const m = (priceData || []).find((x) => x.id === priceMachineId);
    if (!m) return;
    const canPrice = !!(pricePerms && pricePerms.canEditPrice); // 价格表内容管理 = 功能权限表

    if (canPrice) {
      box.appendChild(el('div', 'price-banner admin',
        '点击价格可单独修改。Excel 导入按机型和配件名称匹配，空白单元格保留现价。'));
      const toolbar = el('div', 'price-toolbar');
      if (priceBatch && priceBatch.mode === 'machine-delete') {
        const delBtn = el('button', 'btn-edit danger', '删除所选（' + priceBatch.deletions.size + '）');
        delBtn.onclick = () => confirmMachineDeletes(m);
        const cancelBtn = el('button', 'btn-edit', '取消');
        cancelBtn.onclick = () => { priceBatch = null; renderPriceTable(); };
        toolbar.appendChild(delBtn);
        toolbar.appendChild(document.createTextNode(' '));
        toolbar.appendChild(cancelBtn);
        toolbar.appendChild(el('span', 'op-hint', ' 点每行「删除」标记（再点撤销），确认后仅从本机型移除'));
      } else {
        const impBtn = actionButton('批量导入', 'upload', 'btn-edit');
        impBtn.title = '从总表或其他机型勾选配件批量导入当前机型';
        impBtn.onclick = () => openImportModal();
        toolbar.appendChild(impBtn);
        toolbar.appendChild(document.createTextNode(' '));
        const delBtn = el('button', 'btn-edit danger', '批量删除');
        delBtn.title = '标记多个配件，一次从本机型移除（总表不受影响）';
        delBtn.onclick = () => { priceBatch = { mode: 'machine-delete', deletions: new Set() }; renderPriceTable(); };
        toolbar.appendChild(delBtn);
      }
      box.appendChild(toolbar);
    }

    const kw = priceKeyword.trim().toLowerCase();
    const rows = (m.items || []).filter((i) =>
      !kw || ((i.name + ' ' + (i.short || '') + ' ' + (i.note || '')).toLowerCase().includes(kw)));

    const delMode = !!(priceBatch && priceBatch.mode === 'machine-delete');
    priceTools(box,m.id,m.items,canPrice);
    const cols = priceColumns(delMode);
    const tbl = el('table');
    const thead = el('thead');
    const trh = el('tr');
    cols.forEach((h, i) => {
      const th = el('th', i === 1 ? 'num' : (i === 2 ? 'op-col' : ''), h);
      trh.appendChild(th);
    });
    thead.appendChild(trh);
    tbl.appendChild(thead);

    const tbody = el('tbody');
    let shown = 0;
    const groups = [];
    CAT_ORDER.forEach((cat) => {
      const list = rows.filter((i) => (i.category || 'other') === cat);
      // 组内按名称字典序固定排序：新增/改名/导入的配件不再跑到列表末尾
      list.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'));
      if (list.length) groups.push([cat, list]);
    });
    rows.filter((i) => CAT_ORDER.indexOf(i.category || 'other') === -1).forEach((i) => {
      groups.push([i.category || 'other', [i]]);
    });

    groups.forEach(([cat, list]) => {
      const ctr = el('tr', 'cat-row');
      const ctd = el('td', '', CAT_LABELS[cat] || cat);
      ctd.colSpan = cols.length;
      ctr.appendChild(ctd);
      tbody.appendChild(ctr);
      list.forEach((i) => {
        const tr = el('tr');
        tr.appendChild(el('td', '', i.name));
        priceCell(tr,m.id,i,'salePrice',canPrice&&!delMode);
        if(pricePerms?.canViewCost){
          priceCell(tr,m.id,i,'costPrice',me.role==='admin'&&!delMode);
        }
        if (delMode) {
          const toBeDeleted = priceBatch.deletions.has(i.name);
          const tdOp = el('td', 'op-col');
          const delBtn = el('button', 'btn-edit danger', toBeDeleted ? '撤销删除' : '删除');
          delBtn.onclick = () => {
            if (priceBatch.deletions.has(i.name)) priceBatch.deletions.delete(i.name);
            else priceBatch.deletions.add(i.name);
            renderPriceTable();
          };
          tdOp.appendChild(delBtn);
          tr.appendChild(tdOp);
          if (toBeDeleted) tr.classList.add('batch-del');
        }
        tbody.appendChild(tr);
        shown++;
      });
    });
    tbl.appendChild(tbody);

    if (!shown) {
      box.appendChild(el('div', 'modal-hint', '没有匹配的配件'));
      return;
    }
    box.appendChild(tbl);
  }

  // ---------- 弹窗 ----------
  function openModal(title, wide) {
    $('#modal-title').textContent = title;
    $('#modal-body').innerHTML = '';
    $('#modal-box').classList.toggle('modal-wide', !!wide); // 账号管理等宽弹窗
    $('#modal-mask').classList.remove('hidden');
  }

  function closeModal() {
    $('#modal-mask').classList.add('hidden');
    $('#modal-body').innerHTML = '';
    $('#modal-box').classList.remove('modal-wide');
    $('#modal-box').classList.remove('ns-batch-wide'); // 无库存批量修改的加宽弹窗复位
  }

  function openHistoryModal(h) {
    openModal((h.clientName ? '给「' + h.clientName + '」· ' : '') + (h.machineName || h.machine || '报价') + ' · 合计 ¥' + fmt(h.total));
    const body = $('#modal-body');
    if (h.text) body.appendChild(el('div', 'qc-line', '需求：' + h.text));
    if (h.clientName) body.appendChild(el('div', 'qc-line', '客户：' + h.clientName));
    if (h.machineVariant) body.appendChild(el('div', 'qc-line', '版本：' + h.machineVariant));

    body.appendChild(el('div', 'qc-sub', '简洁版'));
    body.appendChild(el('pre', 'modal-pre', h.simple));

    body.appendChild(el('div', 'qc-sub', '复杂版'));
    const wrap=el('div');
    wrap.style.overflowX='auto';
    wrap.append(buildDetailTable(h.items,h.total,h.costQuote));
    body.append(wrap,downloadButton('售价报价',()=>quoteRows(h.items)));
    if(h.costQuote)body.append(downloadButton('成本报价',()=>quoteRows(h.costQuote.items)));
    if (h.missing && h.missing.length) {
      const d = el('div', 'qc-sub warn', '缺项');
      body.appendChild(d);
      h.missing.forEach((m) => body.appendChild(el('div', 'qc-line', '· ' + m.name + (m.reason ? '（' + m.reason + '）' : ''))));
    }
    body.appendChild(el('div', 'qc-line', '总价：' + fmt(h.total)));

    const foot = el('div', 'form-row');
    const b1 = el('button', '', '复制简洁版');
    const b2 = el('button', '', '复制复杂版');
    const bEdit = actionButton('编辑这份报价', 'edit');
    bEdit.title = '按刚生成报价时的形式打开：可改配件、价格、数量、插入删除，改完可另存为新历史';
    bEdit.onclick = () => openHistoryEditable(h);
    b1.onclick = () => copyText(h.simple, b1);
    b2.onclick = () => copyText(h.detail, b2);
    foot.appendChild(bEdit);
    foot.appendChild(b1);
    foot.appendChild(b2);
    body.appendChild(foot);
  }

  // 把历史记录还原成可编辑的报价数据（与刚生成时同一套卡片：点配件名/单价/数量修改、可插入删除）
  function quoteFromHistory(h) {
    const items = [];
    const manual = {};
    (h.items || []).forEach((i) => {
      const price = i.price;
      const qty = Math.max(1, parseInt(i.qty, 10) || 1);
      if (i.manual) manual[i.name] = { qty, price };
      else items.push({ name: i.name, short: i.short || i.name, category: i.category || 'other', qty, price, note: i.note || '', subtotal: price * qty });
    });
    return {
      machine: h.machine, costQuote:h.costQuote,
      machineFamily: h.machineName || h.machine,
      machineVariant: h.machineVariant || null,
      requirement: { summary: h.text || '' },
      items,
      missing: h.missing || [],
      notes: [],
      checks: [],
      total: 0, simple: '', detail: '',
    };
  }

  // 历史报价编辑：弹窗里挂一张与刚生成时完全一样的可编辑报价卡（另存为新历史）
  function openHistoryEditable(h) {
    openModal('编辑历史报价' + (h.clientName ? '（给「' + h.clientName + '」）' : ''));
    const body = $('#modal-body');
    body.appendChild(el('div', 'modal-hint',
      '这是这份历史报价的可编辑副本：点配件名 / 单价 / 数量即可修改，可插入、删除配件。改完点卡片下方的「保存到历史」会另存为一条新记录，原记录保留。'));
    body.appendChild(buildQuoteCard(quoteFromHistory(h)));
  }

  async function openAdminModal() {
    openModal('账号管理', true); // 加宽弹窗：容纳岗位下拉 + 四个操作按钮 + 登录统计
    const body = $('#modal-body');

    const form = el('div', 'form-row');
    const inUser = el('input'); inUser.placeholder = '新账号（2-32位）';
    const inPass = el('input'); inPass.type = 'password'; inPass.placeholder = '初始密码（至少6位）';
    const btnAdd = actionButton('添加账号', 'add');
    form.appendChild(inUser); form.appendChild(inPass); form.appendChild(btnAdd);
    body.appendChild(form);
    const hint = el('div', 'modal-hint', '权限管理：请在「设置 → 功能权限管理」里按功能勾选每个账号的可用权限（管理员始终全部可用）。岗位名只是历史模板标签，不再决定权限。删除规则：admin 可以删除任何人（历史报价一并删除），唯独不能删除自己。');
    body.appendChild(hint);

    const listBox = el('div');
    body.appendChild(listBox);

    async function refresh() {
      listBox.innerHTML = '';
      try {
        const r = await api('GET', '/api/users');
        (r.users || []).forEach((u) => {
          const row = el('div', 'user-row');
          row.appendChild(el('span', 'u-name', u.username));
          row.appendChild(el('span', 'u-login', '登录 ' + (u.loginCount || 0) + ' 次 · ' + (u.lastLoginAt ? '最近 ' + new Date(u.lastLoginAt).toLocaleString('zh-CN') : '从未登录')));
          const isSelf = u.username === me.username;
          const isExtraAdmin = u.role === 'admin' && !isSelf; // 历史遗留的多余管理员：可改岗、可删除
          if (isExtraAdmin) {
            const warn = el('span', 'u-warn', '⚠️ 多余管理员');
            warn.title = '系统仅保留一个管理员：该账号始终拥有全部权限。如不再需要可直接删除。';
            row.appendChild(warn);
          }
          const tag = el('span', 'fav-vis-role', roleText(u.role)); // 历史模板标签（权限已改由功能权限表管理，岗位不再参与判断）
          row.appendChild(tag);
          const rstPass = actionButton('重设密码', 'key', 'u-del');
          rstPass.title = '为该用户设置新密码（用于忘记密码时）：对方当前密码立即失效，下次登录用新密码，登录后会被要求再次修改';
          rstPass.onclick = () => openResetPassModal(u.username);
          row.appendChild(rstPass);
          const rst = el('button', 'u-del', '清零登录');
          rst.title = '把该账号的登录次数与最近登录时间清零，重新计数';
          rst.onclick = async () => {
            if (!confirm('清零「' + u.username + '」的登录统计？')) return;
            try {
              await api('POST', '/api/users-login-reset', { username: u.username });
              refresh();
            } catch (e) { alert(e.message); }
          };
          row.appendChild(rst);
          if (!isSelf) {
            const imp = actionButton('模拟登录', 'eye', 'u-del');
            imp.title = '以该账号的身份查看系统（网页版新标签页；桌面版当前窗口打开，可用左下角「退出模拟」返回）';
            imp.onclick = async () => {
              if (!confirm('以「' + u.username + '」的身份打开查看页面？')) return;
              try {
                const r2 = await api('POST', '/api/users-impersonate', { username: u.username });
                if (isTauriApp) { location.href = location.pathname + '?imp=' + encodeURIComponent(r2.token); } // 桌面单窗口：原地跳转
                else { window.open(location.pathname + '?imp=' + encodeURIComponent(r2.token), '_blank'); }
              } catch (e) { alert(e.message); }
            };
            row.appendChild(imp);
          }
          const del = el('button', 'u-del', '删除');
          if (isSelf) { del.disabled = true; del.textContent = '不能删除自己'; }
          del.onclick = async () => {
            if (!confirm('确定删除账号「' + u.username + '」？该账号将立即失去所有权限。')) return;
            try {
              await api('DELETE', '/api/users/' + encodeURIComponent(u.username));
              refresh();
            } catch (e) { alert(e.message); }
          };
          row.appendChild(del);
          listBox.appendChild(row);
        });
      } catch (e) {
        listBox.appendChild(el('div', 'modal-hint', e.message));
      }
    }

    btnAdd.onclick = async () => {
      const username = inUser.value.trim();
      const password = inPass.value;
      if (!username || !password) { alert('请输入账号和密码'); return; }
      btnAdd.disabled = true;
      try {
        await api('POST', '/api/users', { username, password });
        inUser.value = ''; inPass.value = '';
        refresh();
      } catch (e) { alert(e.message); }
      finally { btnAdd.disabled = false; }
    };

    refresh();
  }

  // admin 重设用户密码弹窗（与「修改密码」弹窗同款样式）
  function openResetPassModal(username) {
    openModal('重设密码 — ' + username);
    const body = $('#modal-body');
    body.appendChild(el('div', 'modal-hint', '为「' + username + '」设置新密码：对方当前密码立即失效；下次登录用新密码，登录后系统会要求其再次修改。'));
    const inNew = el('input'); inNew.type = 'password'; inNew.placeholder = '新密码（至少 6 位）';
    const inNew2 = el('input'); inNew2.type = 'password'; inNew2.placeholder = '确认新密码';
    const foot = el('div', 'form-row');
    const bOk = el('button', 'primary', '确认重设');
    const bCancel = el('button', '', '取消');
    bCancel.onclick = closeModal;
    [inNew, inNew2].forEach((x) => body.appendChild(x));
    foot.appendChild(bOk);
    foot.appendChild(bCancel);
    body.appendChild(foot);
    bOk.onclick = async () => {
      const np = inNew.value;
      const perr = pwdPolicyClientError(np);
      if (perr) { alert('新密码不合规：' + perr); return; }
      if (np !== inNew2.value) { alert('两次输入的新密码不一致'); return; }
      bOk.disabled = true;
      try {
        await api('POST', '/api/users-reset-pass', { username, newPassword: np });
        alert('已重设「' + username + '」的密码。请把新密码告知对方：下次登录用新密码，登录后系统会要求其再次修改。');
        closeModal();
      } catch (e) { alert(e.message); }
      finally { bOk.disabled = false; }
    };
  }

  function openChangePassModal() {
    openModal('修改密码');
    const body = $('#modal-body');
    const inOld = el('input'); inOld.type = 'password'; inOld.placeholder = '原密码';
    const inNew = el('input'); inNew.type = 'password'; inNew.placeholder = '新密码（≥10位，含大小写字母+数字+符号）';
    const inNew2 = el('input'); inNew2.type = 'password'; inNew2.placeholder = '再输一遍新密码';
    const btn = el('button', '', '确认修改');
    const row = el('div');
    [inOld, inNew, inNew2].forEach((x) => { x.style.marginBottom = '10px'; x.style.width = '100%'; x.style.padding = '9px 10px'; x.style.border = '1px solid #ded8d7'; x.style.borderRadius = '8px'; row.appendChild(x); });
    row.appendChild(btn);
    body.appendChild(row);
    btn.onclick = async () => {
      const perr = pwdPolicyClientError(inNew.value);
      if (perr) { alert(perr); return; }
      if (inNew.value !== inNew2.value) { alert('两次输入的新密码不一致'); return; }
      btn.disabled = true;
      try {
        await api('POST', '/api/change-password', { oldPassword: inOld.value, newPassword: inNew.value });
        alert('修改成功，下次登录请使用新密码');
        closeModal();
      } catch (e) { alert(e.message); }
      finally { btn.disabled = false; }
    };
  }

  // ---------- 事件绑定 ----------
  $('#login-form').onsubmit = (e) => { e.preventDefault(); doLogin(); };
  $('#login-pass-toggle').onclick = () => setLoginPasswordVisible($('#login-pass').type === 'password');
  $('#send').onclick = send;
  $('#new-chat').onclick = () => {
    // 在其他页面时第一次点击 = 回到上次报价的界面；已经在报价页再点一次才真正新建
    if ($('#chat-page').classList.contains('hidden')) { showPage('chat'); return; }
    newChat();
  };
  $('#btn-history').onclick = () => { document.body.classList.remove('m-drawer-open'); showPage('history'); };
  $('#history-search').oninput = renderHistoryList;
  $('#btn-prices').onclick = () => showPage('price');
  $('#btn-stock').onclick = () => showPage('stock');
  $('#btn-dispatch').onclick = () => showPage('dispatch');
  $('#dispatch-search').oninput = () => renderDispatchPage();
  $('#btn-settings').onclick = () => openSettingsModal();
  $('#btn-exit-imp').onclick = () => {
    try { sessionStorage.removeItem('legendary_imp_token'); } catch (e) {}
    location.reload(); // 回到本窗口自己的登录态（admin 的 token 一直在 localStorage，无需重新输密码）
  };
  $('#stock-search').oninput = () => renderStockPage();
  $('#btn-logout').onclick = () => doLogout(false);
  $('#btn-admin').onclick = openAdminModal;
  $('#btn-change-pass').onclick = openChangePassModal;
  $('#modal-close').onclick = closeModal;
  // 弹窗只通过「保存/取消/✕」关闭：点窗格外部不退出，防止误触丢失正在编辑的内容

  const ta = $('#input');
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  ta.addEventListener('input', () => {
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 160) + 'px';
  });

  $('#price-search').addEventListener('input', () => {
    priceKeyword = $('#price-search').value;
    renderPriceTable();
  });

  // ---------- 手机适配（≤768px 生效；桌面端不受影响） ----------
  (function () {
    const mnav = $('#mobile-nav');
    const mmask = $('#mobile-mask');
    if (!mnav || !mmask) return;
    const drawer=$('#mnav-drawer');
    const closeDrawer=()=>{document.body.classList.remove('m-drawer-open');drawer.setAttribute('aria-expanded','false');};
    for(const b of mnav.querySelectorAll('button')){
      const icon=document.querySelector('#'+(b.dataset.target||'btn-history')+' svg')?.cloneNode(true)||$('#btn-history svg').cloneNode(true);
      if(b.dataset.page==='chat')icon.querySelector('path').setAttribute('d','M4 3h16v14H9l-5 4z M8 8h8 M8 12h5');
      b.prepend(icon);
    }
    mnav.addEventListener('click', (e) => {
      const b = e.target.closest('.mnav-btn');
      if (!b) return;
      if (b.id === 'mnav-drawer') {
        drawer.setAttribute('aria-expanded',String(document.body.classList.toggle('m-drawer-open')));
        return;
      }
      if(b.dataset.page==='chat'){showPage('chat');closeDrawer();return;}
      const t = document.getElementById(b.dataset.target);
      if (t) { t.click(); closeDrawer(); }
    });
    mmask.addEventListener('click', closeDrawer);

    $('.sidebar').addEventListener('click',e=>{if(e.target.closest('button'))closeDrawer();});
    document.addEventListener('keydown',e=>{if(e.key==='Escape')closeDrawer();});
    window.addEventListener('resize',()=>{if(window.innerWidth>768)closeDrawer();});
    // 报价输入框：手机端去掉桌面快捷键提示字样
    const DESK_PH = '输入需求，Enter 发送 / Shift+Enter 换行\n';
    const applyMobilePh = () => {
      const i = $('#input');
      if (i) i.placeholder = (window.matchMedia && window.matchMedia('(max-width: 768px)').matches) ? '输入报价需求…' : DESK_PH;
    };
    applyMobilePh();
    if (window.matchMedia) {
      try { window.matchMedia('(max-width: 768px)').addEventListener('change', applyMobilePh); } catch (e) { /* 老浏览器忽略 */ }
    }
  })();

  // ---------- 启动 ----------
  function showLogin() {
    $('#login-view').classList.remove('hidden');
  }

  if (token || impToken) {
    // 已有 token（或模拟登录）：尝试恢复会话
    api('GET', '/api/me')
      .then((r) => {
        me = { username: r.username, role: r.role, impersonatedBy: r.impersonatedBy || '', mustChange: !!r.mustChange };
        if (r.mustChange) { forceChangePassword(''); return; } // 会话恢复时若仍用初始密码：先强制改密
        enterApp();
      })
      .catch(() => {
        if (impToken) { // 模拟 token 失效：只退模拟，不动 admin 自己的登录
          sessionStorage.removeItem('legendary_imp_token');
          impToken = '';
        } else {
          token = '';
          localStorage.removeItem('legendary_token');
        }
        if (token) location.reload();
        else showLogin();
      });
  } else {
    showLogin();
  }
})();
