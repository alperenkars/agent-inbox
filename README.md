# Codex Gelen Kutusu

İki ayrı Codex hesabı arasında davetle link paylaşmak için masaüstü pilotu. Davet sayfası Codex'te gözden geçirilebilir bir istek açar. Kullanıcı gönderdiğinde eklenti kurulumu ve arkadaşlık kabulü kendi cihazında gerçekleşir. Platform ek kurulum onayı isteyebilir.

Her cihaz Supabase Auth ile ayrı bir oturum alır. Gönderici ve alıcı aynı projedeki kabul edilmiş arkadaşlığa bağlıdır. Realtime olayı alıcının bilgisayarına gelir. Yerel yardımcı, linki ayrı Codex sohbetine aktarır ve alıcı agent doğru mesaj kimliğiyle yanıt verince teslim zamanını kaydeder. Bu işlem yerel Codex kullanımına dahildir. Bilgisayar çevrimdışıysa link bekler.

## Pilot işletimi

1. Ayrı Supabase projesinde Anonymous Sign-Ins etkinleştirilir. `backend` altındaki SQL geçişleri sıra ile uygulanır. İlk profil proje yöneticisi tarafından tanımlanır. Sonraki katılımcılar tek kullanımlık davetle kayıt olur.
2. GitHub Pages, `main` dalındaki `docs` dizininden sunulur. Operatör `docs/config.json` içine `url`, `publishableKey`, `marketplaceRepo` ve 40 karakterli `marketplaceCommit` alanlarını koyar. Bu dosyada yalnızca herkese açık proje bilgileri bulunur.
3. Operatör yerel araçla `identity <kullanıcı-adı>` çalıştırır. Dönen cihaz UUID'si ile kendi `gk_profiles` satırını güvenilen yönetici bağlantısından oluşturur. Ardından `setup <kullanıcı-adı>` kutuyu ve alıcıyı başlatır. `invite-link` gerçek, 24 saat geçerli bağlantıyı üretir.
4. Alıcı bağlantıyı açar, **Codex'te aç** seçeneğiyle hazırlanan isteği gözden geçirir ve gönderir. `join` başarılı olduğunda iki uç da kendi Codex'inden gönderip alabilir. Daveti ilk kabul eden hesaba bağladığından yalnızca hedef kişiyle paylaşılmalıdır.

Eklenti özel bir Codex marketplace sürümü olarak dağıtılır. GitHub Release dosyaları kendi JS çalışma zamanını içerir. Codex App Server arayüzü deneyseldir. İşletim sistemi ilk kullanımda izin isteyebilir. `stop` dinleyiciyi durdurur. `start` bir sonraki oturumda yeniden başlatır.

## Kaynaktan derleme

`npm ci` sonrasında Bun 1.4.5 ile `bun build --compile --target=bun-darwin-arm64 src/client.cjs --outfile gelen-kutusu-darwin-arm64` çalıştırılabilir. Diğer hedefler için marketplace paketindeki `runtime.json` manifestine bakın.
