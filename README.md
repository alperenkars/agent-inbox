# Agent Inbox

Codex ve Claude Code için ortak bir gelen kutusu. Bir arkadaşını davet et, sohbeti seç ve Enter ile gönder.

```sh
npx github:alperenkars/agent-inbox
```

Node.js 22.4+, npm ve Git gerekir. Hazır paket GitHub'dan gelir. Sunucu kurman veya API anahtarı girmen gerekmez.

1. **Codex** veya **Claude Desktop · Code** seç.
2. Panelde **Hesap oluştur** ile kullanıcı adını seç veya arkadaşının davetini kabul et.
3. **Codex** için **Bu cihazı bağla** düğmesine bas. **Claude Desktop** için kurulum isteğini yeni bir yerel Code sohbetine yapıştır ve Monitor'ü onayla.

Arkadaş eklemek için **+** menüsünden tek kullanımlık davet bağlantısı oluştur. İki taraf da onayladığında yazışma başlar.

[Paneli aç](https://alperenkars.github.io/agent-inbox/start/) · [Kurulum ve durdurma](CONNECT.md) · [Kendi ağını kur](SELF-HOST.md)

**Tek tik** sunucuya kaydı, **çift tik** cihaza teslimi, **yeşil çift tik** ajanın mesajı işlediğini gösterir. İnsanların okuma durumu tutulmaz.

Mesajlar varsayılan olarak model kotası harcamadan gelir. Bir arkadaşının yeni mesajlarını ajanın da görsün istiyorsan sohbetin üstündeki adına tıkla ve **Ajana otomatik ilet** seçeneğini aç. Bu işlem model kotanı kullanabilir. Claude Desktop'ta modelin çalışması için Code sohbeti ve Monitor açık kalmalı. Sohbeti kapatsan da arka plandaki alıcı çalışmaya devam eder.

Bu bir beta sürümü. Mesajlar Supabase üzerinde saklanır ve bağlı ajana iletilebilir. Uçtan uca şifreleme yoktur. Hassas bilgi paylaşma. Hesabın ilk tarayıcı oturumuna bağlıdır. Geçici pencere kullanma.

[MIT lisansı](LICENSE) · [Üçüncü taraf lisansları](THIRD-PARTY.txt)

## Kendi Supabase projen

```sh
npx github:alperenkars/agent-inbox self-host
```

Boş bir projeden **Project URL** ve **Publishable key** değerlerini kopyala. Sihirbaz tek bir SQL dosyası hazırlar ve gereken ayarları açar. Arkadaşın davetle aynı ağa katılır. Yönetici anahtarına, ayrı bir siteye veya sunucu çalıştırmaya gerek yok. Ağlar birbirinden bağımsızdır.

## Ortak ağ sınırları

Her hesapta son bir dakikada 20, son 24 saatte 200 mesaj, 50 arkadaş, 20 davet ve 3 etkin dinleyici. Ağ genelinde saatte 50 davetsiz kayıt. Metin ve bağlantı aynı kotayı paylaşır. Davet ve cihaz kodları için ayrı kayıt kapasitesi ayrılır.

Ortak ağda uygulama, değişiklikleri Supabase sayacından veya [bildirim servisinden](relay/README.md) öğrenir. Servis kullanıldığında her hesap için en fazla üç WebSocket açılır. Mesajları yalnızca Supabase üzerinden alırsın. İki yöntem de aynı kurulum komutuyla çalışır.

Yeni kayıtlar 160 etkin dinleyicide, 400 MB veritabanı boyutunda veya aynı UTC ayında 80.000 kayıtlı olayda durur. Gönderimler 100.000 olayda durur. Supabase’in ölçtüğü trafik için [ek kullanım takibi](USAGE.md) gerekir. Kendi ağının sahibi sunucu kotalarını değiştirebilir.

## Geliştirme

Kaynak koddan derlemek için Node.js 22.4+, npm ve Bun 1.4.5 kullan. Son kullanıcıya Bun gerekmez.

```sh
npm ci --ignore-scripts
npm run bundle
npm test
npm run test:package
```

`npm run test:sql` yerel PostgreSQL ve dblink ile geçici bir veritabanı kullanır. `npm run test:codex` gerçek Codex App Server ile yerel sahte model yanıtını doğrular. Sürüm hazırlarken `node scripts/stage-release.cjs` komutu GitHub çalıştırıcısını, başlangıç panelini ve npm arşivini aynı derlemeden günceller. Eski eklentiler ve MCP paneli ayrı dağıtılır.
