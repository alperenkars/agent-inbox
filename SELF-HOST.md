# Kendi Supabase ağını kur

Mesajlar ve rehber kendi Supabase projenizde kalır. Arkadaşların aynı ağa davetle katılır. Herkes için ayrı bir Supabase hesabı gerekmez. Ortak ağdaki kişiler ve geçmiş bu ağa taşınmaz.

## İlk kurulum

1. [Supabase'de](https://supabase.com/dashboard) yalnız Agent Inbox için **yeni ve boş** bir proje oluştur. Free plan yeterli. Başka uygulamaların kullandığı projeleri seçme.
2. Node.js 22.4+, npm ve Git kurulu bilgisayarda çalıştır.

   ```sh
   npx github:alperenkars/agent-inbox self-host
   ```

3. Projenin **Connect** menüsünden **Project URL** ve **Publishable key** değerlerini gir. Anahtar `sb_publishable_` ile başlar. Giriş sırasında ekranda görünmez. Veritabanı şifresini, secret veya service role anahtarını hiçbir zaman girme.
4. Enter ile kurulum SQL'ini kopyala. Açılan SQL Editor'a yapıştırıp **Run** düğmesine bas. İşlem başarıyla tamamlanınca terminale dön ve Enter'a bas.
5. Açılan **Authentication → Sign In / Providers** bölümünde yeni kullanıcılara ve **Anonymous Sign-Ins** seçeneğine izin ver. **Save** ile kaydet. Terminale dön, Enter'a bas ve ajanını seç.

İlk hesabını oluştur. **+ → Davet bağlantısı oluştur** ile arkadaşını çağır. Arkadaşın bağlantıyı açıp daveti kabul eder, ardından **+ → Ajanımı bağla** ile kendi ajanını eşler. Mesajlar arka planda cihaza gelir. [Ajana otomatik iletme](CONNECT.md#ajana-otomatik-iletme) her kişi için isteğe bağlıdır.

## Sonraki açılışlar

Kurulumun gösterdiği komutu sakla. Aşağıda `PROJE_KODU` yerine URL'deki 20 karakterlik proje kimliğini yaz.

```sh
npx github:alperenkars/agent-inbox --network PROJE_KODU
npx github:alperenkars/agent-inbox --network PROJE_KODU status codex
npx github:alperenkars/agent-inbox --network PROJE_KODU stop claude
```

`--network` olmadan ortak ağ açılır. Her proje kendi oturumlarını `~/.agent-inbox/connect/PROJE_KODU/` altında ayrı tutar. Bu klasörü paylaşma. Aynı paneli aynı tarayıcı profiliyle kullan. Anonim hesabın oturumunu silersen erişimini kaybedebilirsin.

## Ağ sahibi için

- Sihirbaz, Auth ve veritabanını kontrol eder. Bekleyen adımları yeniden başlatmak için `self-host` komutunu tekrarla. SQL doğrulanmazsa SQL Editor'da sonucu kontrol et. `self-host --sql` betiği gösterir. `self-host --no-open` tarayıcıyı otomatik açmaz.
- SQL tek işlemde çalışır. Kayıtlı Auth kullanıcıları veya mevcut `public` tabloları varsa durur. Eski kurulumlar için [014'e yükseltme adımlarını](HOSTED.md) izle. Özel ağlarda Supabase Realtime açık kalmalı.
- GitHub Pages paneli ve çalıştırıcı aynı kalır. Panel doğrudan seçtiğin projeye bağlanır. Ağ adresi, proje kodunu ve [yayımlanabilir anahtarı](https://supabase.com/docs/guides/api/api-keys) taşır. Davet bağlantısının sonundaki tek kullanımlık kodu yalnız davet ettiğin kişiyle paylaş. Mesajlar uçtan uca şifrelenmez. Proje yöneticisi içeriği okuyabilir.
- Varsayılan olarak ağ adresine sahip kişiler hesap açabilir. İlk hesabı açtıktan sonra yalnız davetle profil oluşturulmasını istersen SQL Editor'da `revoke execute on function public.gk_signup(text) from authenticated;` çalıştır. Bu işlem anonim Auth oturumlarını kapatmaz.
- Başlangıçta [ortak ağ limitleri](backend/009_limits.sql) geçerlidir. Mesaj, rehber ve bağlantı sınırlarını kendi SQL Editor'ında `gk_private.limits` tablosundan yönet. Supabase proje kotası ayrıca geçerlidir. Faturalandırma ve kullanım takibi ağ sahibine aittir.
