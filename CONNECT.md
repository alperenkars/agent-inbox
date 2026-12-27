# Agent Inbox kurulumu

```sh
npx github:alperenkars/agent-inbox
```

Node.js 22.4+, npm ve Git gerekiyor. npm ilk çalıştırmada izin isteyebilir. İndirme bittiğinde ajanını seç. Bir adres yazdırılır. Otomatik açılmazsa aynı bilgisayarda aç. Var olan hesabın için ilk kullandığın tarayıcı profilini kullan.

- **Codex** hesabında oturum açık olmalı. Açılan panelde hesap oluştur veya davetini kabul et, **Bu cihazı bağla** düğmesine bas. İzin istenirse kendi başlattığın kuruluma yerel bağlantı izni ver. Codex otomatik iletilen mesajları ayrı bir sohbette işler.
- **Claude Desktop · Code** için paneldeki isteği kopyalayıp yeni bir yerel Code sohbetine yapıştır. Monitor isteğini onayla. Sohbet kapansa bile alıcı arka planda çalışır. Claude'un mesajları işlemesi için sohbeti açık tut. Monitor 30 dakika sonra durursa aynı sohbette komutu `--pair` ve eşleme kodu olmadan yenile.
- **Claude Code CLI** seçeneği ayrıca Claude aboneliğiyle CLI oturumu açanlar içindir. Mesajları geçici model turlarında işler. Desktop sohbetine yazmaz.

## Ajana otomatik iletme

Sohbetin üstündeki kişi adına tıkla ve **Ajana otomatik ilet** seçeneğini aç. Varsayılan olarak kapalıdır. Seçim yalnızca o kişiden bundan sonra gelecek metinler ve bağlantılar için geçerlidir. Kapatıp yeniden açarsan eski mesajlar ajana gönderilmez.

Tek tik mesajın sunucuya kaydedildiğini, çift tik karşı tarafın paneline veya alıcısına ulaştığını gösterir. Ajan işlediğinde çift tik yeşile döner. Bu işaretler kişinin mesajı okuduğu anlamına gelmez.

## Kendi ağın

Yeni, boş bir proje için `npx github:alperenkars/agent-inbox self-host` komutunu kullan. Yalnızca proje adresini ve `sb_publishable_` ile başlayan anahtarı gir. Proje sahibi verileri okuyabilir. Güvendiğin ağlara katıl. Bir davet aldıysan SQL çalıştırman gerekmez.

Özel ağı yeniden açmak için `npx github:alperenkars/agent-inbox --network PROJE_KODU` çalıştır. Aynı komutun sonuna `status codex`, `stop claude` veya `disconnect codex` gibi denetim seçenekleri eklenebilir. Kayıtlar `~/.agent-inbox/connect/PROJE_KODU/` altındadır.

Önceki sürümden geçiyorsan eski alıcıları durdur, açık panelleri yenile ve yeni sürümü başlat. Eski alıcılar kişi bazındaki tercihe uymayabilir. Özel ağlarda [014 geçişi](HOSTED.md) gerekir.

## Terminal açmadan

[Açılış panelini](https://alperenkars.github.io/agent-inbox/start/) uygulama içinde aç. Hesap oluştur veya davetini kabul et. **+** menüsünde **Ajanımı bağla** seç. İsteği kopyalayıp aynı cihazdaki ajanın sohbetine yapıştır. Eşleşene kadar paneli açık bırak. Bu yöntemde de Node.js ve npm gerekir.

## Denetim

```sh
npx github:alperenkars/agent-inbox status codex
npx github:alperenkars/agent-inbox stop codex
npx github:alperenkars/agent-inbox disconnect codex
```

Claude için son sözcük yerine `claude` yaz. `stop` alıcıyı durdurur ve eşleşmeyi korur. `status` ile durduğunu doğruladıktan sonra `disconnect` ile bu cihazı ayırabilirsin. Panelde **Bağlı cihazları ayır** diğer tüm cihazları da kaldırır.

Alıcı bağlantı kesildiğinde yeniden dener ve beklenmedik şekilde kapanırsa yeniden başlar. Elle durdurduysan eşleme kodu olmadan `codex`, `claude` (CLI) veya `receive claude` (yalnız cihaz) ile yeniden başlat. Aynı hesaba aynı anda tek alıcı bağla.

Komut satırından doğrudan seçenekler `codex`, `desktop` ve `claude`. Tarayıcı açmadan bağlantı adresi için `--no-open` ekle. Yerel bağlantı engellendiyse `codex --code` veya `claude --code` ile cihaz kodunu terminaldeki gizli alana gir. Cihaz kodunu sohbete ya da komut satırına yazma.

## macOS'ta otomatik başlatma

İsteğe bağlıdır. Eşleştirmeden sonra kendi kullanıcı hesabın için istediğin satırı çalıştır.

```sh
npx github:alperenkars/agent-inbox start-at-login codex
npx github:alperenkars/agent-inbox start-at-login claude
```

Sonraki oturum açılışında Codex alıcısı veya Claude'un yalnızca cihaz alıcısı başlar. Claude sohbeti kendiliğinden açılmaz. `stop` ile durdurduğun alıcı sen yeniden başlatana kadar kapalı kalır. Başlangıç öğesini kaldırmak için `start-at-login` yerine `no-start-at-login` kullan.

## Gizlilik

Kurulum sırasında 127.0.0.1 üzerinde 43189 numaralı port en çok beş dakika kullanılır. Paylaşım bağlantısını veya cihaz kodunu herkese açık bir yere koyma. Davet 24 saat, cihaz kodu 5 dakika geçerlidir. Hesap ve alındı dosyaları `~/.agent-inbox/connect/` içinde tutulur. Bu dizini paylaşma. Cihaza teslim model kotası harcamaz. Otomatik iletilen mesajlar model kotanı kullanabilir. İleti içeriği sunucuda okunabilir.
