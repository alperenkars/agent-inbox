// Only deployment-owned config may name an installation source.
async function inviteHandoff() {
  const inviteUrl = location.href;
  const token = location.hash.slice(1);
  if (location.search || !/^[a-f0-9]{64}$/.test(token)) throw Error('Davet bağlantısı geçersiz.');
  const res = await fetch('./config.json', {cache: 'no-store', redirect: 'error'});
  if (!res.ok) throw Error('Davet hizmeti henüz yapılandırılmadı.');
  const {url, publishableKey, marketplaceRepo, marketplaceCommit, claudeMarketplaceTag} = await res.json();
  if (typeof url !== 'string' || !/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(url) ||
      typeof publishableKey !== 'string' || !/^sb_publishable_[A-Za-z0-9_-]+$/.test(publishableKey) ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(marketplaceRepo || '') ||
      !/^[a-f0-9]{40}$/.test(marketplaceCommit || '')) throw Error('Eklenti dağıtımı henüz hazır değil.');
  const preview = await fetch(new URL('/rest/v1/rpc/gk_preview_invite', url), {
    method:'POST', redirect:'error', headers:{apikey:publishableKey,'Content-Type':'application/json'},
    body:JSON.stringify({p_token:token})
  });
  if (!preview.ok) throw Error('Davet şu anda kontrol edilemiyor.');
  const peer = await preview.json();
  if (!/^[a-z][a-z0-9_]{1,23}$/.test(peer || '')) throw Error('Davet kullanılmış veya süresi dolmuş.');
  const prompt = [
    '@'+peer+' ile Codex içinde mesajlaşmak için bu daveti kabul etmek istiyorum.',
    'agent-inbox eklentisi için codex plugin marketplace add '+marketplaceRepo+' --ref '+marketplaceCommit+' ve codex plugin add agent-inbox@agent-inbox kullan. Eklentinin bu sürümündeki kurulum yönergelerini uygula.',
    'Kendi cihazım için gelen kutusunu hazırla, sabitle ve gelen mesajları alabilmem için yerel alıcıyı başlat.',
    'Davet bağlantım: '+inviteUrl
  ].join('\n');
  const link = document.getElementById('open');
  link.href='codex://new?'+new URLSearchParams({prompt}).toString();
  document.getElementById('title').textContent='@'+peer+' seni agent-inbox’a davet ediyor';
  document.getElementById('notice').textContent='Davetini hangi uygulamada kabul edeceğini seç.';
  if (!/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(claudeMarketplaceTag || '')) {link.hidden=false; return;}
  const install = '/plugin install agent-inbox --marketplace '+marketplaceRepo+'#'+claudeMarketplaceTag;
  document.getElementById('install').textContent = install;
  document.getElementById('claude-open').href = 'claude://code/new?q='+encodeURIComponent(install);
  const handle = document.getElementById('handle');
  const copy = document.getElementById('copy');
  const join = document.getElementById('claude-join');
  const commandFor = value => '/agent-inbox:inbox '+inviteUrl+' '+value;
  handle.oninput = () => {
    copy.disabled = !/^[a-z][a-z0-9_]{1,23}$/.test(handle.value);
    join.hidden = copy.disabled;
    if (join.hidden) join.removeAttribute('href');
    else join.href = 'claude://code/new?q='+encodeURIComponent(commandFor(handle.value));
    document.getElementById('manual').hidden = true;
    document.getElementById('copy-status').textContent = '';
  };
  copy.onclick = async () => {
    if (copy.disabled || !/^[a-z][a-z0-9_]{1,23}$/.test(handle.value)) return;
    const command = commandFor(handle.value);
    try {
      await navigator.clipboard.writeText(command);
      document.getElementById('copy-status').textContent = 'Kopyalandı. Code sohbetine yapıştırıp gönder.';
    } catch {
      const manual = document.getElementById('manual');
      manual.value = command; manual.hidden = false; manual.select();
    }
  };
  document.getElementById('claude').hidden=false;
  link.hidden=false;
}
inviteHandoff().catch(err=>{ document.getElementById('notice').textContent=err.message; });
