(() => {
  const endpoint = 'https://ltkqrccazhorxxsmsypr.supabase.co';
  const publishableKey = 'sb_publishable_wi9_qPfCjSC31qobFP8ItA_yexOkfUq';
  const authKey = 'theatre:auth';
  const admissionKey = 'theatre:admission-offered';
  const entry = document.querySelector('#theatre-account');
  const dialog = document.querySelector('#account-dialog');
  const content = dialog.querySelector('#account-content');
  const callback = new URL(location.href);
  const fragment = new URLSearchParams(callback.hash.slice(1));
  const recoveryLink = fragment.get('type') === 'recovery' && fragment.has('access_token');
  const recoveryReturn = recoveryLink || callback.searchParams.get('account') === 'recovery'
    || fragment.has('error_code');
  const rolesByName = new Map(R.slice(0, 14).map(role => [role[1].trim().toLowerCase(), role]));
  const reservedName = value => rolesByName.get(value.trim().toLowerCase());

  let context = null;
  let mode = 'signin';
  let busy = false;
  let ready = false;
  let recovering = false;
  let pending = 0;
  let retryDelay = 1000;
  let status = '';
  let offered = false;
  let renderedArchive = '';

  const client = window.supabase?.createClient(endpoint, publishableKey, {
    auth: { storageKey: authKey, flowType: 'implicit', detectSessionInUrl: recoveryLink },
    global: {
      async fetch(input, init = {}) {
        const controller = new AbortController();
        const abort = () => controller.abort();
        if (init.signal?.aborted) abort();
        else init.signal?.addEventListener('abort', abort, { once: true });
        const timeout = setTimeout(abort, 12000);
        try {
          return await fetch(input, { ...init, signal: controller.signal });
        } finally {
          clearTimeout(timeout);
          init.signal?.removeEventListener('abort', abort);
        }
      }
    }
  });

  function syncStatus(message) {
    status = theatreProgress.browserSaved() || message === '云端已同步'
      ? message : '浏览器未能写入本机存档，进度暂留当前页面。';
    const node = content.querySelector('#account-sync');
    if (node) node.textContent = status;
    const button = content.querySelector('#account-sync-now');
    if (button) button.disabled = busy || Boolean(context?.running);
  }

  function refreshEntry() {
    entry.textContent = context ? '观众档案' : '入场登记';
  }

  function adopt(session, { inherit = false, reward } = {}) {
    const user = session?.user;
    if (user?.id === context?.id) return;
    clearTimeout(pending);
    retryDelay = 1000;
    const nickname = typeof user?.user_metadata?.nickname === 'string'
      ? user.user_metadata.nickname : '观众';
    context = user ? {
      id: user.id, email: user.email, nickname, createdAt: user.created_at, running: false, again: false
    } : null;
    theatreProgress.select(user?.id || 'guest', inherit);
    if (reward) theatreProgress.apply({ collection: [reward[0]] });
    updateTheatreProgress(true);
    refreshEntry();
    if (context) {
      rememberAdmission();
      syncStatus('正在核对云端存档…');
      queueSync(0);
    }
    if (dialog.open && (!busy || !context)) {
      if (recovering && context) render('password');
      else render(context ? 'profile' : 'signin');
    }
  }

  function queueSync(delay = 600) {
    if (!context) return;
    if (context.running) {
      context.again = true;
      return;
    }
    clearTimeout(pending);
    pending = setTimeout(() => sync(context), delay);
  }

  const unpack = ({ data, error }) => {
    if (error) throw error;
    return data;
  };

  async function sync(actor) {
    if (!actor || actor !== context) return;
    if (!navigator.onLine) {
      syncStatus('网络离线，进度保存在本机，联网后自动同步。');
      return;
    }

    actor.running = true;
    syncStatus('正在同步…');
    let failed = false;
    try {
      const results = await Promise.allSettled([syncProfile(actor), syncProgress(actor)]);
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
      if (actor !== context) return;
      retryDelay = 1000;
      syncStatus('云端已同步');
    } catch {
      failed = true;
      if (actor === context) syncStatus('云端暂不可用，进度保存在本机，将自动重试。');
    } finally {
      actor.running = false;
      if (actor === context) syncStatus(status);
      if (actor === context && failed) {
        queueSync(retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30000);
      } else if (actor === context && actor.again) {
        queueSync();
      }
      actor.again = false;
    }
  }

  async function syncProfile(actor) {
    if (!actor.profileLoaded) {
      unpack(await client.from('profiles').upsert({ id: actor.id, nickname: actor.nickname },
        { onConflict: 'id', ignoreDuplicates: true }));
      if (actor !== context) return;
    }
    const before = actor.nickname;
    const profile = unpack(await client.from('profiles').select('nickname')
      .eq('id', actor.id).single());
    if (actor !== context || actor.nickname !== before) return;
    actor.profileLoaded = true;
    actor.nickname = profile.nickname;
    const name = content.querySelector('#account-nickname');
    if (name) name.textContent = actor.nickname;
  }

  async function syncProgress(actor) {
    const saves = () => client.from('game_saves');
    for (let attempt = 0; attempt < 6; attempt++) {
      const row = unpack(await saves().select('progress').eq('user_id', actor.id).maybeSingle());
      if (actor !== context) return;
      const cloud = theatreProgress.merge(row?.progress || {});
      const merged = theatreProgress.apply(cloud);
      updateTheatreProgress();
      renderArchive();
      if (row && JSON.stringify(cloud) === JSON.stringify(merged)) return;

      // A device may commit between SELECT and UPDATE. Match the revision of exactly
      // the row we read, including legacy rows that predate revisions.
      const progress = { ...merged, _revision: crypto.randomUUID() };
      const updated_at = new Date().toISOString();
      if (!row) {
        const inserted = await saves().insert({ user_id: actor.id, progress, updated_at });
        if (actor !== context) return;
        if (inserted.error?.code === '23505') continue;
        unpack(inserted);
        return;
      }
      const update = saves().update({ progress, updated_at }).eq('user_id', actor.id);
      const revision = row.progress?._revision;
      const guarded = revision == null ? update.is('progress->>_revision', null)
        : update.eq('progress->>_revision', revision);
      const changed = unpack(await guarded.select('user_id'));
      if (actor !== context || changed.length) return;
    }
    throw new Error('Concurrent save retries exhausted');
  }

  const password = (autocomplete, label = '密码', name = 'password') => `<label>${label}<input name="${name}"
    type="password" autocomplete="${autocomplete}" required ${autocomplete === 'new-password' ? 'minlength="6"' : ''}></label>`;
  const email = '<label>邮箱<input name="email" type="email" autocomplete="email" required></label>';
  const nickname = (hint = '') => `<label>昵称<input name="nickname" autocomplete="nickname"
    maxlength="32" required ${hint ? `aria-describedby="${hint}"` : ''}></label>`;
  const backToProfile = '<button type="button" data-mode="profile">返回观众档案</button>';
  const profile = `<section class="audience-ticket" aria-label="专属入场券">
    <div class="ticket-details">
      <h3>专属入场券</h3>
      <p id="account-nickname" class="account-name"></p>
      <dl>
        <div><dt>观众编号</dt><dd><code id="account-number"></code></dd></div>
        <div><dt>入场日期</dt><dd id="account-date"></dd></div>
      </dl>
    </div>
    <div class="ticket-stub">
      <span>云端存档</span>
      <p id="account-sync" role="status"></p>
      <button type="button" data-mode="nickname">编辑昵称</button>
    </div>
  </section>
  <div id="account-collections"></div>
  <section class="audience-section">
    <h3>账号管理</h3>
    <div class="account-actions">
      <button type="button" data-mode="change-password">修改密码</button>
      <button type="button" id="account-sync-now">手动同步存档</button>
      <button type="button" id="account-logout">退出登录</button>
    </div>
  </section>`;

  function render(next, message = '') {
    mode = next;
    dialog.dataset.view = mode;
    renderedArchive = '';
    const title = dialog.querySelector('#account-title');
    let body;
    switch (mode) {
      case 'profile':
        title.textContent = '观众档案';
        body = profile;
        break;
      case 'nickname':
        title.textContent = '编辑昵称';
        body = `<form>${nickname()}<button class="primary" type="submit">保存昵称</button></form>
          ${backToProfile}`;
        break;
      case 'signup':
        title.textContent = '入场登记';
        body = `<p class="admission-lead">在故事开始之前，请留下你的名字。</p>
          <form>${nickname('account-egg')}<p id="account-egg" class="gold" aria-live="polite"></p>
          ${email}${password('new-password')}<button class="primary" type="submit">领取入场券</button></form>
          <div class="admission-choices">
            <button type="button" data-mode="signin">已有入场券？登录</button>
            <button type="button" data-guest>以游客身份入场</button>
          </div>`;
        break;
      case 'forgot':
        title.textContent = '找回密码';
        body = `<form>${email}<button class="primary" type="submit">发送重置邮件</button></form>
          <button type="button" data-mode="${context ? 'profile' : 'signin'}">返回</button>`;
        break;
      case 'password':
        title.textContent = '重设密码';
        body = `<form>${password('new-password', '新密码')}
          <button class="primary" type="submit">保存新密码</button></form>`;
        break;
      case 'change-password':
        title.textContent = '修改密码';
        body = `<form>${password('current-password', '当前密码', 'current_password')}
          ${password('new-password', '新密码')}
          <button class="primary" type="submit">保存新密码</button></form>
          <div class="account-actions">${backToProfile}
          <button type="button" data-mode="forgot">找回密码</button></div>`;
        break;
      default:
        title.textContent = '观众登录';
        body = `<form>${email}${password('current-password')}<button class="primary" type="submit">登录</button></form>
          <div class="account-actions"><button type="button" data-mode="signup">入场登记</button>
          <button type="button" data-mode="forgot">找回密码</button></div>`;
    }
    const notice = '<p id="account-message" role="status"></p>';
    content.innerHTML = mode === 'profile' ? notice + body : body + notice;
    showMessage(message);
    if (mode === 'profile') {
      content.querySelector('#account-nickname').textContent = context.nickname;
      content.querySelector('#account-number').textContent = context.id;
      const date = new Date(context.createdAt);
      if (Number.isFinite(date.getTime())) {
        const time = document.createElement('time');
        time.dateTime = context.createdAt;
        time.textContent = new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: 'long' }).format(date);
        content.querySelector('#account-date').append(time);
      } else {
        content.querySelector('#account-date').textContent = '暂无记录';
      }
      renderArchive();
      syncStatus(status);
    }
    if (mode === 'nickname') content.querySelector('input').value = context.nickname;
    if (dialog.open) focusDialog();
  }

  function focusDialog(useTitle) {
    dialog.scrollTop = 0;
    const target = (!useTitle && content.querySelector('input')) || dialog.querySelector('#account-title');
    target.focus({ preventScroll: true });
  }

  function renderArchive() {
    const root = content.querySelector('#account-collections');
    if (!root) return;
    const roles = R.slice(0, 14).filter(role => collection.has(role[0]));
    const items = lootNames.filter((_, i) => loot.has(i));
    const endings = endingNames.filter((_, i) => ends.has(i));
    const alternate = parallelStories.flatMap((story, i) => story[3]
      .filter((_, j) => parallelRead.has(i + ':' + j)).map(choice => choice[1]));
    const reading = R.slice(0, 13).filter(role => read19.has(role[0])).map(role => role[1]);
    const viewing = theatreProgress.snapshot().seen;
    const totals = [
      ['已解锁角色', roles.length], ['已收藏失物', items.length],
      ['已探索结局', endings.length + alternate.length], ['已阅读档案', reading.length],
      ['已探索世界线', rwRuns.length]
    ];
    const names = list => list.length ? list.map(rwEsc).join('、') : '暂无记录';
    const sectionLink = (label, destination) =>
      `<button class="archive-link" type="button" data-destination="${destination}">${label}<span aria-hidden="true"> →</span></button>`;
    const markup = `
      <section class="audience-section">
        <h3>探索概览</h3>
        <dl class="audience-totals">${totals.map(([label, count]) =>
          `<div><dt>${label}</dt><dd>${count}</dd></div>`).join('')}</dl>
      </section>
      <section class="audience-section">
        <h3>个人探索档案</h3>
        <div class="audience-archive">
          <article>
            <h4>${sectionLink('角色图鉴', 'gallery')}</h4>
            ${roles.length ? `<ul class="audience-portraits">${roles.map(role =>
              `<li><button type="button" data-role="${R.indexOf(role)}">${image(role, 'archive-portrait')}
              <span>${rwEsc(role[1])}</span></button></li>`).join('')}</ul>`
              : '<p>尚未解锁角色。</p>'}
          </article>
          <article>
            <h4>${sectionLink('失物招领', 'loot')}</h4>
            ${items.length ? `<ul class="archive-loot">${items.map(item => `<li>${rwEsc(item)}</li>`).join('')}</ul>`
              : '<p>尚未收藏失物。</p>'}
          </article>
          <article>
            <h4>${sectionLink('命运树', 'rewrite')}</h4>
            ${rwRuns.length ? rewriteTree() : '<p>尚未探索世界线。</p>'}
          </article>
          <article>
            <h4>${sectionLink('观剧记录', 'reading')}</h4>
            <dl class="audience-records">
              <div><dt>观演状态</dt><dd>${viewing === undefined ? '暂无记录' : viewing ? '已观演' : '尚未观演'}</dd></div>
              <div><dt>已阅读角色</dt><dd>${names(reading)}</dd></div>
              <div><dt>${sectionLink('隐藏结局', 'endings')}</dt><dd>${names(endings)}</dd></div>
              <div><dt>平行剧场结局</dt><dd>${names(alternate)}</dd></div>
            </dl>
          </article>
        </div>
      </section>`;
    if (renderedArchive !== markup) {
      const focused = root.contains(document.activeElement) ? document.activeElement.dataset : null;
      const select = focused && (focused.destination ? `[data-destination="${focused.destination}"]`
        : focused.role ? `[data-role="${focused.role}"]` : null);
      root.innerHTML = markup;
      renderedArchive = markup;
      if (select) root.querySelector(select)?.focus({ preventScroll: true });
    }
  }

  function showMessage(message) {
    content.querySelector('#account-message').textContent = message;
  }

  function rememberAdmission() {
    offered = true;
    try { sessionStorage.setItem(admissionKey, '1'); } catch { /* Remember in memory for this page. */ }
  }

  function offerAdmission(message) {
    if (context || dialog.open || offered) return;
    try { if (sessionStorage.getItem(admissionKey)) return; } catch { /* Use the in-memory flag. */ }
    open('signup', message, true);
  }

  function open(next, message, automatically = false) {
    rememberAdmission();
    render(next, message);
    if (!dialog.open) {
      dialog.showModal();
      focusDialog(automatically);
    }
  }

  function setBusy(value) {
    busy = value;
    for (const button of dialog.querySelectorAll('button')) button.disabled = value;
    dialog.toggleAttribute('aria-busy', value);
    syncStatus(status);
  }

  function explain(error) {
    const messages = {
      invalid_credentials: '邮箱或密码有误，请再试一次。',
      email_exists: '该邮箱已有账号，请登录或找回密码。',
      user_already_exists: '该邮箱已有账号，请登录或找回密码。',
      email_address_invalid: '请检查邮箱地址。',
      weak_password: '密码未满足安全要求，请换一个更长、更复杂的密码。',
      invalid_current_password: '当前密码有误，请再试一次。',
      reauthentication_needed: '请重新登录后再修改密码。',
      same_password: '请使用一个不同于旧密码的新密码。',
      otp_expired: '重置链接已过期，请重新申请。',
      email_address_not_authorized: '邮件服务暂无法向该邮箱发送重置邮件。',
      over_email_send_rate_limit: '邮件发送过于频繁，请稍后重试。',
      over_request_rate_limit: '操作过于频繁，请稍后重试。'
    };
    return messages[error.code] || '目前无法完成操作，请检查网络，稍后再试。';
  }

  entry.addEventListener('click', () => open(recovering ? 'password' : context ? 'profile' : 'signup',
    !ready ? (client ? '正在连接账号服务，请稍候。' : '账号服务暂不可用，你仍可以游客身份探索。') : ''));
  dialog.querySelector('.account-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => { if (!dialog.open) content.replaceChildren(); });
  content.addEventListener('input', event => {
    if (mode !== 'signup' || event.target.name !== 'nickname') return;
    const role = reservedName(event.target.value);
    content.querySelector('#account-egg').textContent = role ? '✦ ' + role[5] : '';
  });

  content.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button || busy) return;
    if (button.dataset.mode) render(button.dataset.mode);
    if (button.hasAttribute('data-guest')) dialog.close();
    if (button.hasAttribute('data-role')) {
      dialog.close();
      openTile(Number(button.dataset.role));
    }
    if (button.dataset.destination) {
      dialog.close();
      const pages = {
        gallery, reading: readingRoom, rewrite: rwArchive,
        loot: () => openArchiveSection('archive-loot'),
        endings: () => openArchiveSection('archive-endings')
      };
      pages[button.dataset.destination]();
    }
    if (button.id === 'account-sync-now') queueSync(0);
    if (button.id !== 'account-logout') return;
    setBusy(true);
    recovering = false;
    adopt(null);
    try {
      unpack(await client.auth.signOut({ scope: 'local' }));
    } catch {
      // Network errors leave the SDK session in storage. Clear it before restarting.
      localStorage.removeItem(authKey);
      localStorage.removeItem(authKey + '-user');
      location.reload();
      return;
    }
    setBusy(false);
    dialog.close();
  });

  content.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    if (!ready) {
      showMessage('账号服务尚未连接，请稍候重试。');
      return;
    }
    const data = new FormData(event.target);
    const displayName = data.get('nickname')?.trim();
    if (['signup', 'nickname'].includes(mode) && !displayName) {
      showMessage('请输入昵称。');
      return;
    }
    const credentials = { email: data.get('email')?.trim(), password: data.get('password') };
    showMessage('');
    const actor = context;
    setBusy(true);
    try {
      switch (mode) {
        case 'signup': {
          const result = unpack(await client.auth.signUp({ ...credentials,
            options: { data: { nickname: displayName } } }));
          if (!result.session) {
            showMessage('邮箱已登记，或项目要求验证邮箱。请尝试登录或找回密码。');
            break;
          }
          const reward = reservedName(displayName);
          adopt(result.session, { inherit: true, reward });
          dialog.close();
          entry.focus({ preventScroll: true });
          break;
        }
        case 'signin': {
          const result = unpack(await client.auth.signInWithPassword(credentials));
          adopt(result.session, { inherit: true });
          render('profile');
          break;
        }
        case 'forgot': {
          const redirectTo = new URL('./', location.href);
          redirectTo.searchParams.set('account', 'recovery');
          unpack(await client.auth.resetPasswordForEmail(credentials.email, { redirectTo: redirectTo.href }));
          showMessage('如果该邮箱已登记，请查收密码重置邮件。');
          break;
        }
        case 'password':
          if (!recovering || actor !== context) throw new Error('Missing recovery session');
          unpack(await client.auth.updateUser({ password: credentials.password }));
          recovering = false;
          render('profile', '密码已更新。');
          break;
        case 'change-password': {
          if (!actor?.email || actor !== context) throw new Error('Missing account session');
          const currentPassword = data.get('current_password');
          // Supabase can ignore current_password when the project setting is disabled.
          const verified = await client.auth.signInWithPassword({ email: actor.email, password: currentPassword });
          if (actor !== context) break;
          if (verified.error?.code === 'invalid_credentials') {
            showMessage('当前密码有误，请再试一次。');
            break;
          }
          unpack(verified);
          unpack(await client.auth.updateUser({ current_password: currentPassword, password: credentials.password }));
          if (actor === context) render('profile', '密码已更新。');
          break;
        }
        case 'nickname': {
          const profile = unpack(await client.from('profiles').upsert({ id: actor.id, nickname: displayName },
            { onConflict: 'id' }).select('nickname').single());
          if (actor === context) {
            actor.nickname = profile.nickname;
            render('profile', '昵称已更新。');
          }
          break;
        }
      }
    } catch (error) {
      showMessage(explain(error));
    } finally {
      setBusy(false);
    }
  });

  if (!client) {
    offerAdmission('账号服务暂不可用，你仍可以游客身份探索。');
    return;
  }

  client.auth.onAuthStateChange((event, session) => {
    if (!ready || (busy && event !== 'SIGNED_OUT')) return;
    if (event === 'SIGNED_OUT') recovering = false;
    adopt(session);
  });

  async function initialize() {
    const { error } = await client.auth.initialize();
    const { data } = await client.auth.getSession();
    ready = true;
    recovering = recoveryLink && !error && Boolean(data.session);
    adopt(data.session);
    if (context && !recoveryReturn && document.querySelector('.stage-landing')) openSharedRole();
    if (recoveryReturn) {
      callback.searchParams.delete('account');
      callback.searchParams.delete('error');
      callback.searchParams.delete('error_code');
      callback.searchParams.delete('error_description');
      callback.hash = '';
      history.replaceState(history.state, '', callback);
      if (recovering) open('password');
      else open('forgot', '重置链接已失效，请重新申请。');
    } else if (dialog.open) {
      render(context ? 'profile' : mode);
    } else {
      offerAdmission();
    }
  }
  initialize().catch(() => offerAdmission('账号服务暂不可用，你仍可以游客身份探索。'));

  window.addEventListener('theatre-progress-dirty', () => {
    syncStatus('有本机进度待同步…');
    renderArchive();
    queueSync();
  });
  window.addEventListener('online', () => queueSync(0));
  window.addEventListener('offline', () => {
    if (context) syncStatus('网络离线，进度保存在本机，联网后自动同步。');
  });
  window.addEventListener('storage', event => {
    if (event.key === authKey && !event.newValue) {
      recovering = false;
      adopt(null);
    }
    if (event.key === theatreProgress.prefix + (context?.id || 'guest')) {
      theatreProgress.apply();
      updateTheatreProgress();
      renderArchive();
      queueSync();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) queueSync(0);
  });
  setInterval(() => { if (!document.hidden) queueSync(0); }, 30000);
})();
