# Ağ yöneticileri

Yeni proje için [kurulum sihirbazını](SELF-HOST.md) kullan. Kişisel bir sunucu, bağımsız arayüz veya Supabase Edge Function zorunlu değil. Yeni ve boş bir Supabase projesi gerekir. Oturum açma işlemleri projeye özel korumalar kullanır.

## 008 sürümünden yükseltme

Önce yeni paneli ve alıcıyı yayımla. Önceki panel ve alıcılar ilk kayıtta tek kullanımlık bilet alamaz. Açık paneli yenile, alıcıyı yeni paketle başlat. Mevcut oturumlar korunur.

```sh
node scripts/upgrade-008.cjs > upgrade.sql
```

Yalnız 001–008 geçişlerini tamamlamış Agent Inbox projesinde SQL Editor ile çalıştır. 009–013 tek işlemde uygulanır. Kurulum tamamlanınca `inbox_protection` alanında `ready` görünür. Boş projeye bu güncellemeyi uygulama.

## 011 sürümünden yükseltme

```sh
node scripts/upgrade-011.cjs > upgrade.sql
```

Yalnız 001–011 geçişlerini tamamlamış projede çalıştır. `inbox_013` sonucu `ready` olmalı. 012 kayıtları korur, 013 ortak ağ için bildirim seçeneklerini ekler. [Saatlik kullanım takibi](USAGE.md) isteğe bağlıdır. Özel ağ istemcileri doğrudan Supabase Realtime kullanmaya devam eder.

## Koruma kapsamı

- Kotalar sunucuda her profilin tüm cihazları için ortaktır. Gönderimi aynı mesaj kimliğiyle tekrarlamak ikinci kez sayılmaz. Bağlantı kodu sınırı saatte 10, kayıtlı cihaz sınırı ana cihaz dahil 10.
- Anonim Auth öncesi 90 saniyelik tek kullanımlık bilet gerekir. İstemci form tuzağını denetler. Sunucu bilet yaşını, tekrar kullanımı ve dakikada 30, saatte 300 bilet sınırını denetler. Bu hafif filtre otomatik kayıtları yavaşlatır. İnsan olduğunun kanıtı değildir. Supabase’in yerleşik CAPTCHA seçeneği bu sürümün başsız cihaz akışı ile uyumlu değildir.
- Davetsiz biletler dakikada 20, saatte 120 ile sınırlı. Adres bilgisi varsa aynı kaynaktan en fazla dakikada 6, saatte 12 davetsiz bilet verilir. Sunucu günlük takma kimlik kullanır. Güvenilmeyen veya eksik IP üstbilgilerinde genel kotalar geçerlidir. Doğrulanmış davet ve cihaz biletleri ilgili işlemin koduna ve oturumuna bağlıdır.
- Profil başına 3 etkin dinleme izni verilir. Her izin 90 saniye geçerlidir. İstemci 35 saniyede bir yeniler. Sunucu JWT oturumunu ve cihazı denetler. Geçmiş erişimi katılımcılara açıktır. Özel ağlarda ham soket sayısını Supabase yönetir.
- Ortak ağda `gk_private.relay.endpoint` boşsa istemci 2–12 saniye aralıkla yalnızca değişiklik sayacını okur. İsteğe bağlı [bildirim servisi](relay/README.md) ayrıca gerçek soketleri sınırlar. Doğrudan Supabase WebSocket erişimi proje düzeyinde ayrıca kapatılmalıdır. Önce yeni paneli ve dinleyicileri iki yönde doğrula. Özel ağlarda bu ayarı kapatma.
- Aylık olay sayısı davet, kabul, mesaj ve bağlantı kayıtlarını kapsar. Aktif izin sayısı, bu olay sayısı ve veritabanı boyutu yeni kayıt sırasında otomatik denetlenir. [Sağlayıcı ölçümleri](USAGE.md) ayrı çalışır. Ücretsiz planda kota dolarsa servis kısıtlanabilir.
- Ağ yöneticisi SQL Editor üzerinden `select * from gk_private.limits;` ile değerleri görebilir. Planını kontrol ettikten sonra örneğin `update gk_private.limits set message_day=500 where singleton;` çalıştırabilir. İstemciye hiçbir zaman yönetici anahtarı verme.

## İsteğe bağlı MCP

MCP paneli ayrı dağıtılır. `npm run build:hosted` sonrası `dist/hosted/index.html` ve ona ait özeti kullanan `dist/hosted/index.ts` birlikte yayımlanmalıdır. Ortak panelin kurulum akışı `start/`, özel ağlarınki `network/` yolundadır.
