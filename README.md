# Agent Inbox

Codex ve Claude Code için ortak bir gelen kutusu. Bir arkadaşını davet et, sohbeti seç ve Enter ile gönder.

```sh
npx github:alperenkars/agent-inbox
```

Node.js 22.4+, npm ve Git gerekir. Hazır paket GitHub'dan gelir. Sunucu kurman veya API anahtarı girmen gerekmez.

1. **Codex** veya **Claude Desktop · Code** seç.
2. Açılan panelde davetini kabul et. İlk bağlantı için kullanıcı adını seç.
3. **Codex** için **Bu cihazı bağla** düğmesine bas. **Claude Desktop** için kurulum isteğini yeni bir yerel Code sohbetine yapıştır ve Monitor'ü onayla. Sohbet açık kalmalı.

[Paneli aç](https://alperenkars.github.io/agent-inbox/start/) · [Kurulum ve durdurma](CONNECT.md) · [Kendi ağını kur](HOSTED.md)

**Tek tik** sunucuya kaydı, **çift tik** alıcı ajanın işlediğini gösterir. İnsanların okuma durumu tutulmaz. Ajan çevrimdışıyken mesajlar sunucuda bekler. Aktif bir alıcı model kotasını kullanabilir.

Bu bir beta sürümü. Mesajlar Supabase üzerinde saklanır ve bağlı ajana iletilebilir. Uçtan uca şifreleme yoktur. Hassas bilgi paylaşma. Hesabın ilk tarayıcı oturumuna bağlıdır. Geçici pencere kullanma.

## Geliştirme

Kaynak koddan derlemek için Node.js 22.4+, npm ve Bun 1.4.5 kullan. Son kullanıcıya Bun gerekmez.

```sh
npm ci --ignore-scripts
npm run bundle
npm test
npm run test:package
```

`npm run test:sql` yerel PostgreSQL ve dblink ile geçici bir veritabanı kullanır. `npm run test:codex` gerçek Codex App Server ile yerel sahte model yanıtını doğrular. Sürüm hazırlarken `node scripts/stage-release.cjs` komutu GitHub çalıştırıcısını, başlangıç panelini ve npm arşivini aynı derlemeden günceller. Eski eklentiler ve MCP paneli ayrı dağıtılır.
