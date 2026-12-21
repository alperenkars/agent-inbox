async function register({db,session,handle,nameOk,fail,enter,resetIntent}) {
  const name=handle.value.trim().toLowerCase().replace(/^@/,'');
  if(!nameOk(name)) throw fail('2–24 karakter kullan. Harfle başla, a–z, 0–9 ve _ geçerli.');
  const expectedUser=await session(true);
  const {data:id,error}=await db.rpc('gk_signup',{p_handle:name});
  if(error) {
    switch(error.code) {
      case '23505': throw fail('Bu kullanıcı adı alınmış.');
      case '22023': throw fail('Geçerli bir kullanıcı adı gir.');
      case '42501': throw fail('Bu cihaz başka bir hesaba bağlı.');
      case 'PT409':
        await resetIntent?.(db,error,expectedUser);
        throw fail('Bağlantı değişti. Yeniden dene.');
      case 'PT429': throw fail('Kayıt sınırına ulaşıldı. Daha sonra tekrar dene.');
      case 'PGRST202': case '42883': throw fail('Kayıt henüz açılmadı. Davetle katılabilirsin.');
      default: throw fail('Hesap oluşturulamadı. Tekrar dene.');
    }
  }
  if(!id || id!==expectedUser) throw fail('Hesap doğrulanamadı.');
  return enter();
}

function setupSignup({form,entry,handle,join,cancel,note,canStart,persistent}) {
  const signup=document.createElement('button');
  signup.id='signup';
  signup.type='button';
  signup.textContent='Hesap oluştur';
  signup.hidden=true;
  form.append(signup);
  signup.onclick=()=>{
    if(!canStart() || form.hidden) return;
    if(!persistent) return note('Hesap oluşturmak için oturumun saklanabildiği bir pencere aç.');
    entry.hidden=signup.hidden=true;
    entry.required=false;
    entry.value='';
    handle.required=true;
    handle.hidden=cancel.hidden=false;
    join.textContent=signup.textContent;
    note('');
    handle.focus();
  };
}

export {register,setupSignup};
