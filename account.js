(() => {
  const endpoint = 'https://ltkqrccazhorxxsmsypr.supabase.co';
  const publishableKey = 'sb_publishable_wi9_qPfCjSC31qobFP8ItA_yexOkfUq';
  const authKey = 'theatre:auth';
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
    context = user ? { id: user.id, nickname, running: false, again: false } : null;
    theatreProgress.select(user?.id || 'guest', inherit);
    if (reward) theatreProgress.apply({ collection: [reward[0]] });
    updateTheatreProgress(true);
    refreshEntry();
    if (context) {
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
      renderCollections();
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

  const password = (autocomplete, label = '密码') => `<label>${label}<input name="password"
    type="password" autocomplete="${autocomplete}" required ${autocomplete === 'new-password' ? 'minlength="6"' : ''}></label>`;
  const email = '<label>邮箱<input name="email" type="email" autocomplete="email" required></label>';
  const nickname = '<label>昵称<input name="nickname" autocomplete="nickname" maxlength="32" required></label>';

  function render(next, message = '') {
    mode = next;
    const title = dialog.querySelector('#account-title');
    let body;
    switch (mode) {
      case 'profile':
        title.textContent = '观众档案';
        body = `<p id="account-nickname" class="account-name"></p>
          <p id="account-sync" role="status"></p><div id="account-collections"></div>
          <div class="account-actions"><button type="button" data-mode="nickname">修改昵称</button>
          <button type="button" id="account-logout">退出登录</button></div>`;
        break;
      case 'nickname':
        title.textContent = '修改昵称';
        body = `<form>${nickname}<button class="primary" type="submit">保存昵称</button></form>
          <button type="button" data-mode="profile">返回观众档案</button>`;
        break;
      case 'signup':
        title.textContent = '入场登记';
        body = `<form>${nickname}<p id="account-egg" class="gold" aria-live="polite"></p>
          ${email}${password('new-password')}<button class="primary" type="submit">登记并入场</button></form>
          <button type="button" data-mode="signin">已有账号，登录</button>`;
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
      default:
        title.textContent = '观众登录';
        body = `<form>${email}${password('current-password')}<button class="primary" type="submit">登录</button></form>
          <div class="account-actions"><button type="button" data-mode="signup">入场登记</button>
          <button type="button" data-mode="forgot">找回密码</button></div>`;
    }
    content.innerHTML = body + '<p id="account-message" role="status"></p>';
    showMessage(message);
    if (mode === 'profile') {
      content.querySelector('#account-nickname').textContent = context.nickname;
      syncStatus(status);
      renderCollections();
    }
    if (mode === 'nickname') content.querySelector('input').value = context.nickname;
    if (dialog.open) (content.querySelector('input') || title).focus();
  }

  function renderCollections() {
    const root = content.querySelector('#account-collections');
    if (!root) return;
    const details = [
      ['角色图鉴', R.slice(0, 14).filter(role => collection.has(role[0])).map(role => role[1]), 14, 'gallery'],
      ['失物收藏', lootNames.filter((_, i) => loot.has(i)), lootNames.length, 'archive'],
      ['隐藏结局', endingNames.filter((_, i) => ends.has(i)), endingNames.length, 'archive'],
      ['平行剧场结局', parallelStories.flatMap((story, i) => story[3]
        .filter((_, j) => parallelRead.has(i + ':' + j)).map(choice => choice[1])), 18],
      ['改戏记录', rwRuns.map(run => actOne[run.path.at(-1)]?.[0]).filter(Boolean), null, 'rewrite']
    ];
    const fragment = document.createDocumentFragment();
    for (const [label, items, total, destination] of details) {
      const section = document.createElement('section');
      section.className = 'account-summary';
      const heading = document.createElement('h3');
      heading.textContent = label + ' · ' + items.length + (total === null ? '' : '/' + total);
      const names = document.createElement('p');
      names.textContent = items.length ? items.join('、') : '尚未探索';
      section.append(heading, names);
      if (destination && items.length) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.destination = destination;
        button.textContent = '查看' + label;
        section.append(button);
      }
      fragment.append(section);
    }
    if (root.textContent !== fragment.textContent) root.replaceChildren(fragment);
  }

  function showMessage(message) {
    content.querySelector('#account-message').textContent = message;
  }

  function open(next, message) {
    render(next, message);
    if (!dialog.open) dialog.showModal();
  }

  function setBusy(value) {
    busy = value;
    for (const button of dialog.querySelectorAll('button')) button.disabled = value;
    dialog.toggleAttribute('aria-busy', value);
  }

  function explain(error) {
    const messages = {
      invalid_credentials: '邮箱或密码有误，请再试一次。',
      email_exists: '该邮箱已有账号，请登录或找回密码。',
      user_already_exists: '该邮箱已有账号，请登录或找回密码。',
      email_address_invalid: '请检查邮箱地址。',
      weak_password: '密码未满足安全要求，请换一个更长、更复杂的密码。',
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
  content.addEventListener('input', event => {
    if (mode !== 'signup' || event.target.name !== 'nickname') return;
    const role = reservedName(event.target.value);
    content.querySelector('#account-egg').textContent = role ? '✦ ' + role[5] : '';
  });

  content.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button || busy) return;
    if (button.dataset.mode) render(button.dataset.mode);
    if (button.dataset.destination) {
      dialog.close();
      ({ gallery, archive, rewrite: rwArchive })[button.dataset.destination]();
    }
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
          render('profile', reward ? '✦ 已解锁角色：' + reward[1] : '入场登记完成。');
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

  if (!client) return;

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
    }
  }
  initialize();

  window.addEventListener('theatre-progress-dirty', () => {
    syncStatus('有本机进度待同步…');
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
      renderCollections();
      queueSync();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) queueSync(0);
  });
  setInterval(() => { if (!document.hidden) queueSync(0); }, 30000);
})();
