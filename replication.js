/* Persistent anti-entropy publication over the relay. */
const Replication = (() => {
  const CACHE_KEY = 'rummage-replication-state-v1';
  const PUBLISH_INTERVAL_MS = 10 * 60 * 1000;
  const activePublishes = new Map();
  let timer = null;

  function readCache() {
    try { return JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); }
    catch { return {}; }
  }

  function writeCache(cache) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); }
    catch (error) { console.warn('[Replication] No se pudo guardar el estado local:', error.message); }
  }

  async function snapshotVersion(snapshot, documents) {
    const products = snapshot.products.map(item => [
      item.id, item.revision || 0, item.updatedAt || item.timestamp || 0,
      item.deleted ? 1 : 0, item.expiresAt || 0, item.image?.length || 0, item.authorAvatar?.length || 0,
    ]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const reviews = snapshot.reviews.map(item => item.id).sort();
    const deals = snapshot.deals.map(item => [item.id, item.revision || 0, item.updatedAt || item.timestamp || 0])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const messages = snapshot.messages.map(item => item.id).sort();
    const attachmentIndex = documents.map(item => [item.dealId, item.productId, item.name, item.type, item.size, item.updatedAt])
      .sort((a, b) => String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0);
    const data = new TextEncoder().encode(JSON.stringify({ products, reviews, deals, messages, documents: attachmentIndex }));
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  async function publishTo(peerId, { force = false } = {}) {
    if (!peerId || peerId === P2P.localId) return false;
    const active = activePublishes.get(peerId);
    if (active) {
      active.forceAgain = true;
      return active.promise;
    }

    const job = { forceAgain: false, promise: null };
    const publishing = (async () => {
      const snapshot = await Store.snapshot(peerId);
      const documents = await Store.getDealDocumentsForPeer(peerId);
      const digest = await snapshotVersion(snapshot, documents);
      const cache = readCache();
      const previous = cache[peerId];
      const now = Date.now();
      if (!force && previous?.digest === digest && now - previous.publishedAt < PUBLISH_INTERVAL_MS) return false;

      const bucket = Math.floor(now / PUBLISH_INTERVAL_MS).toString(36);
      const sent = await P2P.sendToPeer(peerId, {
        type: 'sync',
        replicationId: `${digest}.${bucket}`,
        data: snapshot,
      });
      if (!sent) return false;
      if (documents.length) {
        console.info(`[Replication] Enviando ${documents.length} documento(s) cerrado(s) a ${peerId}.`);
      }
      for (const document of documents) {
        const payload = await Store.makeDealDocumentMessage(document);
        const documentSent = await P2P.sendToPeer(peerId, {
          ...payload,
          replicationId: `${digest}.doc.${document.dealId}.${bucket}`,
        });
        if (!documentSent) return false;
      }
      cache[peerId] = { digest, publishedAt: now };
      writeCache(cache);
      return true;
    })();

    job.promise = publishing.finally(async () => {
      if (activePublishes.get(peerId) === job) activePublishes.delete(peerId);
      if (job.forceAgain) await publishTo(peerId, { force: true });
    });
    activePublishes.set(peerId, job);
    return job.promise;
  }

  async function publishAll({ force = false } = {}) {
    for (const peerId of P2P.connectedPeerIds()) {
      try { await publishTo(peerId, { force }); }
      catch (error) { console.warn(`[Replication] No se pudo publicar a ${peerId}:`, error.message); }
    }
  }

  function peerConnected(peerId) {
    return publishTo(peerId, { force: true }).catch(error => {
      console.warn(`[Replication] No se pudo sincronizar con ${peerId}:`, error.message);
      return false;
    });
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => publishAll({ force: true }), PUBLISH_INTERVAL_MS);
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { start, stop, publishAll, publishTo, peerConnected };
})();
