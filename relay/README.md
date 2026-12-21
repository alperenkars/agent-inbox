# Ortak ağ bildirimleri

Ortak ağ yöneticisi bu hizmeti isteğe bağlı olarak çalıştırır. `gk_private.relay.endpoint` boşsa istemci Supabase üzerinden değişiklik sayacını izler. Codex ve Claude kullanıcıları ek bir şey kurmaz.

Her profil için bir SQLite Durable Object en fazla üç açık WebSocket kabul eder. Dördüncü bağlantı `429` alır. İstemci, Supabase üzerinden aldığı tek kullanımlık bileti `/listen` bağlantısındaki `agent-inbox.v1, ticket.<bilet>` alt protokolleriyle sunar. Sunucu yalnızca `agent-inbox.v1` seçer. İstemci yaklaşık beş dakikada bir yeni bileti metin olarak gönderir. Dördüncü dakikadan önce yapılan yenilemeler ve farklı dinleyiciye ait biletler bağlantıyı kapatır. Altıncı dakikada izin biter.

Veritabanı işlem tamamlandıktan sonra `/wake` adresine tek kullanımlık Bearer biletiyle boş bir POST gönderir. Gerçek alıcıları [Supabase işlevi](../backend/013_stream.sql) belirler. Aktarıcı en fazla iki odadaki bağlantılara yalnızca `sync` yazar. İstemciler mesajlarını kendi Supabase oturumlarıyla okur. Aktarıcıya oturum anahtarı, ileti içeriği veya kullanıcı adı gönderilmez.

`GET /health` yalnızca sürümü bildirir. Canlı teslimatı doğrulamak için alıcıdaki teslim zamanını da kontrol et.

Cloudflare [hız sınırları](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) veri merkezi başına yaklaşık değerlerdir. Geçersiz bir istek de [Workers kotasını](https://developers.cloudflare.com/workers/platform/limits/) tüketebilir. [Durable Objects kotalarını](https://developers.cloudflare.com/durable-objects/platform/pricing/) ayrıca izle. İstek başlıklarında kısa ömürlü biletler bulunduğundan başlık kaydı açma.

## Yerel doğrulama

Depo kökünde çalıştır. Testler yerel workerd üzerinde gerçek bağlantılar ve sahte Supabase yanıtları kullanır. Alarm testlerinde süreler kısaltılır.

```sh
npm install --prefix dist/relay-test --no-save --package-lock=false miniflare@4.20260515.0
NODE_PATH="$PWD/dist/relay-test/node_modules" node --test relay/local.test.cjs
WRANGLER_SEND_METRICS=false npx --yes wrangler@4.92.0 deploy --dry-run --config relay/wrangler.jsonc
```

## Ortak ağın dağıtımı

Yalnızca ortak ağ yöneticisi uygular. Ayrı Supabase projesi kullananlar bu adımı atlar.

1. Workers hesabında ücretsiz planı doğrula. `wrangler.jsonc` içindeki herkese açık Supabase adresi ve Publishable key ile `docs/config.json` eşleşmeli. Farklı bir Workers alt alanı kullanıyorsan derlemeden önce `relayUrl` değerini güncelle.
2. 013 geçişini tamamla ve yeni istemciyle sayaç üzerinden mesajın alındığını doğrula. `wrangler deploy --config relay/wrangler.jsonc` ile dağıt. `/health` için sürüm değeri 1 olmalı.
3. [pg_net](https://supabase.com/docs/guides/database/extensions/pg_net) uzantısını etkinleştir. Yönetici olarak `gk_private.relay` tablosunda `endpoint` alanını kendi servisinle eşleştir. Adres `https://` ile başlar ve sonunda yol bulunmaz. Yeniden bağlanan istemciler WebSocket kullanır.
4. Gerçek iletide yalnızca değişiklik sinyalinin geldiğini, bağımsız dördüncü soketin reddedildiğini ve iki alıcıda da alındı kaydının oluştuğunu doğrula. [Supabase Realtime ayarından](https://supabase.com/docs/guides/realtime/settings) ortak projenin doğrudan erişimini kapat ve iki yönü yeniden doğrula. Bu işlem aynı projedeki diğer Realtime kullanıcılarını da etkiler.

Geri dönüş için `update gk_private.relay set endpoint=null where singleton;` çalıştır ve istemcileri yeniden başlat. Yeniden başlatılmayan açık bağlantılar bir sonraki bilet yenilemesinde sayaç moduna geçer. Geçiş sırasında ajanlar bekleyen iletileri periyodik olarak kontrol eder.
