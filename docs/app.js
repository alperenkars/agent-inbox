const byId = id => document.getElementById(id);
const validHandle = value => typeof value === 'string' && /^[a-z][a-z0-9_]{1,23}$/.test(value);

function chooseClient(next) {
  for (const name of ['claude','codex']) {
    const selected = name === next;
    const tab = byId('tab-' + name);
    tab.ariaSelected = String(selected);
    tab.tabIndex = selected ? 0 : -1;
    byId(name).hidden = !selected;
  }
}

function enableTabs() {
  const names = ['claude','codex'];
  for (const name of names) {
    const tab = byId('tab-' + name);
    tab.onclick = () => chooseClient(name);
    tab.onkeydown = event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      let next = name === 'claude' ? 'codex' : 'claude';
      if (event.key === 'Home') next = 'claude';
      if (event.key === 'End') next = 'codex';
      chooseClient(next);
      byId('tab-' + next).focus();
    };
  }
  chooseClient('claude');
  byId('tabs').hidden = false;
}

function setupClaude(source) {
  byId('claude-open').href = 'claude://code/new';
  byId('install').textContent = source;
  byId('source-copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(source);
      byId('source-caption').textContent = 'Kopyalandı';
      byId('source-status').textContent = 'Kaynağı Claude’daki URL alanına yapıştır.';
    } catch {
      byId('source-status').textContent = 'Kaynak adresini seçip elle kopyala.';
    }
  };
  function step(setup) {
    byId('setup').hidden = !setup;
    byId('join').hidden = setup;
    byId(setup ? 'setup-title' : 'handle').focus();
  }
  byId('next').onclick = () => step(false);
  byId('back').onclick = () => step(true);
}

function joinClaude(inviteUrl) {
  const handle = byId('handle');
  const copy = byId('copy');
  const copyArgs = byId('copy-args');
  const join = byId('claude-join');
  const manual = byId('manual');
  const reveal = byId('reveal');
  const commandFor = value => '/agent-inbox:inbox ' + inviteUrl + ' ' + value;

  handle.oninput = () => {
    const ok = validHandle(handle.value);
    handle.ariaInvalid = String(Boolean(handle.value) && !ok);
    byId('hint').className = handle.value && !ok ? 'hint invalid' : 'hint';
    copy.disabled = !ok;
    copyArgs.disabled = !ok;
    join.hidden = !ok;
    if (!ok) join.removeAttribute('href');
    else join.href = 'claude://code/new?q=' + encodeURIComponent(commandFor(handle.value));
    manual.hidden = true;
    manual.value = '';
    reveal.hidden = true;
    reveal.onclick = null;
    byId('copy-status').textContent = '';
  };
  handle.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing && !join.hidden && validHandle(handle.value)) {
      event.preventDefault();
      copyArgs.click();
    }
  };
  async function copyInvitation(argsOnly) {
    if (copy.disabled || !validHandle(handle.value)) return;
    const name = handle.value;
    const command = argsOnly ? inviteUrl + ' ' + name : commandFor(name);
    const showText = () => {
      if (handle.value !== name) return;
      reveal.hidden = true;
      manual.value = command;
      manual.hidden = false;
      manual.select();
    };
    try {
      await navigator.clipboard.writeText(command);
      if (handle.value !== name) return;
      manual.value = '';
      manual.hidden = true;
      reveal.onclick = showText;
      reveal.hidden = false;
      byId('copy-status').textContent = argsOnly
        ? 'Kopyalandı. Seçtiğin komutun yanına yapıştırıp gönder.'
        : 'Kopyalandı. Yerel Code sohbetine yapıştırıp gönder.';
    } catch {
      if (handle.value !== name) return;
      byId('copy-status').textContent = 'Aşağıdaki metni kopyalayıp Code sohbetine yapıştır.';
      showText();
    }
  }
  copy.onclick = () => copyInvitation(false);
  copyArgs.onclick = () => copyInvitation(true);
}

// Only the deployment controls the installation source. The invite is sent
// to the preview RPC in a POST body. Only an explicit handoff can accept it.
async function inviteHandoff() {
  const inviteUrl = location.href;
  const token = location.hash.slice(1);
  if (location.search || !/^[a-f0-9]{64}$/.test(token)) {
    throw Error('Davet bağlantısı eksik veya geçersiz. Arkadaşından gelen bağlantının tamamını aç.');
  }
  const res = await fetch('./config.json', {cache:'no-store', redirect:'error'});
  if (!res.ok) throw Error('Davet hizmetine ulaşılamadı. Biraz sonra tekrar dene.');
  const {url, publishableKey, marketplaceRepo, marketplaceCommit, claudeMarketplaceTag} = await res.json();
  if (typeof url !== 'string' || !/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(url) ||
      typeof publishableKey !== 'string' || !/^sb_publishable_[A-Za-z0-9_-]+$/.test(publishableKey) ||
      typeof marketplaceRepo !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(marketplaceRepo) ||
      typeof marketplaceCommit !== 'string' || !/^[a-f0-9]{40}$/.test(marketplaceCommit)) {
    throw Error('Eklenti kaynağı doğrulanamadı. Daha sonra tekrar dene.');
  }
  const preview = await fetch(new URL('/rest/v1/rpc/gk_preview_invite', url), {
    method:'POST', redirect:'error', headers:{apikey:publishableKey,'Content-Type':'application/json'},
    body:JSON.stringify({p_token:token})
  });
  if (!preview.ok) throw Error('Davet şu anda kontrol edilemiyor. Biraz sonra tekrar dene.');
  const peer = await preview.json();
  if (!validHandle(peer)) throw Error('Davet kullanılmış veya süresi dolmuş. Arkadaşından yeni bir davet iste.');

  const prompt = [
    '@'+peer+' ile Codex içinde mesajlaşmak için bu daveti kabul etmek istiyorum.',
    'agent-inbox eklentisi için codex plugin marketplace add '+marketplaceRepo+' --ref '+marketplaceCommit+' ve codex plugin add agent-inbox@agent-inbox kullan. Eklentinin bu sürümündeki kurulum yönergelerini uygula.',
    'Kendi cihazım için gelen kutusunu hazırla, sabitle ve gelen mesajları alabilmem için yerel alıcıyı başlat.',
    'Davet bağlantım: '+inviteUrl
  ].join('\n');
  const link = byId('open');
  link.href = 'codex://new?' + new URLSearchParams({prompt}).toString();
  byId('title').textContent = '@' + peer + ' seni davet ediyor';
  link.hidden = false;
  if (typeof claudeMarketplaceTag !== 'string' || !/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(claudeMarketplaceTag)) {
    byId('notice').textContent = 'Bu daveti Codex uygulamasında kabul edebilirsin.';
    byId('codex').hidden = false;
    return;
  }
  byId('notice').textContent = 'Mesajlarını hangi uygulamada almak istersin?';
  setupClaude(marketplaceRepo + '#' + claudeMarketplaceTag);
  joinClaude(inviteUrl);
  enableTabs();
}

// A second invitation in the same tab changes only the fragment. Refresh
// both the preview and its handoff together before switching senders.
window.addEventListener('hashchange', () => location.reload());
inviteHandoff().catch(error => {
  byId('notice').textContent = error.name === 'Error' ? error.message : 'Davet doğrulanamadı. İnternet bağlantını kontrol edip tekrar dene.';
});
