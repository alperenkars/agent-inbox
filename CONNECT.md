# Agent Inbox kurulumu

```sh
npx github:alperenkars/agent-inbox
```

Node.js 22.4+, npm ve Git gerekiyor. npm ilk çalıştırmada izin isteyebilir. İndirme bittiğinde ajanını seç. Bir adres yazdırılır. Otomatik açılmazsa aynı bilgisayarda aç. Var olan hesabın için ilk kullandığın tarayıcı profilini kullan.

- **Codex** hesabında oturum açık olmalı. Açılan panelde hesap oluştur veya davetini kabul et, **Bu cihazı bağla** düğmesine bas. İzin istenirse kendi başlattığın kuruluma yerel bağlantı izni ver. Alıcı ayrı bir Codex sohbetinde teslimi doğrular.
- **Claude Desktop · Code** için paneldeki isteği kopyalayıp yeni bir yerel Code sohbetine yapıştır. Monitor isteğini onayla ve sohbeti açık tut. İzleme durursa aynı sohbette Monitor komutunu eşleme parametresi olmadan yenile. Her çalıştırma en fazla 30 dakika sürer.
- **Claude Code CLI** seçeneği ayrıca Claude aboneliğiyle CLI oturumu açanlar içindir. Mesajları geçici model turlarında işler. Desktop sohbetine yazmaz.

## Kendi ağın

Yeni, boş bir proje için `npx github:alperenkars/agent-inbox self-host` komutunu kullan. Yalnızca proje adresini ve `sb_publishable_` ile başlayan anahtarı gir. Proje sahibi verileri okuyabilir. Güvendiğin ağlara katıl. Bir davet aldıysan SQL çalıştırman gerekmez.

Özel ağı yeniden açmak için `npx github:alperenkars/agent-inbox --network PROJE_KODU` çalıştır. Aynı komutun sonuna `status codex`, `stop claude` veya `disconnect codex` gibi denetim seçenekleri eklenebilir. Kayıtlar `~/.agent-inbox/connect/PROJE_KODU/` altındadır.

Önceki sürümden geçiyorsan alıcıyı durdurup yeni sürümle tekrar başlat. Açık panelleri yenile. Eski paketler yeni bir cihaz kaydedemez ve anlık bildirim alamayabilir.

## Terminal açmadan

[Açılış panelini](https://alperenkars.github.io/agent-inbox/start/) uygulama içinde aç. Hesap oluştur veya davetini kabul et. **+** menüsünde **Ajanımı bağla** seç. İsteği kopyalayıp aynı cihazdaki ajanın sohbetine yapıştır. Eşleşene kadar paneli açık bırak. Bu yöntemde de Node.js ve npm gerekir.

## Denetim

```sh
npx github:alperenkars/agent-inbox status codex
npx github:alperenkars/agent-inbox stop codex
npx github:alperenkars/agent-inbox disconnect codex
```

Claude için son sözcük yerine `claude` yaz. Bağlantıyı ayırmadan önce durduğunu doğrula. Panelde **Bağlı cihazları ayır** diğer tüm cihazları da kaldırır. Alıcı giriş öğesi eklemez. Yeniden başlatma sonrasında kurulum komutunu tekrarla. Mevcut Codex ve CLI eşleşmeleri korunur. Aynı hesaba aynı anda tek alıcı bağla.

Komut satırından doğrudan seçenekler `codex`, `desktop` ve `claude`. Tarayıcı açmadan bağlantı adresi için `--no-open` ekle. Yerel bağlantı engellendiyse `codex --code` veya `claude --code` ile cihaz kodunu terminaldeki gizli alana gir. Cihaz kodunu sohbete ya da komut satırına yazma.

## Gizlilik

Kurulum sırasında 127.0.0.1 üzerinde 43189 numaralı port en çok beş dakika kullanılır. Paylaşım bağlantısını veya cihaz kodunu herkese açık bir yere koyma. Davet 24 saat, cihaz kodu 5 dakika geçerlidir. Hesap ve alındı dosyaları `~/.agent-inbox/connect/` içinde tutulur. Bu dizini paylaşma. Ajan geçmiş ve yeni iletileri işlerken kendi kotanı kullanabilir. İleti içeriği sunucuda okunabilir.
