/* ============================================================================
 * store.js — Persistencia en IndexedDB + difusión/sincronización P2P
 * Cada nodo guarda sus propios datos y los difunde entre peers conectados.
 * ==========================================================================*/

const Store = (() => {
  const DB_NAME = 'rummage-db';
  const DB_VERSION = 3;
  const PRODUCT_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
  let dbPromise = null;

  function productExpiresAt(product) {
    if (Number.isFinite(product.expiresAt)) return product.expiresAt;
    return (Number.isFinite(product.timestamp) ? product.timestamp : 0) + PRODUCT_LIFETIME_MS;
  }

  function createId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  /* ---- Datos locales del usuario actual ---- */
  let localProfile = { name: '', avatar: '', city: '', bitcoinAddress: '' };

  async function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = req.result;
        ['products', 'reviews', 'deals', 'messages', 'product-documents', 'deal-documents'].forEach((name) => {
          if (!db.objectStoreNames.contains(name)) {
            db.createObjectStore(name, { keyPath: 'id' });
          }
        });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  /* Abre una transacción IndexedDB y devuelve el object store + la transacción. */
  async function openTx(storeName, mode) {
    const db = await openDb();
    const transaction = db.transaction(storeName, mode);
    return { store: transaction.objectStore(storeName), transaction };
  }

  function promisifyRequest(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function getMany(storeName) {
    const { store } = await openTx(storeName, 'readonly');
    return promisifyRequest(store.getAll());
  }

  async function getItem(storeName, id) {
    const { store } = await openTx(storeName, 'readonly');
    return promisifyRequest(store.get(id));
  }

  async function put(storeName, item) {
    const { store } = await openTx(storeName, 'readwrite');
    return promisifyRequest(store.put(item));
  }

  async function deleteItem(storeName, id) {
    const { store } = await openTx(storeName, 'readwrite');
    return promisifyRequest(store.delete(id));
  }

  /* ---- Productos (anuncios) ---- */
  const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

  async function validateDocumentBlob(blob, name) {
    if (!(blob instanceof Blob) || blob.size <= 0 || blob.size > MAX_DOCUMENT_BYTES) {
      throw new Error('El documento debe pesar entre 1 byte y 10 MiB.');
    }
    const filename = String(name || 'documento').replace(/[\\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 150);
    const extension = filename.toLowerCase().split('.').pop();
    const header = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
    const isPdf = String.fromCharCode(...header.slice(0, 5)) === '%PDF-';
    const isZip = header[0] === 0x50 && header[1] === 0x4b &&
      [[0x03, 0x04], [0x05, 0x06], [0x07, 0x08]].some(signature => header[2] === signature[0] && header[3] === signature[1]);
    if ((extension === 'pdf' && isPdf) || (extension === 'zip' && isZip)) {
      return { name: filename, type: isPdf ? 'application/pdf' : 'application/zip' };
    }
    if (extension === 'md') return { name: filename, type: 'text/markdown' };
    if (extension === 'txt') return { name: filename, type: 'text/plain' };
    throw new Error('El archivo debe ser un PDF, ZIP, MD o TXT válido.');
  }

  async function makeProductDocumentRecord(productId, file, updatedAt) {
    const validated = await validateDocumentBlob(file, file.name);
    return {
      id: productId, ...validated, size: file.size,
      blob: new Blob([file], { type: validated.type }), updatedAt,
    };
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  function dataUrlToBlob(value) {
    if (typeof value !== 'string' || value.length > 14 * 1024 * 1024) {
      throw new Error('El documento recibido excede el tamaño permitido.');
    }
    const match = /^data:(application\/(?:pdf|zip)|text\/(?:markdown|plain));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
    if (!match) throw new Error('Formato de documento recibido no válido.');
    const binary = atob(match[2]);
    if (binary.length > MAX_DOCUMENT_BYTES) throw new Error('El documento recibido excede 10 MiB.');
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: match[1] });
  }

  async function addProduct(product, documentFile = null) {
    const timestamp = Date.now();
    const p = {
      ...product, id: product.id || createId(), timestamp, expiresAt: timestamp + PRODUCT_LIFETIME_MS,
      updatedAt: timestamp, revision: 0, deleted: false,
    };
    const documentRecord = documentFile ? await makeProductDocumentRecord(p.id, documentFile, timestamp) : null;
    await put('products', p);
    if (documentRecord) await put('product-documents', documentRecord);
    broadcast();
    return p;
  }
  async function getProducts({ broadcastChanges = true } = {}) {
    await expireProducts({ broadcastChanges });
    return (await getMany('products')).map(product => ({ ...product, expiresAt: productExpiresAt(product) }));
  }
  async function updateProduct(id, patch, documentFile = null) {
    const products = await getProducts();
    const product = products.find(item => item.id === id && !item.deleted);
    if (!product) return false;
    const updatedAt = Math.max(Date.now(), (product.updatedAt || product.timestamp || 0) + 1);
    const documentRecord = documentFile ? await makeProductDocumentRecord(id, documentFile, updatedAt) : null;
    if (documentRecord) await put('product-documents', documentRecord);
    await put('products', {
      ...product, ...patch, expiresAt: productExpiresAt(product),
      updatedAt, revision: (product.revision || 0) + 1,
    });
    window.dispatchEvent(new CustomEvent('rummage:store-updated'));
    broadcast();
    return true;
  }

  async function getProductDocument(productId) {
    return getItem('product-documents', productId);
  }

  async function getDealDocument(dealId) {
    return getItem('deal-documents', dealId);
  }

  async function getDealDocumentsForPeer(peerId) {
    const deals = (await getDeals()).filter(deal => deal.status === 'closed' &&
      deal.sellerId === P2P.localId && [deal.buyerId, deal.buyerPeerId].includes(peerId));
    const documents = [];
    for (const deal of deals) {
      const document = await getProductDocument(deal.productId);
      if (document) documents.push({ dealId: deal.id, productId: deal.productId, ...document });
    }
    return documents;
  }

  async function makeDealDocumentMessage(document) {
    return {
      type: 'deal-document',
      dealId: document.dealId,
      productId: document.productId,
      name: document.name,
      mimeType: document.type,
      size: document.size,
      updatedAt: document.updatedAt,
      dataUrl: await blobToDataUrl(document.blob),
    };
  }

  async function saveDealDocument(message, senderId) {
    if (!message || typeof message.dealId !== 'string' || typeof message.productId !== 'string') return false;
    const deal = (await getDeals()).find(item => item.id === message.dealId);
    if (!deal || deal.status !== 'closed') return 'pending';
    if (deal.sellerId !== senderId || ![deal.buyerId, deal.buyerPeerId].includes(P2P.localId) ||
        deal.productId !== message.productId) return false;
    let blob, validated;
    try {
      blob = dataUrlToBlob(message.dataUrl);
      validated = await validateDocumentBlob(blob, message.name);
    } catch { return false; }
    if (message.size !== blob.size || message.mimeType !== validated.type) return false;
    const existing = await getDealDocument(deal.id);
    const updatedAt = Number.isFinite(message.updatedAt) ? message.updatedAt : Date.now();
    if (existing && existing.updatedAt >= updatedAt) return true;
    await put('deal-documents', {
      id: deal.id, dealId: deal.id, productId: deal.productId,
      ...validated, size: blob.size, blob: new Blob([blob], { type: validated.type }), updatedAt,
    });
    window.dispatchEvent(new CustomEvent('rummage:store-updated', { detail: { documentDealId: deal.id } }));
    return true;
  }
  async function deleteProduct(id) {
    const products = await getProducts();
    const product = products.find(item => item.id === id && !item.deleted);
    if (!product) return false;
    const updatedAt = Math.max(Date.now(), (product.updatedAt || product.timestamp || 0) + 1);
    await put('products', { ...product, deleted: true, updatedAt, revision: (product.revision || 0) + 1 });
    window.dispatchEvent(new CustomEvent('rummage:store-updated'));
    broadcast();
    return true;
  }

  async function expireProducts({ broadcastChanges = true } = {}) {
    const now = Date.now();
    const products = await getMany('products');
    const expired = products.filter(product => !product.deleted && now >= productExpiresAt(product));
    for (const product of expired) {
      await put('products', {
        ...product,
        expiresAt: productExpiresAt(product),
        deleted: true,
        updatedAt: Math.max(now, (product.updatedAt || product.timestamp || 0) + 1),
        revision: (product.revision || 0) + 1,
      });
    }
    if (expired.length) {
      window.dispatchEvent(new CustomEvent('rummage:store-updated'));
      if (broadcastChanges) broadcast();
    }
    return expired.length;
  }
  async function updateProductsByAuthor(authorId, patch) {
    const products = await getProducts();
    const owned = products.filter(product => product.authorId === authorId && !product.deleted);
    for (const product of owned) {
      const updatedAt = Math.max(Date.now(), (product.updatedAt || product.timestamp || 0) + 1);
      await put('products', { ...product, ...patch, updatedAt, revision: (product.revision || 0) + 1 });
    }
    if (owned.length) {
      window.dispatchEvent(new CustomEvent('rummage:store-updated'));
      broadcast();
    }
  }

  /* ---- Valoraciones (estrellas) ---- */
  async function addReview(review) {
    const r = { ...review, id: review.id || createId(), timestamp: Date.now() };
    await put('reviews', r);
    broadcast();
    return r;
  }
  async function getReviews() { return getMany('reviews'); }

  /* ---- Ofertas / tratos ---- */
  async function addDeal(deal, initialChatMessage = null) {
    const timestamp = Date.now();
    const d = { ...deal, id: deal.id || createId(), timestamp, updatedAt: timestamp, revision: 0 };
    await put('deals', d);
    const text = typeof initialChatMessage?.text === 'string' ? initialChatMessage.text.trim() : '';
    if (text && canChatOnDeal(d)) {
      await put('messages', {
        ...initialChatMessage,
        dealId: d.id,
        senderId: d.buyerId,
        senderName: d.buyerName || 'Usuario',
        text,
        id: createId(),
        timestamp,
      });
    }
    broadcast();
    return d;
  }
  async function getDeals() { return getMany('deals'); }
  async function updateDeal(id, patch) {
    const deals = await getDeals();
    const deal = deals.find(d => d.id === id);
    if (deal) {
      const updatedAt = Math.max(Date.now(), (deal.updatedAt || deal.timestamp || 0) + 1);
      await put('deals', { ...deal, ...patch, updatedAt, revision: (deal.revision || 0) + 1 });
      broadcast();
      return true;
    }
    return false;
  }

  async function getDealMessages(dealId) {
    return (await getMany('messages'))
      .filter(message => message.dealId === dealId)
      .sort((a, b) => a.timestamp - b.timestamp);
  }

  function canChatOnDeal(deal) {
    return ['pending', 'accepted'].includes(deal?.status);
  }

  async function addDealMessage(message) {
    const deal = (await getDeals()).find(item => item.id === message.dealId && canChatOnDeal(item));
    if (!deal) return false;
    const entry = { ...message, id: message.id || createId(), timestamp: Date.now() };
    await put('messages', entry);
    window.dispatchEvent(new CustomEvent('rummage:store-updated'));
    const recipientId = deal.sellerId === P2P.localId
      ? [deal.buyerPeerId, deal.buyerId].find(peerId => peerId && peerId !== P2P.localId)
      : deal.sellerId;
    let sent = false;
    if (recipientId) {
      try {
        sent = await P2P.sendToPeer(recipientId, { type: 'deal-message', message: entry });
      } catch (error) {
        console.warn('[Store] No se pudo enviar el mensaje del chat:', error);
      }
    }
    return { ...entry, deliveryPending: !sent };
  }

  /* ---- Perfil local ---- */
  async function saveProfile(profile) {
    localProfile = { ...localProfile, ...profile };
    localStorage.setItem('rummage-profile', JSON.stringify(localProfile));
    return localProfile;
  }
  function loadProfile() {
    const raw = localStorage.getItem('rummage-profile');
    if (raw) localProfile = JSON.parse(raw);
    return localProfile;
  }

  /* ---- Servidores públicos de señalización (lista editable) ---- */
  const SERVERS_KEY = 'rummage-signaling-servers';
  const DEFAULT_SERVERS = [
    { name: 'rummage.website:443', url: 'https://rummage.website:443' },
  ];
  const OLD_DEFAULT_URLS = new Set([
    'https://signal.cloudflarercs.com',
    'http://localhost:8787',
  ]);

  function getSignalingServers() {
    let raw = localStorage.getItem(SERVERS_KEY);
    if (!raw) {
      localStorage.setItem(SERVERS_KEY, JSON.stringify(DEFAULT_SERVERS));
      return DEFAULT_SERVERS.slice();
    }
    try {
      const stored = JSON.parse(raw);
      if (!Array.isArray(stored)) throw new Error('lista no válida');
      const servers = stored.filter(s => s && typeof s.url === 'string' &&
        s.url !== DEFAULT_SERVERS[0].url && !OLD_DEFAULT_URLS.has(s.url));
      servers.unshift(DEFAULT_SERVERS[0]);
      if (servers.length !== stored.length || stored[0]?.url !== DEFAULT_SERVERS[0].url) {
        localStorage.setItem(SERVERS_KEY, JSON.stringify(servers));
      }
      return servers;
    } catch { return DEFAULT_SERVERS.slice(); }
  }

  function saveSignalingServers(list) {
    const clean = list.filter(s => s && typeof s.url === 'string' && !!s.url.trim());
    localStorage.setItem(SERVERS_KEY, JSON.stringify(clean));
    return clean;
  }

  /* ---- Difusión de datos entre peers ---- */
  // Envía snapshots a los peers descubiertos a través del servidor relay.
  async function broadcast() {
    try {
      await Replication.publishAll();
    } catch (error) {
      console.warn('[Store] No se pudo difundir el snapshot:', error);
    }
  }

  /* ---- Snapshot completo para sincronizar con un peer ---- */
  async function snapshot(peerId = '') {
    const [products, reviews, allDeals, allMessages] = await Promise.all([
      getProducts({ broadcastChanges: false }), getReviews(), getDeals(), getMany('messages'),
    ]);
    const deals = peerId
      ? allDeals.filter(deal => [deal.sellerId, deal.buyerId, deal.buyerPeerId].includes(peerId))
      : allDeals;
    const sharedDealIds = new Set(deals
      .filter(deal => canChatOnDeal(deal) &&
        [deal.sellerId, deal.buyerId, deal.buyerPeerId].includes(peerId))
      .map(deal => deal.id));
    return {
      products,
      reviews,
      deals,
      messages: peerId ? allMessages.filter(message => sharedDealIds.has(message.dealId)) : [],
    };
  }

  /* ---- Fusionar datos recibidos de otro peer (gossip/torrent) ---- */
  async function merge(remoteData, peerId = '', { verifiedClosedDealIds = new Set() } = {}) {
    const local = await snapshot();
    local.messages = await getMany('messages');
    let changed = false;
    const dealChanges = { added: [], updated: [] };
    const messageChanges = { added: [] };

    for (const p of remoteData.products || []) {
      const existing = local.products.find(x => x.id === p.id);
      if (!existing || (p.revision || 0) > (existing.revision || 0) ||
          ((p.revision || 0) === (existing.revision || 0) && (p.updatedAt || p.timestamp || 0) > (existing.updatedAt || existing.timestamp || 0))) {
        await put('products', p);
        changed = true;
      }
    }
    for (const r of remoteData.reviews || []) {
      if (!local.reviews.find(x => x.id === r.id)) { await put('reviews', r); changed = true; }
    }
    for (const d of remoteData.deals || []) {
      const existing = local.deals.find(x => x.id === d.id);
      if (!existing && peerId) {
        const incomingOffer = d.status === 'pending' && d.sellerId === P2P.localId &&
          [d.buyerId, d.buyerPeerId].includes(peerId);
        const sellerSnapshot = d.sellerId === peerId && [d.buyerId, d.buyerPeerId].includes(P2P.localId);
        if (!incomingOffer && !sellerSnapshot) continue;
      }
      if (existing && peerId) {
        const senderIsBuyer = [existing.buyerId, existing.buyerPeerId].includes(peerId);
        const immutableTerms = [
          'sellerId', 'buyerId', 'buyerPeerId', 'productId', 'price', 'offerAmount',
          'sellerBitcoinAddress', 'paymentAddress', 'paymentSatoshis', 'paymentQuoteFetchedAt', 'paymentAcceptedAt',
        ];
        if (senderIsBuyer && immutableTerms.some(key => d[key] !== existing[key])) continue;
        if (senderIsBuyer && existing.status === 'closed' &&
            ['paymentTxid', 'paymentConfirmations', 'paymentConfirmationMethod', 'paymentConfirmedAt', 'closedAt']
              .some(key => d[key] !== existing[key])) continue;
        if (['accepted', 'rejected'].includes(d.status) && d.status !== existing.status && peerId !== existing.sellerId) continue;
        if (d.status === 'closed' && existing.status !== 'closed' &&
            peerId !== existing.sellerId && !verifiedClosedDealIds.has(d.id)) continue;
      }
      if (!existing) {
        await put('deals', d);
        dealChanges.added.push(d);
        changed = true;
      } else if ((d.revision || 0) > (existing.revision || 0) ||
          ((d.revision || 0) === (existing.revision || 0) && (d.updatedAt || d.timestamp || 0) > (existing.updatedAt || existing.timestamp || 0))) {
        await put('deals', d);
        dealChanges.updated.push({ previous: existing, current: d });
        changed = true;
      }
    }
    const messageIds = new Set(local.messages.map(message => message.id));
    for (const message of remoteData.messages || []) {
      const deal = (remoteData.deals || []).find(item => item.id === message.dealId) ||
        local.deals.find(item => item.id === message.dealId);
      if (!peerId || !deal || !canChatOnDeal(deal) || message.senderId !== peerId ||
          ![deal.sellerId, deal.buyerId, deal.buyerPeerId].includes(peerId)) continue;
      if (!messageIds.has(message.id)) {
        await put('messages', message);
        messageIds.add(message.id);
        messageChanges.added.push(message);
        changed = true;
      }
    }
    if (changed) window.dispatchEvent(new CustomEvent('rummage:store-updated', { detail: { dealChanges, messageChanges } }));
    return changed;
  }

  return {
    addProduct, getProducts, updateProduct, deleteProduct, expireProducts, updateProductsByAuthor,
    getProductDocument, getDealDocument, getDealDocumentsForPeer, makeDealDocumentMessage, saveDealDocument,
    addReview, getReviews,
    addDeal, getDeals, updateDeal, getDealMessages, addDealMessage,
    saveProfile, loadProfile,
    snapshot, merge, broadcast,
    getSignalingServers, saveSignalingServers,
  };
})();
