'use strict';

// This descriptor is public. Only two URL-safe, non-executable components
// may be used to construct paths, browser requests and terminal commands.
const root = 'https://alperenkars.github.io/agent-inbox/';
const validRef = ref => typeof ref === 'string' && /^[a-z0-9]{20}$/.test(ref);
function parseNetwork(id, sharedUrl) {
  const match = typeof id === 'string' && /^([a-z0-9]{20})\.(sb_publishable_[a-zA-Z0-9_-]{20,128})$/.exec(id);
  if (!match) throw Error('Ağ adresi geçersiz.');
  const [,ref,publishableKey] = match;
  const url = 'https://' + ref + '.supabase.co';
  if (url === sharedUrl) throw Error('Ortak ağ için standart kurulumu kullan.');
  return {id, ref, url, publishableKey, prefix:['--network',ref], base:root+'network/?network='+id};
}
function sharedNetwork({url,publishableKey}) {
  return {id:'', ref:'', url, publishableKey, prefix:[], base:root+'start/'};
}
module.exports = {parseNetwork, validRef, sharedNetwork};
