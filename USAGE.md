# Free plan için kullanım takibi

Bu isteğe bağlı görev ağ yöneticisine yönelik. Kullanıcıların kurulumuna eklenmez. `009_limits.sql` sonrasında güvendiğin sunucuda Node.js 22.4+ ile çalıştır. Fatura planını değiştirmez.

## Önce kontrol et

Ortam değişkenlerini sunucunun gizli değer deposundan ver. Anahtarları komuta, depoya, tarayıcıya veya istemci yapılandırmasına yazma.

- `SUPABASE_ORG_SLUG` için organizasyonun kısa kimliğini kullan.
- `SUPABASE_ACCESS_TOKEN` için yalnız bu organizasyonda `billing_read` yetkili, süreli bir Supabase erişim belirteci kullan.

```sh
node scripts/report-usage.cjs
```

Komut yüzdeleri gösterir. Yönetim API’sindeki [geçerli fatura dönemini](https://supabase.com/docs/reference/api/v2-get-organization-billing-subscription) ve [organizasyonun sayaçlarını](https://supabase.com/docs/reference/api/v2-get-organization-usage-meter) okur. Supabase panelindeki **Usage** ekranıyla karşılaştır. Tüm projeler hesaba katılır.

## %80’de yeni profil açılışını durdur

- `SUPABASE_PROJECT_REF` değerini aynı organizasyondaki Agent Inbox projesinden al.
- `SUPABASE_SECRET_KEY` için o projenin yalnız sunucuda kullanılacak [gizli anahtarını](https://supabase.com/docs/guides/api/api-keys) kullan. Eski kurulumlarda `SUPABASE_SERVICE_ROLE_KEY` desteklenir. İkisi de geniş yetkilidir.

```sh
node scripts/report-usage.cjs --apply
```

Bu komutu kendi zamanlayıcında örneğin saatte bir çalıştır. Hatalı çıkışlar için uyarı kur. Araç zamanlayıcı kurmaz. Tüm ölçümler doğrulanır ve en yüksek kullanım en az %80 ise yalnızca tam sayı yüzdesini `gk_report_usage` işlevine yollar. `pauseWritten: false` bu çalıştırmada yazma yapılmadığını gösterir. Mevcut duraklatmayı kaldırmaz. Ağ hatasında çıkış kodu 1 olur. Yazma yanıtı kaybolduysa durumu SQL Editor’dan kontrol et.

```sql
select reported_percent from gk_private.limits where singleton;
```

Yeni dönemde paneli ve ölçümleri doğruladıktan sonra bu duraklatmayı kaldırmak için yönetici olarak çalıştır. Diğer yerel sınırlar geçerli kalır.

```sql
select public.gk_report_usage(0);
```

## Kapsam

[Free kotaları](https://supabase.com/docs/guides/platform/billing-on-supabase) için 2 milyon Realtime mesajı, 200 tepe bağlantı, 50 bin platform kullanıcısı ve 500 bin Edge Function çağrısı izlenir. [Önbellekli ve önbelleksiz veri çıkışı](https://supabase.com/docs/guides/platform/manage-your-usage/egress) ayrı ayrı 5 GB kabul edilir. Birimler [sayaç kataloğuna](https://supabase.com/docs/reference/api/v2-get-usage-meter-catalog) dayanır. Plan veya kota değişikliklerinde eşikleri gözden geçir.

[Bağlantı zirvesi](https://supabase.com/docs/guides/platform/manage-your-usage/realtime-peak-connections) dönem boyunca yüksek kalabilir. Her alıcı [ayrı bir teslimat](https://supabase.com/docs/guides/platform/manage-your-usage/realtime-messages) oluşturabilir. Yönetim API’si deneyseldir ve ölçümler gecikebilir. Sorgu hatasında kayıtlar kendiliğinden kapanmaz. Görev yalnızca yeni profilleri duraklatır. Mevcut oturumlar, Supabase Auth istekleri ve trafik devam edebilir. [Supabase maliyet kontrollerini](https://supabase.com/docs/guides/platform/cost-control) ayrıca incele.
