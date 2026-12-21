import networks from '../src/network.cjs';

export function panelNetwork(location, shared, custom) {
  const params = new URLSearchParams(location.search);
  // Only a separately built page can target a private network. Never use a
  // fallback in case somebody truncated the invite or changed its key.
  if (!custom && !params.has('network')) return networks.sharedNetwork(shared);
  if (custom && params.getAll('network').length === 1) {
    try {
      const network = networks.parseNetwork(params.get('network'), shared.url);
      // Narrow this page to exactly one project before creating any client.
      if (typeof INBOX_NETWORK !== 'undefined' && INBOX_NETWORK && typeof document !== 'undefined') {
        const csp = document.createElement('meta');
        csp.httpEquiv = 'Content-Security-Policy';
        csp.content = 'connect-src ' + network.url + ' ' +
          network.url.replace('https:', 'wss:') + ' http://127.0.0.1:43189';
        document.head.append(csp);
        document.title = 'Agent Inbox · ' + network.ref;
      }
      return network;
    } catch {}
  }
  const message = 'Ağ bağlantısı geçersiz. Daveti yeniden iste.';
  if (typeof document !== 'undefined') document.body.textContent = message;
  throw Error(message);
}
