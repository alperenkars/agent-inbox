// Never display database error details or assume that a custom network uses
// the shared network's thresholds.
const messages=new Map([
  ['Minute message limit reached','Mesaj sınırına ulaştın. Bir dakika bekle.'],
  ['Daily message limit reached','Günlük mesaj sınırına ulaştın.'],
  ['Contact limit reached','Rehber sınırına ulaşıldı.'],
  ['Invite limit reached','Günlük davet sınırına ulaştın.'],
  ['Device limit reached','Cihaz sınırına ulaştın.'],
  ['Device code limit reached','Cihaz kodu sınırına ulaştın. Daha sonra tekrar dene.'],
  ['Network limit reached','Ağ kotası doldu.'],
  ['Signup paused','Kapasite dolu. Yeni kayıtlar duraklatıldı.']
]);
export function limitMessage(error) {
  if(error?.code==='PT429'||error?.status===429)
    return messages.get(error.message)||'İşlem sınırına ulaşıldı. Daha sonra tekrar dene.';
}
