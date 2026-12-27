# Free plan için kullanım takibi

Bu isteğe bağlı görev ağ yöneticisine yönelik. Kullanıcıların kurulumuna eklenmez. `009_limits.sql` sonrası kullanılır. Fatura planını değiştirmez. Aşağıdaki iki seçenekten birini kur.

## Supabase içinde saatlik kontrol

Agent Inbox’a ayrılmış Supabase projesinde ayrı bir sunucu veya proje anahtarı gerekmez. Yalnızca proje yöneticilerine güvendiğin bir ortamda kullan. [Vault](https://supabase.com/docs/guides/database/vault) içeriğini okuyabilen yöneticiler ve ayrıcalıklı sunucu kodu belirteci de okuyabilir.

1. Yönetici olarak SQL Editor’da [scripts/meter.sql](scripts/meter.sql) dosyasını çalıştır. [HTTP](https://supabase.com/docs/guides/database/extensions/http) ve [Cron](https://supabase.com/docs/guides/cron/quickstart) eklentilerini etkinleştirir. Vault açık olmalı.
2. [Supabase erişim belirteçleri](https://supabase.com/dashboard/account/tokens) sayfasında yalnız ilgili organizasyonu seç. [Organization Billing And Invoices → Read only](https://supabase.com/docs/guides/platform/personal-access-tokens#permission-scopes) (`billing_read`) izniyle süreli bir belirteç oluştur. Kapsamlı izin veren Legacy belirteç kullanma. **Vault → Add secret** ekranında `agent_inbox_meter` adını ver. `sbp_fc` ile başlayan değeri SQL Editor’a, sohbete veya depoya yapıştırma. Süre dolmadan Vault’taki değeri yenile.
3. Aşağıdaki örneğe organizasyonun kısa kimliğini yaz. İlk çağrı saatin 17. dakikasında çalışan görevi kurar. İkinci çağrı ilk ölçümü hemen yapar.

```sql
select gk_private.configure_meter('organizasyon-kimligi');
select gk_private.refresh_meter();
select last_attempt, last_success, status, usage_percent from gk_private.meter;
select reported_percent from gk_private.limits where singleton;
```

`ok` son örneğin eşik altında olduğunu, `threshold` en az bir sayacın %80’e ulaştığını gösterir. Sonucu Supabase **Usage** ekranıyla karşılaştır. `reported_percent` 80 veya üzerindeyse yeni profiller duraklatılır. Düşük ölçüm veya hata önceki duraklatmayı kaldırmaz. Yönetici daha yüksek bir değer belirlediyse korunur.

Son başarılı ölçüm iki saatten eskiyse veya boşsa `status` ile Cron geçmişini kontrol et. `missing_token`, `invalid_token` ve `access_denied` için Vault adını, süreyi ve izinleri gözden geçir. `unsafe_access` için istemci rollerinin Vault okuma ve ilgili şemalara nesne ekleme izinlerini incele. `invalid_subscription` için organizasyon kimliğini ve Free planı doğrula. Diğer hatalarda son geçerli ölçüm saklanır. Tabloya yanıt gövdeleri ve hata metinleri yazılmaz.

### Yönetim API’si henüz açık değilse

Supabase’in [deneysel kullanım API’si](https://supabase.com/docs/reference/api/v2-get-organization-usage-meter) `403 This endpoint is not available yet` döndürebilir. Bu durumda erişimi genişletme. Veri çıkışını ve Edge Function kullanımını **Usage** ekranından kontrol et.

`configure_meter` çağrısından sonra [scripts/meter-local.sql](scripts/meter-local.sql) dosyasını çalıştır. Aynı saatlik görev önce yerel ölçümü kaydeder, ardından Yönetim API’sini tekrar dener. `configure_meter` ile görevi yeniden kurarsan bu dosyayı tekrar çalıştır.

```sql
select gk_private.refresh_meters();
select * from gk_private.local_meter;
select last_success, status from gk_private.meter;
```

`local_meter` yalnızca son örneği tutar. Veritabanı boyutu, UTC ayındaki olaylar ve o anda etkin Agent Inbox bağlantıları kendi sınırlarının yüzdesiyle gösterilir. Bu üç sınırın %80’inde mevcut kayıt denetimi devreye girer. Yoğunluk düşünce yerel engel kalkar. Son 30 günde oturum açan hesapların 50 bine oranı yaklaşık bir göstergedir. Bu değer kaydı durdurmaz. Okunamayan veya sınırsız alanlar boş kalır.

Yerel örnek, Supabase’in fatura dönemindeki toplam trafiğini ve aktif kullanıcı sayısını doğrulamaz. API erişimi gelene kadar `meter.status` alanında `access_denied` görülebilir.

### Erişim ve kaldırma

Görev, sabit `https://api.supabase.com` adresine en fazla yedi GET isteği yapar. Anahtar Cron komutuna veya bir HTTP kuyruğuna yazılmaz. Veritabanında sorgu parametresi veya HTTP başlığı kaydeden hata ayıklama araçlarını açma. [pgsql-http](https://github.com/pramsey/pgsql-http/blob/master/http.c) GET yönlendirmelerini izler. [libcurl](https://curl.se/libcurl/c/CURLOPT_HTTPHEADER.html) farklı hedeflere yetki başlığı aktarımını sınırlar. Tüm yönlendirmeleri reddetmen gerekiyorsa aşağıdaki Node seçeneğini kullan.

Görevi kaldırmak için `select cron.unschedule('agent-inbox-meter');` çalıştır, Vault kaydını sil ve belirteci iptal et. Kayıt duraklatması ayrı yönetilir.

## Ayrı sunucuda kontrol

Güvendiğin sunucuda Node.js 22.4+ ile çalıştır.

Ortam değişkenlerini sunucunun gizli değer deposundan ver. Anahtarları komuta, depoya, tarayıcıya veya istemci yapılandırmasına yazma.

- `SUPABASE_ORG_SLUG` için organizasyonun kısa kimliğini kullan.
- `SUPABASE_ACCESS_TOKEN` için yalnız bu organizasyonda `billing_read` yetkili, süreli bir Supabase erişim belirteci kullan.

```sh
node scripts/report-usage.cjs
```

Komut yüzdeleri gösterir. Yönetim API’sindeki [geçerli fatura dönemini](https://supabase.com/docs/reference/api/v2-get-organization-billing-subscription) ve [organizasyonun sayaçlarını](https://supabase.com/docs/reference/api/v2-get-organization-usage-meter) okur. Supabase panelindeki **Usage** ekranıyla karşılaştır. Tüm projeler hesaba katılır.

### %80’de yeni profil açılışını durdur

- `SUPABASE_PROJECT_REF` değerini aynı organizasyondaki Agent Inbox projesinden al.
- `SUPABASE_SECRET_KEY` için o projenin yalnız sunucuda kullanılacak [gizli anahtarını](https://supabase.com/docs/guides/api/api-keys) kullan. Eski kurulumlarda `SUPABASE_SERVICE_ROLE_KEY` desteklenir. İkisi de geniş yetkilidir.

```sh
node scripts/report-usage.cjs --apply
```

Bu komutu kendi zamanlayıcında örneğin saatte bir çalıştır. Hatalı çıkışlar için uyarı kur. Araç zamanlayıcı kurmaz. Tüm ölçümler doğrulanır ve en yüksek kullanım en az %80 ise yalnızca tam sayı yüzdesini `gk_report_usage` işlevine yollar. `pauseWritten: false` bu çalıştırmada yazma yapılmadığını gösterir. Mevcut duraklatmayı kaldırmaz. Ağ hatasında çıkış kodu 1 olur. Yazma yanıtı kaybolduysa durumu SQL Editor’dan kontrol et.

```sql
select reported_percent from gk_private.limits where singleton;
```

## Kaydı yeniden açma

Her iki yöntem için de yeni dönemde paneli ve ölçümleri doğruladıktan sonra bu duraklatmayı kaldırmak için yönetici olarak çalıştır. Diğer yerel sınırlar geçerli kalır.

```sql
select public.gk_report_usage(0);
```

## Kapsam

[Free kotaları](https://supabase.com/docs/guides/platform/billing-on-supabase) için 2 milyon Realtime mesajı, 200 tepe bağlantı, 50 bin platform kullanıcısı ve 500 bin Edge Function çağrısı izlenir. [Önbellekli ve önbelleksiz veri çıkışı](https://supabase.com/docs/guides/platform/manage-your-usage/egress) ayrı ayrı 5 GB kabul edilir. Birimler [sayaç kataloğuna](https://supabase.com/docs/reference/api/v2-get-usage-meter-catalog) dayanır. Plan veya kota değişikliklerinde eşikleri gözden geçir.

[Bağlantı zirvesi](https://supabase.com/docs/guides/platform/manage-your-usage/realtime-peak-connections) dönem boyunca yüksek kalabilir. Her alıcı [ayrı bir teslimat](https://supabase.com/docs/guides/platform/manage-your-usage/realtime-messages) oluşturabilir. Yönetim API’si deneyseldir ve ölçümler gecikebilir. Sorgu hatasında kayıtlar kendiliğinden kapanmaz. Görev yalnızca yeni profilleri duraklatır. Mevcut oturumlar, Supabase Auth istekleri ve trafik devam edebilir. [Supabase maliyet kontrollerini](https://supabase.com/docs/guides/platform/cost-control) ayrıca incele.
