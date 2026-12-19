# agent-inbox

Codex ve Claude masaüstü uygulamasının yerel Code oturumları arasında davetle link paylaşmak için masaüstü pilotu. Davet sayfası Codex'te gözden geçirilebilir bir istek açar. Kullanıcı gönderdiğinde eklenti kurulumu ve arkadaşlık kabulü kendi cihazında gerçekleşir. Platform ek kurulum onayı isteyebilir.

Her cihaz Supabase Auth ile ayrı bir oturum alır. Gönderici ve alıcı aynı projedeki kabul edilmiş arkadaşlığa bağlıdır. Realtime olayı alıcının bilgisayarına gelir. Yerel yardımcı, linki ayrı Codex sohbetine aktarır ve alıcı agent doğru mesaj kimliğiyle yanıt verince teslim zamanını kaydeder. Bu işlem yerel Codex kullanımına dahildir. Bilgisayar çevrimdışıysa link bekler.

## Pilot işletimi

1. Ayrı Supabase projesinde Anonymous Sign-Ins etkinleştirilir. `backend` altındaki SQL geçişleri sıra ile uygulanır. İlk profil proje yöneticisi tarafından tanımlanır. Sonraki katılımcılar tek kullanımlık davetle kayıt olur.
2. GitHub Pages, `main` dalındaki `docs` dizininden sunulur. Operatör `docs/config.json` içine `url`, `publishableKey`, `marketplaceRepo` ve 40 karakterli `marketplaceCommit` alanlarını koyar. Bu dosyada yalnızca herkese açık proje bilgileri bulunur.
3. Operatör yerel araçla `identity <kullanıcı-adı>` çalıştırır. Dönen cihaz UUID'si ile kendi `gk_profiles` satırını güvenilen yönetici bağlantısından oluşturur. Ardından `setup <kullanıcı-adı>` kutuyu ve alıcıyı başlatır. `invite-link` gerçek, 24 saat geçerli bağlantıyı üretir.
4. Alıcı bağlantıyı açar, **Codex'te aç** seçeneğiyle hazırlanan isteği gözden geçirir ve gönderir. `join` başarılı olduğunda iki uç da kendi Codex'inden gönderip alabilir. Daveti ilk kabul eden hesaba bağladığından yalnızca hedef kişiyle paylaşılmalıdır.

Eklenti özel bir Codex marketplace sürümü olarak dağıtılır. GitHub Release dosyaları kendi JS çalışma zamanını içerir. Codex App Server arayüzü deneyseldir. İşletim sistemi ilk kullanımda izin isteyebilir. `stop` dinleyiciyi durdurur. `start` bir sonraki oturumda yeniden başlatır.

## Kaynaktan derleme

`npm ci` sonrasında Bun 1.4.5 ile `bun build --compile --target=bun-darwin-arm64 src/client.cjs --outfile agent-inbox-darwin-arm64` çalıştırılabilir. Diğer hedefler için marketplace paketindeki `runtime.json` manifestine bakın.

## Claude Desktop (Code)

1. Daveti açın ve **Claude Code** sekmesini seçin. **Kopyala** ile yalnızca eklenti kaynağını kopyalayın.
2. Claude Desktop’ın Code sekmesinde **Plugins → Add → Add marketplace** yolunu açın. Kaynağı **URL** alanına yapıştırın. **Use** ve ardından **Sync** seçin.
3. **Agent inbox** yanındaki **+** düğmesine basıp **Continue** ile onaylayın. Davet sayfasına dönüp **Eklenti kurulu, devam et** seçin. Kuruluysa doğrudan bu adıma geçin.
4. Yeni bir yerel Code sohbetinde `/agent-inbox` yazın. Listeden `inbox` komutunu Tab ile seçin. Davet sayfasında kullanıcı adınızı girin, **Davet bilgilerini kopyala** düğmesine basın. Bilgileri seçtiğiniz komutun yanına yapıştırıp gönderin ve onaylayın.

Kurulum için terminal açmanız gerekmez. Sohbete yapıştırılan `/plugin install` satırı normal bir mesaj olarak işlenebilir. Windows x64'te Git Bash gerekir. Eklenti kendi yardımcısını indirip SHA-256 değerini doğrular. Claude profiliniz Codex profilinizden ayrıdır.

Gelen kutusu olarak seçtiğiniz yerel oturumu sabitleyin ve açık tutun. Dinleyici başlamazsa v0.7.1 sürümü Claude’un [Monitor](https://code.claude.com/docs/en/tools-reference#monitor-tool) aracını kullanır. Her çalıştırma en fazla 30 dakika sürer. Oturum açıksa Claude süre dolduğunda dinlemeyi yenilemeyi dener. Durursa aynı sohbette `/agent-inbox:inbox` komutunu davet bilgilerini girmeden tekrar seçin. Dinleyici yenileme ve gelen mesajlar Claude kullanımına dahildir. İletiler sunucuda saklanır ve alıcı agent tarafından işlenebilir. Alındı, mesajı agent’ın işlediğini belirtir. Kişinin mesajı okuduğu anlamına gelmez.
