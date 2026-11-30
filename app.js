/* ============================================================================
 * app.js — Lógica de interfaz y negocio (anuncios, ofertas, valoraciones)
 * ==========================================================================*/

(async function init() {
  await Store.loadProfile();
  const savedProfile = Store.loadProfile();
  if (!(savedProfile.name?.trim() && savedProfile.city?.trim() && savedProfile.avatar)) {
    document.querySelector('.tab.active')?.classList.remove('active');
    document.querySelector('[data-tab="profile"]').classList.add('active');
    document.querySelector('.panel.active')?.classList.remove('active');
    document.getElementById('tab-profile').classList.add('active');
  }

  const localId = await P2P.initLocalId();
  document.getElementById('userIdLabel').textContent = `ID: ${localId}`;
  await Store.expireProducts();

  // Restaurar los datos del perfil si ya existen.
  if (savedProfile.name) document.getElementById('profileName').value = savedProfile.name;
  if (savedProfile.city) document.getElementById('profileCity').value = savedProfile.city;
  if (savedProfile.bitcoinAddress) document.getElementById('bitcoinAddress').value = savedProfile.bitcoinAddress;

  /* ---- Helpers de UI ---- */
  const $ = (sel) => document.querySelector(sel);
  $('#profileCity').querySelectorAll('optgroup').forEach(group => {
    $('#cityFilter').append(group.cloneNode(true));
  });
  const toast = (msg, isError = false) => {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    t.classList.toggle('error', !!isError);
    setTimeout(() => t.classList.add('hidden'), 3200);
  };

  function hasCompleteProfile(profile = Store.loadProfile()) {
    return Boolean(profile.name?.trim() && profile.city?.trim() && profile.avatar);
  }

  function renderProfilePreview(profile = Store.loadProfile()) {
    const image = $('#profilePreview');
    const fallback = $('#profileAvatarFallback');
    const imageSrc = safeImageSrc(profile.avatar);
    if (imageSrc) {
      image.src = imageSrc;
      image.hidden = false;
      fallback.hidden = true;
    } else {
      image.hidden = true;
      fallback.textContent = (profile.name || '?').charAt(0).toUpperCase();
      fallback.hidden = false;
    }
  }

  renderProfilePreview();

  function renderStars(value, sizeClass = '') {
    let html = '<span class="stars ' + sizeClass + '">';
    for (let i = 1; i <= 5; i++) {
      html += `<span>${i <= value ? '★' : '☆'}</span>`;
    }
    html += '</span>';
    return html;
  }

  function avgRating(reviews, targetId) {
    const list = reviews.filter(r => r.targetId === targetId && r.rating > 0);
    if (!list.length) return { avg: 0, count: 0 };
    const sum = list.reduce((s, r) => s + r.rating, 0);
    return { avg: Math.round((sum / list.length) * 10) / 10, count: list.length };
  }

  /* ---- Navegación por pestañas ---- */
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
      tab.classList.add('active');
      $(`#tab-${tab.dataset.tab}`).classList.add('active');
      if (tab.dataset.tab === 'my-products') renderMyProducts();
      if (tab.dataset.tab === 'closed-deals') renderClosedDeals();
    });
  });

  /* ---- Catálogo ---- */
  async function refreshCatalog() {
    const products = await Store.getProducts();
    const visibleProducts = products.filter(product => !product.deleted);
    refreshCategoryFilter(visibleProducts);
    applyFilters();
  }

  function renderCatalog(products) {
    const grid = $('#catalog');
    if (!products.length) {
      const hasFilters = $('#searchInput').value.trim() || $('#categoryFilter').value || $('#cityFilter').value;
      grid.innerHTML = hasFilters
        ? '<p class="hint">No hay anuncios que coincidan con los filtros.</p>'
        : '<p class="hint">Aún no hay anuncios. ¡Publica el primero o conecta con un peer!</p>';
      return;
    }
    grid.innerHTML = products.map(p => `
      <div class="product" data-id="${escapeHtml(p.id)}">
        <img src="${escapeHtml(safeImageSrc(p.image) || placeholderImg())}" alt="${escapeHtml(p.title)}" />
        <div class="body">
          <div class="title">${escapeHtml(p.title)}</div>
          <div class="price">${formatPrice(p.price)}</div>
          <div class="meta"><span>${escapeHtml(p.category || 'Otros')}</span><span>${escapeHtml(p.condition || '')}</span></div>
        </div>
      </div>
    `).join('');
  }

  function placeholderImg() {
    return 'data:image/svg+xml;utf8,' + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="210" height="160" fill="%23ffd9b8"><rect width="210" height="160"/><text x="50%" y="50%" fill="%23ff9a6c" font-family="sans-serif" font-size="40" text-anchor="middle" dominant-baseline="middle">📦</text></svg>'
    );
  }

  function renderSeller(product, reviews) {
    const name = product.authorName || 'Desconocido';
    const city = product.authorCity ? `<span class="seller-city">(${escapeHtml(product.authorCity)})</span>` : '';
    const avatarSrc = safeImageSrc(product.authorAvatar);
    const avatar = avatarSrc
      ? `<img class="seller-avatar" src="${escapeHtml(avatarSrc)}" alt="Foto de ${escapeHtml(name)}" />`
      : `<span class="seller-avatar seller-avatar-fallback" aria-hidden="true">${escapeHtml(name.charAt(0).toUpperCase())}</span>`;
    const rating = avgRating(reviews, product.authorId);
    const ratingInfo = rating.count
      ? `${renderStars(Math.round(rating.avg), 'small')} <span class="seller-rating-value">${rating.avg.toFixed(1)} (${rating.count})</span>`
      : '<span class="seller-rating-empty">Sin valoraciones</span>';
    return `<div class="seller-meta">${avatar}<div class="seller-details"><div class="seller-name-line"><strong>${escapeHtml(name)}</strong>${city}</div><div class="seller-rating">${ratingInfo}</div></div></div>`;
  }

  function renderDealParticipant(name, avatarUrl, city) {
    const displayName = name || 'Usuario';
    const avatarSrc = safeImageSrc(avatarUrl);
    const avatar = avatarSrc
      ? `<img class="seller-avatar" src="${escapeHtml(avatarSrc)}" alt="Foto de ${escapeHtml(displayName)}" />`
      : `<span class="seller-avatar seller-avatar-fallback" aria-hidden="true">${escapeHtml(displayName.charAt(0).toUpperCase())}</span>`;
    return `<div class="seller-meta deal-participant">${avatar}<div class="seller-details"><div class="seller-name-line"><strong>${escapeHtml(displayName)}</strong></div><span class="seller-city">${escapeHtml(city || 'Ciudad no indicada')}</span></div></div>`;
  }

  async function renderMyProducts() {
    const products = (await Store.getProducts())
      .filter(product => product.authorId === P2P.localId && !product.deleted)
      .sort((a, b) => b.timestamp - a.timestamp);
    const list = $('#myProductsList');
    if (!products.length) {
      list.innerHTML = '<p class="hint">Todavía no has publicado anuncios.</p>';
      return;
    }
    list.innerHTML = products.map(product => `
      <article class="card my-product">
        <img src="${escapeHtml(safeImageSrc(product.image) || placeholderImg())}" alt="${escapeHtml(product.title)}" />
        <div class="my-product-info">
          <strong>${escapeHtml(product.title)}</strong>
          <div class="price">${formatPrice(product.price)}</div>
          <div class="hint">${escapeHtml(product.category || 'Otros')} · ${escapeHtml(product.condition || '')}</div>
          <div class="hint">Caduca el ${new Date(product.expiresAt).toLocaleString('es-ES')}</div>
        </div>
        <div class="my-product-actions">
          <button type="button" class="ghost" data-act="edit" data-id="${escapeHtml(product.id)}">Editar</button>
          <button type="button" class="danger" data-act="delete" data-id="${escapeHtml(product.id)}">Eliminar</button>
        </div>
      </article>
    `).join('');
  }

  function refreshCategoryFilter(products) {
    const cats = [...new Set(products.map(p => p.category).filter(Boolean))];
    const sel = $('#categoryFilter');
    const current = sel.value;
    sel.innerHTML = '<option value="">Todas las categorías</option>' + cats.map(c => `<option>${escapeHtml(c)}</option>`).join('');
    sel.value = current;
  }

  /* ---- Búsqueda y filtros ---- */
  function applyFilters() {
    const search = $('#searchInput').value.toLowerCase().trim();
    const cat = $('#categoryFilter').value;
    const city = $('#cityFilter').value;
    const sort = $('#sortFilter').value;
    Store.getProducts().then(products => {
      let list = products.filter(p => !p.deleted &&
        (!cat || p.category === cat) &&
        (!city || p.authorCity === city) &&
        (search === '' || p.title.toLowerCase().includes(search))
      );
      if (sort === 'price-asc') list.sort((a, b) => a.price - b.price);
      else if (sort === 'price-desc') list.sort((a, b) => b.price - a.price);
      else list.sort((a, b) => b.timestamp - a.timestamp);
      renderCatalog(list);
    });
  }
  $('#searchInput').addEventListener('input', applyFilters);
  $('#categoryFilter').addEventListener('change', applyFilters);
  $('#cityFilter').addEventListener('change', applyFilters);
  $('#sortFilter').addEventListener('change', applyFilters);

  /* ---- Modal de detalle del producto ---- */
  let openProductId = null;
  function openProductModal(id) {
    openProductId = id;
    Store.getProducts().then(products => {
      const p = products.find(x => x.id === id);
      if (!p || p.deleted) return;

      Store.getReviews().then(reviews => {
        $('#modalContent').innerHTML = `
          <img src="${escapeHtml(safeImageSrc(p.image) || placeholderImg())}" alt="${escapeHtml(p.title)}" />
          <div class="title" style="font-size:22px">${escapeHtml(p.title)}</div>
          <div class="price">${formatPrice(p.price)}</div>
          <div class="product-detail-meta">${escapeHtml(p.category || 'Otros')} (<span class="product-condition">${escapeHtml(p.condition || '')}</span>)</div>
          <p style="margin-top:12px;white-space:pre-wrap">${escapeHtml(p.description || 'Sin descripción.')}</p>
          <div class="owner"><strong>Vendedor</strong>${renderSeller(p, reviews)}</div>
          <button class="primary" id="offerBtn">💬 Ofrecer un trato</button>
        `;
        $('#offerBtn').addEventListener('click', () => openOfferDialog(p));
        $('#productModal').classList.remove('hidden');
      });
    });
  }

  /* ---- Diálogo de ofrecer trato/oferta ---- */
  function openOfferDialog(product) {
    const dialog = document.createElement('div');
    dialog.className = 'modal';
    dialog.innerHTML = `
      <div class="modal-card form-card">
        <button class="close-btn">&times;</button>
        <h3>Ofrecer un trato: ${escapeHtml(product.title)}</h3>
        <label>Tu oferta (EUR):
          <input type="number" id="offerAmount" min="0" step="0.01" value="${product.price}" />
        </label>
        <label>Mensaje para el vendedor:
          <textarea id="offerMessage" rows="3" placeholder="Hola, me interesa tu producto..."></textarea>
        </label>
        <button class="primary" id="confirmOffer">Enviar oferta</button>
      </div>
    `;
    document.body.appendChild(dialog);

    const close = () => dialog.remove();
    dialog.querySelector('.close-btn').addEventListener('click', close);
    dialog.addEventListener('click', e => { if (e.target === dialog) close(); });

    dialog.querySelector('#confirmOffer').addEventListener('click', async () => {
      const amount = parseFloat(dialog.querySelector('#offerAmount').value);
      const message = dialog.querySelector('#offerMessage').value.trim();
      if (!amount || amount <= 0) { toast('Introduce una oferta válida.', true); return; }
      const currentProduct = (await Store.getProducts()).find(item => item.id === product.id && !item.deleted);
      if (!currentProduct) {
        close();
        $('#productModal').classList.add('hidden');
        openProductId = null;
        toast('El anuncio ya no está disponible.', true);
        return;
      }

      const buyerProfile = Store.loadProfile();
      await Store.addDeal({
        productId: currentProduct.id,
        productTitle: currentProduct.title,
        price: currentProduct.price,
        offerAmount: amount,
        message,
        sellerId: currentProduct.authorId,
        sellerName: currentProduct.authorName,
        sellerAvatar: currentProduct.authorAvatar || '',
        sellerCity: currentProduct.authorCity || '',
        sellerBitcoinAddress: currentProduct.authorBitcoinAddress || '',
        buyerId: P2P.localId,
        buyerName: buyerProfile.name || 'invitado',
        buyerAvatar: buyerProfile.avatar || '',
        buyerCity: buyerProfile.city || '',
        status: 'pending',
      }, { text: message });
      close();
      toast('Oferta enviada. El vendedor lo revisará.');
      renderDeals();
    });
  }

  /* ---- Renderizar ofertas / tratos ---- */
  function dealRole(deal) {
    if (deal.sellerId === P2P.localId) return 'received';
    if (deal.buyerId === P2P.localId || deal.buyerPeerId === P2P.localId) return 'sent';
    if (!deal.buyerPeerId && deal.buyerId === Store.loadProfile().name) return 'sent';
    return null;
  }

  function isCurrentBuyer(deal) {
    return deal.buyerId === P2P.localId || deal.buyerPeerId === P2P.localId ||
      (!deal.buyerPeerId && deal.buyerId === Store.loadProfile().name);
  }

  function updateDealsBadge(deals) {
    const activeCount = deals.filter(d => dealRole(d) && ['pending', 'accepted'].includes(d.status)).length;
    const badge = $('#dealsBadge');
    badge.textContent = String(activeCount);
    badge.hidden = activeCount === 0;
  }

  const UNREAD_CHAT_MESSAGES_KEY = 'rummage-unread-chat-messages';
  let unreadChatMessages = {};
  try {
    const storedUnread = JSON.parse(localStorage.getItem(UNREAD_CHAT_MESSAGES_KEY) || '{}');
    if (storedUnread && typeof storedUnread === 'object' && !Array.isArray(storedUnread)) {
      unreadChatMessages = storedUnread;
    }
  } catch {}

  function unreadCountForDeal(dealId) {
    const messageIds = unreadChatMessages[dealId];
    return Array.isArray(messageIds) ? messageIds.length : 0;
  }

  function updateDealsUnreadBadge(deals) {
    const total = deals
      ? deals.reduce((count, deal) => count + unreadCountForDeal(deal.id), 0)
      : Object.values(unreadChatMessages).reduce((count, ids) => count + (Array.isArray(ids) ? ids.length : 0), 0);
    const badge = $('#dealsUnreadBadge');
    badge.textContent = String(total);
    badge.hidden = total === 0;
  }

  function markChatRead(dealId) {
    if (!unreadChatMessages[dealId]) return;
    delete unreadChatMessages[dealId];
    localStorage.setItem(UNREAD_CHAT_MESSAGES_KEY, JSON.stringify(unreadChatMessages));
    updateDealsUnreadBadge();
  }

  async function renderDeals() {
    const [allDeals, products] = await Promise.all([Store.getDeals(), Store.getProducts()]);
    updateDealsBadge(allDeals);
    const deals = allDeals.filter(deal => deal.status !== 'cancelled' && dealRole(deal));
    const chatDealIds = new Set(deals
      .filter(deal => ['pending', 'accepted'].includes(deal.status))
      .map(deal => deal.id));
    let unreadChanged = false;
    for (const dealId of Object.keys(unreadChatMessages)) {
      if (!chatDealIds.has(dealId)) {
        delete unreadChatMessages[dealId];
        unreadChanged = true;
      }
    }
    if (unreadChanged) localStorage.setItem(UNREAD_CHAT_MESSAGES_KEY, JSON.stringify(unreadChatMessages));
    updateDealsUnreadBadge(deals.filter(deal => chatDealIds.has(deal.id)));
    const el = $('#dealsList');
    if (!deals.length) {
      el.innerHTML = '<p class="hint">Aún no tienes ofertas ni tratos.</p>';
      return;
    }
    el.innerHTML = deals.slice().reverse().map(d => {
      const role = dealRole(d);
      const product = products.find(item => item.id === d.productId);
      const participant = role === 'received'
        ? { name: d.buyerName, avatar: d.buyerAvatar, city: d.buyerCity }
        : {
            name: d.sellerName || product?.authorName,
            avatar: d.sellerAvatar || product?.authorAvatar,
            city: d.sellerCity || product?.authorCity,
          };
      const statusText = {
        pending: '⏳ Pendiente',
        accepted: '✅ Aceptada',
        rejected: '❌ Rechazada',
        closed: '🎪 Compra cerrada',
      }[d.status] || d.status;
      const paymentConfirmationText = d.paymentConfirmationMethod === 'seller-manual'
        ? 'Cobro confirmado manualmente por el vendedor (otro medio)'
        : d.paymentConfirmationMethod === 'relay-verified'
          ? 'Pago Bitcoin verificado por el relay'
          : d.paymentTxid ? 'Pago detectado; verificación del vendedor pendiente' : '';
      return `
        <div class="card">
          <strong>${escapeHtml(d.productTitle)}</strong> — ${formatPrice(d.price)}
          ${renderDealParticipant(participant.name, participant.avatar, participant.city)}
          <div class="meta">Oferta: <strong style="color:var(--accent)">${formatPrice(d.offerAmount)}</strong> · ${escapeHtml(statusText)}</div>
          ${paymentConfirmationText ? `<p class="hint">${escapeHtml(paymentConfirmationText)}</p>` : ''}
          <p style="white-space:pre-wrap">${escapeHtml(d.message || '')}</p>
          ${renderDealActions(d, role, unreadCountForDeal(d.id))}
        </div>
      `;
    }).join('');
  }

  async function renderClosedDeals() {
    const [allDeals, products] = await Promise.all([Store.getDeals(), Store.getProducts()]);
    const deals = allDeals
      .filter(deal => deal.status === 'closed' && dealRole(deal))
      .sort((a, b) => (b.closedAt || b.updatedAt || b.timestamp) - (a.closedAt || a.updatedAt || a.timestamp));
    const buyerDocuments = new Map();
    for (const deal of deals) {
      if (!isCurrentBuyer(deal)) continue;
      const attachment = await Store.getDealDocument(deal.id);
      if (attachment) buyerDocuments.set(deal.id, attachment);
    }
    const list = $('#closedDealsList');
    if (!deals.length) {
      list.innerHTML = '<p class="hint">Todavía no tienes compraventas cerradas.</p>';
      return;
    }
    list.innerHTML = deals.map(deal => {
      const product = products.find(item => item.id === deal.productId);
      const role = dealRole(deal);
      const participant = role === 'received'
        ? { name: deal.buyerName || 'Comprador', avatar: deal.buyerAvatar, city: deal.buyerCity }
        : {
            name: deal.sellerName || product?.authorName || 'Vendedor',
            avatar: deal.sellerAvatar || product?.authorAvatar,
            city: deal.sellerCity || product?.authorCity,
          };
      const attachment = buyerDocuments.get(deal.id);
      const paymentConfirmationText = deal.paymentConfirmationMethod === 'seller-manual'
        ? 'Cobro confirmado manualmente por el vendedor (otro medio)'
        : deal.paymentConfirmationMethod === 'relay-verified'
          ? 'Pago Bitcoin verificado por el relay'
          : deal.paymentTxid ? 'Pago detectado; verificación del vendedor pendiente' : '';
      return `
        <div class="card closed-deal">
          <img class="closed-deal-image" src="${escapeHtml(safeImageSrc(product?.image) || placeholderImg())}" alt="${escapeHtml(deal.productTitle || 'Producto')}" />
          <div class="closed-deal-info"><strong>${escapeHtml(deal.productTitle || 'Producto')}</strong>
            ${renderDealParticipant(participant.name, participant.avatar, participant.city)}
            ${paymentConfirmationText ? `<span class="hint">${escapeHtml(paymentConfirmationText)}</span>` : ''}
          </div>
          <span class="closed-deal-price">${formatPrice(deal.price)}</span>
          <div class="closed-deal-actions">
            ${attachment ? `<button type="button" class="ghost" title="${escapeHtml(attachment.name)}" data-action="download-document" data-id="${escapeHtml(deal.id)}">Descargar documento</button>` : ''}
            <button type="button" class="danger" data-action="delete" data-id="${escapeHtml(deal.id)}">Eliminar</button>
          </div>
        </div>
      `;
    }).join('');
  }

  let openChatDealId = null;

  async function renderChat(dealId) {
    const [deals, messages, products] = await Promise.all([
      Store.getDeals(), Store.getDealMessages(dealId), Store.getProducts(),
    ]);
    const deal = deals.find(item => item.id === dealId && ['pending', 'accepted'].includes(item.status) && dealRole(item));
    if (!deal) {
      $('#chatModal').classList.add('hidden');
      openChatDealId = null;
      return;
    }
    const role = dealRole(deal);
    if (role === 'sent' && !deal.buyerAvatar) {
      const buyerProfile = Store.loadProfile();
      if (buyerProfile.avatar) {
        await Store.updateDeal(deal.id, {
          buyerName: buyerProfile.name || deal.buyerName,
          buyerAvatar: buyerProfile.avatar,
        });
        deal.buyerAvatar = buyerProfile.avatar;
      }
    }
    const product = products.find(item => item.id === deal.productId);
    const otherParty = role === 'received'
      ? deal.buyerName || 'Comprador'
      : deal.sellerName || 'Vendedor';
    const otherAvatar = role === 'received'
      ? deal.buyerAvatar
      : deal.sellerAvatar || product?.authorAvatar;
    const otherAvatarSrc = safeImageSrc(otherAvatar);
    const avatarMarkup = otherAvatarSrc
      ? `<img class="chat-person-avatar" src="${escapeHtml(otherAvatarSrc)}" alt="Foto de ${escapeHtml(otherParty)}" />`
      : `<span class="chat-person-avatar chat-person-fallback" aria-hidden="true">${escapeHtml(otherParty.charAt(0).toUpperCase())}</span>`;
    const messagesHtml = messages.length ? messages.map(message => `
      <div class="chat-message ${message.senderId === P2P.localId ? 'mine' : ''}">
        <div class="chat-message-meta">${escapeHtml(message.senderName || 'Usuario')} · ${new Date(message.timestamp).toLocaleString('es-ES')}</div>
        <div class="chat-message-body">${escapeHtml(message.text)}</div>
      </div>
    `).join('') : '<p class="hint chat-empty">Aún no hay mensajes. Inicia la conversación.</p>';
    $('#chatContent').innerHTML = `
      <h2 id="chatTitle">${escapeHtml(deal.productTitle || 'Compraventa')}</h2>
      <p class="hint chat-counterpart">Chat directo con ${escapeHtml(otherParty)}</p>
      <div class="chat-messages" id="chatMessages">${messagesHtml}</div>
      <div class="chat-composer">
        <div class="chat-person">${avatarMarkup}<span class="chat-person-name">${escapeHtml(otherParty)}</span></div>
        <form id="chatForm" class="chat-form">
          <label class="visually-hidden" for="chatMessageInput">Escribe un mensaje</label>
          <textarea id="chatMessageInput" rows="2" maxlength="2000" placeholder="Escribe un mensaje..." required></textarea>
          <button type="submit" class="primary">Enviar</button>
        </form>
      </div>
    `;
    $('#chatModal').classList.remove('hidden');
    const messageList = $('#chatMessages');
    messageList.scrollTop = messageList.scrollHeight;
  }

  $('#closedDealsList').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-id]');
    if (!button) return;
    const { id, action } = button.dataset;
    if (action === 'download-document') {
      const deal = (await Store.getDeals()).find(item => item.id === id && item.status === 'closed' && isCurrentBuyer(item));
      const attachment = deal && await Store.getDealDocument(id);
      if (!attachment) { toast('El documento todavía no está disponible.', true); return; }
      const url = URL.createObjectURL(attachment.blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = attachment.name;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      return;
    }
    if (action === 'delete') {
      const deal = (await Store.getDeals()).find(item => item.id === id && item.status === 'closed' && dealRole(item));
      if (!deal) {
        toast('La compraventa ya no está disponible.', true);
        await renderClosedDeals();
        return;
      }
      if (!window.confirm('¿Quitar esta compraventa del historial de ambas partes?')) return;
      const cancelled = await Store.updateDeal(id, { status: 'cancelled' });
      if (cancelled && dealRole(deal) === 'sent' && deal.sellerId) requestReview(deal.sellerId);
      toast(cancelled ? 'Compraventa eliminada del historial.' : 'No se pudo eliminar la compraventa.', !cancelled);
      await renderClosedDeals();
      await renderDeals();
      return;
    }
  });

  $('#chatContent').addEventListener('submit', async (event) => {
    if (event.target.id !== 'chatForm') return;
    event.preventDefault();
    const input = $('#chatMessageInput');
    const text = input.value.trim();
    if (!text || !openChatDealId) return;
    const saved = await Store.addDealMessage({
      dealId: openChatDealId,
      senderId: P2P.localId,
      senderName: Store.loadProfile().name || 'Usuario',
      text,
    });
    if (!saved) { toast('No se pudo enviar el mensaje.', true); return; }
    await renderChat(openChatDealId);
    if (saved.deliveryPending) toast('Mensaje guardado; se enviará cuando la otra persona se conecte.');
    $('#chatMessageInput').focus();
  });

  function closeChat() {
    $('#chatModal').classList.add('hidden');
    openChatDealId = null;
  }
  $('#closeChatModal').addEventListener('click', closeChat);
  $('#chatModal').addEventListener('click', event => {
    if (event.target.id === 'chatModal') closeChat();
  });

  function renderDealActions(deal, role, unreadCount = 0) {
    let actions = '';
    if (role === 'received' && deal.status === 'pending') {
      actions = `
        <button class="primary" data-act="accept" data-id="${escapeHtml(deal.id)}">Aceptar</button>
        <button data-act="reject" data-id="${escapeHtml(deal.id)}" class="danger">Rechazar</button>`;
    } else if (role === 'sent' && deal.status === 'pending') {
      actions = '<span class="hint">Esperando respuesta del vendedor...</span>';
    } else if (role === 'sent' && deal.status === 'accepted') {
      actions = Number.isSafeInteger(deal.paymentSatoshis) && deal.paymentSatoshis > 0 &&
        Monedero.isBitcoinAddress(deal.paymentAddress || deal.sellerBitcoinAddress)
        ? `<button data-act="buy" data-id="${escapeHtml(deal.id)}" class="primary">Realizar el pago</button>`
        : '<span class="hint">Coordina el pago con el vendedor.</span>';
    } else if (role === 'received' && deal.status === 'accepted') {
      actions = `<button data-act="confirm-receipt" data-id="${escapeHtml(deal.id)}" class="primary">Confirmar el cobro</button>`;
    }
    const deleteButton = deal.status === 'closed'
      ? ''
      : `<button data-act="delete" data-id="${escapeHtml(deal.id)}" class="danger">Eliminar</button>`;
    if (!actions && !deleteButton) return '';
    const chatButton = ['pending', 'accepted'].includes(deal.status)
      ? `<button type="button" class="ghost" data-act="chat" data-id="${escapeHtml(deal.id)}">Chat${unreadCount ? ` · ${unreadCount} nuevo${unreadCount === 1 ? '' : 's'}` : ''}</button>`
      : '';
    return `<div class="deal-actions">${chatButton}${actions}${deleteButton}</div>`;
  }

  async function openBitcoinPaymentDialog(deal) {
    const sellerAddress = deal.paymentAddress || deal.sellerBitcoinAddress || '';
    if (!Monedero.isBitcoinAddress(sellerAddress)) {
      toast('El vendedor no ha configurado una dirección Bitcoin con formato reconocido.', true);
      return;
    }
    const agreedEuros = Number(deal.offerAmount);
    let quote;
    try {
      quote = Number.isSafeInteger(deal.paymentSatoshis) && deal.paymentSatoshis > 0
        ? { satoshis: deal.paymentSatoshis, fetchedAt: deal.paymentQuoteFetchedAt || deal.timestamp }
        : await Monedero.quoteSatoshis(agreedEuros);
    } catch (error) {
      toast(error.message || 'No se pudo preparar el pago Bitcoin.', true);
      return;
    }

    let paymentDeal = (await Store.getDeals()).find(item => item.id === deal.id);
    if (!paymentDeal || !isCurrentBuyer(paymentDeal) || paymentDeal.status !== 'accepted') {
      toast('El trato ya no está disponible para pagar.', true);
      await renderDeals();
      return;
    }

    if (!Array.isArray(paymentDeal.paymentBaselineTxids)) {
      try {
        const baselineTransactions = await Monedero.getAddressTransactions(sellerAddress);
        const paymentBaselineTxids = baselineTransactions.map(transaction => transaction.txid).slice(-100);
        const saved = await Store.updateDeal(deal.id, {
          paymentAddress: sellerAddress,
          paymentSatoshis: quote.satoshis,
          paymentQuoteFetchedAt: quote.fetchedAt,
          paymentBaselineTxids,
          paymentBaselineCapturedAt: Date.now(),
          paymentCandidateTxids: [],
        });
        if (!saved) throw new Error('No se pudo guardar el seguimiento del pago.');
        paymentDeal = (await Store.getDeals()).find(item => item.id === deal.id);
      } catch (error) {
        toast(error.message || 'No se pudo preparar la verificación del pago.', true);
        return;
      }
    }

    if (!paymentDeal) {
      toast('No se pudo recuperar el seguimiento de este pago.', true);
      return;
    }
    const paymentSatoshis = paymentDeal.paymentSatoshis;
    if (!Number.isSafeInteger(paymentSatoshis) || paymentSatoshis <= 0 || paymentDeal.paymentAddress !== sellerAddress) {
      toast('Los datos guardados para verificar este pago no son válidos.', true);
      return;
    }
    const btcAmount = Monedero.formatBtc(paymentSatoshis);
    const paymentUri = Monedero.createPaymentUri({
      address: sellerAddress,
      satoshis: paymentSatoshis,
      label: deal.sellerName || 'Vendedor rummage',
      message: deal.productTitle || 'Compra en rummage',
    });
    const dialog = document.createElement('div');
    dialog.className = 'modal';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.innerHTML = `
      <div class="modal-card form-card bitcoin-payment-dialog">
        <button type="button" class="close-btn" aria-label="Cerrar">&times;</button>
        <h3>Pago con Bitcoin</h3>
        <p>Importe acordado: <strong>${formatPrice(agreedEuros)}</strong></p>
        <p>Solicitud externa: <strong>${btcAmount} BTC (${paymentSatoshis.toLocaleString('es-ES')} sats)</strong></p>
        <p class="wallet-note">Cotización orientativa EUR/BTC de CoinGecko, consultada ${new Date(quote.fetchedAt).toLocaleString('es-ES')}. La comisión de red del wallet externo puede ser adicional.</p>
        <p class="wallet-address"><strong>Destino:</strong> ${escapeHtml(sellerAddress)}</p>
        <a class="primary bitcoin-pay-link" href="${escapeHtml(paymentUri)}">Abrir wallet externo y pagar</a>
        <p class="wallet-note">Si no se abre ninguna app, puede que no tengas un wallet asociado a enlaces Bitcoin. Copia estos datos y abre tu wallet manualmente:</p>
        <div class="bitcoin-payment-tools">
          <button type="button" class="ghost" id="copyPaymentAddress">Copiar dirección</button>
          <button type="button" class="ghost" id="copyPaymentAmount">Copiar importe BTC</button>
        </div>
        <p class="wallet-launch-status" id="walletLaunchStatus" role="status" aria-live="polite"></p>
        <p class="wallet-note">Mantén esta ventana abierta para actualizar tu copia cuando detecte el pago. El navegador del vendedor comprobará por separado la transacción, dirección, importe y confirmación antes de aceptar el cierre.</p>
        <p class="wallet-note">Tu navegador consulta mempool.space; al verificar el cierre, el relay también consulta ese explorador. Ambos pueden ver la dirección Bitcoin y la IP del dispositivo que hace la consulta.</p>
        <p class="wallet-launch-status" id="paymentVerificationStatus" role="status" aria-live="polite">Conectando con el explorador Bitcoin…</p>
      </div>`;
    document.body.appendChild(dialog);

    let launchTimer = null;
    let paymentMonitorTimer = null;
    let checkingPayment = false;
    let closingDeal = false;
    let handlePaymentVisibility = null;
    let launchAttempted = false;
    let walletHandoffObserved = false;
    const launchStatus = dialog.querySelector('#walletLaunchStatus');
    const paymentStatus = dialog.querySelector('#paymentVerificationStatus');
    const close = () => {
      clearTimeout(launchTimer);
      clearTimeout(paymentMonitorTimer);
      document.removeEventListener('visibilitychange', handleWalletVisibility);
      if (handlePaymentVisibility) document.removeEventListener('visibilitychange', handlePaymentVisibility);
      dialog.remove();
    };
    dialog.querySelector('.close-btn').addEventListener('click', close);
    dialog.addEventListener('click', event => { if (event.target === dialog) close(); });
    const handleWalletVisibility = () => {
      if (!launchAttempted) return;
      if (document.hidden) {
        walletHandoffObserved = true;
        clearTimeout(launchTimer);
        launchStatus.textContent = 'El navegador pasó a segundo plano. Comprueba que tu wallet se haya abierto; la aplicación seguirá verificando cuando vuelva a estar activa.';
      } else if (walletHandoffObserved) {
        launchStatus.textContent = 'Has vuelto al navegador. La aplicación comprobará automáticamente si el pago llegó.';
      }
    };
    document.addEventListener('visibilitychange', handleWalletVisibility);

    const paymentLink = dialog.querySelector('.bitcoin-pay-link');
    paymentLink.addEventListener('click', () => {
      launchAttempted = true;
      launchStatus.textContent = 'Intentando abrir el wallet externo…';
      clearTimeout(launchTimer);
      launchTimer = setTimeout(() => {
        if (!document.hidden) {
          launchStatus.textContent = 'No se detectó un cambio a otra app. Puede no haber un wallet asociado. El navegador no permite confirmar con certeza si el enlace se abrió; usa los datos copiados si no ves tu wallet.';
        }
      }, 1800);
    });
    const copyPaymentValue = async (value, label) => {
      try {
        await navigator.clipboard.writeText(value);
        launchStatus.textContent = `${label} copiado. Abre tu wallet manualmente y verifica los datos antes de pagar.`;
      } catch {
        launchStatus.textContent = 'No se pudo copiar automáticamente. Selecciona y copia los datos mostrados en este diálogo.';
      }
    };
    dialog.querySelector('#copyPaymentAddress').addEventListener('click', () =>
      copyPaymentValue(sellerAddress, 'Dirección Bitcoin'));
    dialog.querySelector('#copyPaymentAmount').addEventListener('click', () =>
      copyPaymentValue(btcAmount, 'Importe BTC'));

    const checkPayment = async () => {
      if (!dialog.isConnected || checkingPayment || closingDeal) return;
      checkingPayment = true;
      try {
        const currentDeal = (await Store.getDeals()).find(item => item.id === deal.id);
        if (!currentDeal || !isCurrentBuyer(currentDeal) || currentDeal.status !== 'accepted') {
          close();
          await renderDeals();
          await renderClosedDeals();
          return;
        }
        const transactions = await Monedero.getAddressTransactions(sellerAddress);
        if (!dialog.isConnected) return;
        const baseline = new Set(paymentDeal.paymentBaselineTxids
          .slice(-100)
          .filter(txid => typeof txid === 'string' && /^[a-f0-9]{64}$/i.test(txid))
          .map(txid => txid.toLowerCase()));
        const previousCandidates = Array.isArray(paymentDeal.paymentCandidateTxids)
          ? paymentDeal.paymentCandidateTxids
            .slice(-10)
            .filter(txid => typeof txid === 'string' && /^[a-f0-9]{64}$/i.test(txid))
          : [];
        const candidates = new Set(previousCandidates);
        for (const transaction of transactions) {
          if (!baseline.has(transaction.txid) &&
              Monedero.receivedSatoshis(transaction, sellerAddress) >= paymentSatoshis) {
            candidates.add(transaction.txid);
          }
        }

        const candidateTxids = [...candidates].slice(-10);
        if (candidateTxids.length !== previousCandidates.length ||
            candidateTxids.some((txid, index) => txid !== previousCandidates[index])) {
          const saved = await Store.updateDeal(deal.id, { paymentCandidateTxids: candidateTxids });
          if (!saved) throw new Error('No se pudo guardar el seguimiento del pago.');
          paymentDeal = { ...paymentDeal, paymentCandidateTxids: candidateTxids };
        }

        for (const txid of candidateTxids.slice().reverse()) {
          let status;
          try {
            status = await Monedero.getTransactionStatus(txid);
          } catch {
            continue;
          }
          if (!dialog.isConnected) return;
          if (!status.confirmed) continue;

          const latestDeal = (await Store.getDeals()).find(item => item.id === deal.id);
          if (!latestDeal || !isCurrentBuyer(latestDeal) || latestDeal.status !== 'accepted') {
            close();
            await renderDeals();
            return;
          }
          closingDeal = true;
          const buyerProfile = Store.loadProfile();
          const closed = await Store.updateDeal(deal.id, {
            status: 'closed',
            closedAt: Date.now(),
            paymentConfirmedAt: Date.now(),
            paymentTxid: txid,
            paymentSatoshis,
            paymentConfirmations: 1,
            buyerName: buyerProfile.name || latestDeal.buyerName,
            buyerAvatar: buyerProfile.avatar || latestDeal.buyerAvatar || '',
          });
          if (!closed) {
            closingDeal = false;
            paymentStatus.textContent = 'Pago confirmado en Bitcoin, pero no se pudo cerrar el trato. Se volverá a intentar.';
            return;
          }
          if (latestDeal.productId) await Store.deleteProduct(latestDeal.productId);
          close();
          toast('Transacción Bitcoin confirmada. Compraventa cerrada automáticamente.');
          await renderDeals();
          await renderClosedDeals();
          return;
        }

        paymentStatus.textContent = candidateTxids.length
          ? 'Pago detectado. Esperando una confirmación en un bloque de Bitcoin…'
          : 'Esperando una transacción nueva por el importe acordado en la dirección del vendedor…';
      } catch (error) {
        closingDeal = false;
        paymentStatus.textContent = `${error.message || 'No se pudo consultar Bitcoin.'} Reintentando automáticamente…`;
      } finally {
        checkingPayment = false;
        if (dialog.isConnected && !closingDeal) {
          paymentMonitorTimer = setTimeout(checkPayment, document.hidden ? 60_000 : 20_000);
        }
      }
    };
    handlePaymentVisibility = () => {
      if (!document.hidden && dialog.isConnected) {
        clearTimeout(paymentMonitorTimer);
        paymentMonitorTimer = setTimeout(checkPayment, 0);
      }
    };
    document.addEventListener('visibilitychange', handlePaymentVisibility);
    checkPayment();
  }

  /* ---- Acciones de ofertas (delegación de eventos) ---- */
  $('#dealsList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const id = btn.dataset.id;
    if (btn.dataset.act === 'chat') {
      const deal = (await Store.getDeals()).find(item =>
        item.id === id && ['pending', 'accepted'].includes(item.status) && dealRole(item));
      if (!deal) {
        toast('Este chat ya no está disponible.', true);
        await renderDeals();
        return;
      }
      openChatDealId = id;
      markChatRead(id);
      await renderChat(openChatDealId);
      await renderDeals();
      return;
    }
    const act = btn.dataset.act;

    if (act === 'delete') {
      const deal = (await Store.getDeals()).find(item => item.id === id && dealRole(item) && item.status !== 'closed' && item.status !== 'cancelled');
      if (!deal) {
        toast('El trato ya no está disponible.', true);
        await renderDeals();
        return;
      }
      if (!window.confirm('¿Eliminar este trato para ambas partes?')) return;
      const cancelled = await Store.updateDeal(id, { status: 'cancelled' });
      toast(cancelled ? 'Trato eliminado.' : 'No se pudo eliminar el trato.', !cancelled);
    } else if (act === 'accept') {
      const deal = (await Store.getDeals()).find(item =>
        item.id === id && item.sellerId === P2P.localId && item.status === 'pending');
      if (!deal) {
        toast('La oferta ya no está disponible para aceptar.', true);
        await renderDeals();
        return;
      }
      const acceptedTerms = { status: 'accepted' };
      if (Monedero.isBitcoinAddress(deal.sellerBitcoinAddress)) {
        try {
          const quote = await Monedero.quoteSatoshis(Number(deal.offerAmount));
          acceptedTerms.paymentAddress = deal.sellerBitcoinAddress;
          acceptedTerms.paymentSatoshis = quote.satoshis;
          acceptedTerms.paymentQuoteFetchedAt = quote.fetchedAt;
          acceptedTerms.paymentAcceptedAt = Date.now();
        } catch (error) {
          toast(error.message || 'No se pudo fijar el importe Bitcoin del trato.', true);
          return;
        }
      }
      const latestDeal = (await Store.getDeals()).find(item => item.id === id);
      if (!latestDeal || latestDeal.sellerId !== P2P.localId || latestDeal.status !== 'pending' ||
          latestDeal.offerAmount !== deal.offerAmount ||
          latestDeal.sellerBitcoinAddress !== deal.sellerBitcoinAddress) {
        toast('La oferta cambió mientras se preparaba la aceptación. Actualiza los tratos e inténtalo de nuevo.', true);
        await renderDeals();
        return;
      }
      const accepted = await Store.updateDeal(id, acceptedTerms);
      if (!accepted) toast('No se pudo aceptar la oferta.', true);
    } else if (act === 'reject') await Store.updateDeal(id, { status: 'rejected' });
    else if (act === 'confirm-receipt') {
      const deal = (await Store.getDeals()).find(item =>
        item.id === id && item.sellerId === P2P.localId && item.status === 'accepted');
      if (!deal) {
        toast('El trato ya no está disponible para confirmar el cobro.', true);
        await renderDeals();
        return;
      }
      if (!window.confirm('¿Confirmas que has recibido el pago por otro medio? El trato se cerrará y el anuncio se retirará.')) return;
      const closed = await Store.updateDeal(id, {
        status: 'closed',
        closedAt: Date.now(),
        paymentConfirmedAt: Date.now(),
        paymentConfirmationMethod: 'seller-manual',
        paymentConfirmedBy: P2P.localId,
      });
      if (!closed) {
        toast('No se pudo cerrar la compraventa.', true);
        return;
      }
      if (deal.productId) await Store.deleteProduct(deal.productId);
      toast('Cobro confirmado. Compraventa cerrada.');
    } else if (act === 'buy') {
      const deals = await Store.getDeals();
      const deal = deals.find(d => d.id === id);
      if (!deal || !isCurrentBuyer(deal) || deal.status !== 'accepted') {
        toast('La oferta ya no está disponible para realizar el pago.', true);
        await renderDeals();
        return;
      }
      await openBitcoinPaymentDialog(deal);
      return;
    }
    renderDeals();
    renderClosedDeals();
  });

  /* ---- Sistema de valoraciones con estrellas ---- */
  function requestReview(targetId) {
    const dialog = document.createElement('div');
    dialog.className = 'modal';
    dialog.innerHTML = `
      <div class="modal-card form-card">
        <button class="close-btn">&times;</button>
        <h3>Valorar al vendedor</h3>
        <p class="hint">¿Cómo ha sido tu experiencia? (1–5 estrellas)</p>
        <div id="starRating" style="font-size:36px"></div>
        <input type="hidden" id="selectedRating" value="0" />
        <label>Comentario (opcional):
          <textarea id="reviewText" rows="2"></textarea>
        </label>
        <button class="primary" id="submitReview">Enviar valoración</button>
      </div>
    `;
    document.body.appendChild(dialog);

    const ratingInput = dialog.querySelector('#selectedRating');
    const starContainer = dialog.querySelector('#starRating');

    function paintStars(n) {
      ratingInput.value = String(n);
      starContainer.querySelectorAll('button').forEach((button, index) => {
        button.textContent = index < n ? '★' : '☆';
        button.style.color = index < n ? 'var(--star)' : '#e6d3bf';
      });
    }

    for (let i = 1; i <= 5; i++) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'star-btn';
      button.setAttribute('aria-label', `${i} ${i === 1 ? 'estrella' : 'estrellas'}`);
      button.textContent = '☆';
      button.style.cssText = 'font-size:36px;margin:0 4px;cursor:pointer;color:#e6d3bf;background:none;border:none;';
      button.addEventListener('click', () => {
        paintStars(i);
      });
      starContainer.appendChild(button);
    }
    paintStars(0);

    const close = () => dialog.remove();
    dialog.querySelector('.close-btn').addEventListener('click', close);
    dialog.addEventListener('click', e => { if (e.target === dialog) close(); });
    dialog.querySelector('#submitReview').addEventListener('click', async () => {
      const rating = parseInt(ratingInput.value, 10);
      if (!rating) { toast('Elige una puntuación.', true); return; }
      await Store.addReview({
        targetId: targetId || null,
        authorName: Store.loadProfile().name || 'invitado',
        rating,
        comment: dialog.querySelector('#reviewText').value.trim(),
        reviewType: 'seller',
      });
      close();
      toast('¡Valoración enviada!');
      renderMyRating();
    });
  }

  /* ---- Perfil ---- */
  let profileImageSavePromise = Promise.resolve();
  let profileCitySavePromise = Promise.resolve();
  $('#profileCity').addEventListener('change', (event) => {
    profileCitySavePromise = Store.saveProfile({ city: event.target.value });
  });

  $('#copyBitcoinAddressBtn').addEventListener('click', async () => {
    const address = $('#bitcoinAddress').value.trim();
    if (!Monedero.isBitcoinAddress(address)) { toast('Introduce una dirección Bitcoin con formato reconocido.', true); return; }
    try {
      await navigator.clipboard.writeText(address);
      toast('Dirección Bitcoin copiada.');
    } catch {
      toast('No se pudo copiar la dirección.', true);
    }
  });

  $('#saveProfileBtn').addEventListener('click', async () => {
    await Promise.all([profileImageSavePromise, profileCitySavePromise]);
    const name = document.getElementById('profileName').value.trim();
    if (!name) { toast('Introduce un nombre de usuario.', true); return; }
    const city = document.getElementById('profileCity').value;
    const bitcoinAddress = $('#bitcoinAddress').value.trim();
    const currentProfile = Store.loadProfile();
    if (!city) { toast('Selecciona tu ciudad.', true); return; }
    if (!currentProfile.avatar) { toast('Añade una foto de perfil.', true); return; }
    if (bitcoinAddress && !Monedero.isBitcoinAddress(bitcoinAddress)) {
      toast('La dirección Bitcoin no tiene un formato reconocido.', true);
      return;
    }
    const profile = await Store.saveProfile({ name, city, bitcoinAddress });
    await Store.updateProductsByAuthor(P2P.localId, {
      authorName: profile.name,
      authorAvatar: profile.avatar || '',
      authorCity: profile.city || '',
      authorBitcoinAddress: profile.bitcoinAddress || '',
    });
    renderProfilePreview(profile);
    toast('Perfil guardado. Conectando...');
    await startAutoConnection(true);
  });

  document.getElementById('profileImage').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    profileImageSavePromise = (async () => {
      try {
        const dataUrl = await readFileAsDataURL(file, { maxDimension: 384, maxBytes: 192 * 1024 });
        const profile = await Store.saveProfile({ avatar: dataUrl });
        await Store.updateProductsByAuthor(P2P.localId, {
          authorName: profile.name,
          authorAvatar: profile.avatar,
          authorCity: profile.city || '',
          authorBitcoinAddress: profile.bitcoinAddress || '',
        });
        renderProfilePreview(profile);
        toast('Foto de perfil actualizada.');
      } catch {
        toast('No se pudo cargar la foto de perfil.', true);
      }
    })();
  });

  /* ---- Publicar anuncio ---- */
  let editingProductId = null;
  const publishForm = $('#publishForm');
  const publishButton = publishForm.querySelector('button[type="submit"]');
  const cancelProductEdit = $('#cancelProductEdit');

  function resetProductEditor() {
    editingProductId = null;
    publishForm.reset();
    $('#productDocumentHint').textContent = 'Solo se comparte con el comprador cuando la venta se cierra.';
    publishButton.textContent = 'Publicar anuncio';
    cancelProductEdit.hidden = true;
  }

  cancelProductEdit.addEventListener('click', resetProductEditor);

  $('#myProductsList').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-act]');
    if (!button) return;
    const products = await Store.getProducts();
    const product = products.find(item => item.id === button.dataset.id &&
      item.authorId === P2P.localId && !item.deleted);
    if (!product) { toast('El anuncio ya no está disponible.', true); return; }

    if (button.dataset.act === 'edit') {
      editingProductId = product.id;
      publishForm.elements.title.value = product.title;
      publishForm.elements.category.value = product.category || 'Otros';
      publishForm.elements.price.value = product.price;
      publishForm.elements.condition.value = product.condition || 'Nuevo';
      publishForm.elements.description.value = product.description || '';
      publishForm.elements.image.value = '';
      publishForm.elements.document.value = '';
      const attachedDocument = await Store.getProductDocument(product.id);
      $('#productDocumentHint').textContent = attachedDocument
        ? `Adjunto actual: ${attachedDocument.name}. Selecciona otro archivo para reemplazarlo.`
        : 'Solo se comparte con el comprador cuando la venta se cierra.';
      publishButton.textContent = 'Guardar cambios';
      cancelProductEdit.hidden = false;
      document.querySelector('.tab[data-tab="publish"]').click();
      return;
    }

    if (button.dataset.act === 'delete' && window.confirm(`¿Eliminar el anuncio «${product.title}»?`)) {
      const deleted = await Store.deleteProduct(product.id);
      toast(deleted ? 'Anuncio eliminado.' : 'El anuncio ya no está disponible.', !deleted);
    }
  });

  $('#publishForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const fd = new FormData(form);
    const title = fd.get('title').trim();
    const price = parseFloat(fd.get('price'));
    const profile = Store.loadProfile();

    if (!profile.name) { toast('Primero configura tu nombre de usuario en Perfil.', true); return; }
    if (!Monedero.isBitcoinAddress(profile.bitcoinAddress)) {
      toast('Indica una dirección Bitcoin válida en Perfil para poder vender.', true);
      return;
    }

    const existing = editingProductId
      ? (await Store.getProducts()).find(product => product.id === editingProductId && !product.deleted)
      : null;
    if (editingProductId && (!existing || existing.authorId !== P2P.localId)) {
      resetProductEditor();
      toast('El anuncio ya no está disponible.', true);
      return;
    }

    let image = existing?.image || '';
    const file = form.querySelector('[name=image]').files[0];
    if (file) {
      try { image = await readFileAsDataURL(file, { maxDimension: 1280, maxBytes: 768 * 1024 }); }
      catch {
        toast('Usa una imagen compatible de hasta 5 MB que pueda optimizarse.', true);
        return;
      }
    }

    const productData = {
      title,
      category: fd.get('category'),
      price,
      condition: fd.get('condition'),
      description: fd.get('description').trim(),
      image,
      authorId: P2P.localId,
      authorName: profile.name,
      authorAvatar: profile.avatar || '',
      authorCity: profile.city || '',
      authorBitcoinAddress: profile.bitcoinAddress || '',
    };
    const documentFile = form.querySelector('[name=document]').files[0] || null;
    try {
      if (editingProductId) {
        const updated = await Store.updateProduct(editingProductId, productData, documentFile);
        if (!updated) {
          resetProductEditor();
          toast('El anuncio ya no está disponible.', true);
          return;
        }
        toast('Anuncio actualizado.');
      } else {
        await Store.addProduct(productData, documentFile);
        toast('Anuncio publicado y enviado a los peers conectados.');
      }
    } catch (error) {
      toast(error.message || 'No se pudo guardar el anuncio o su documento.', true);
      return;
    }

    resetProductEditor();
    document.querySelector('.tab[data-tab="marketplace"]').click();
    await refreshCatalog();
    await renderMyProducts();
  });

  /* ---- Eventos de catálogo (modal) ---- */
  $('#catalog').addEventListener('click', (e) => {
    const product = e.target.closest('.product');
    if (product) openProductModal(product.dataset.id);
  });

  $('#closeModal').addEventListener('click', () => {
    $('#productModal').classList.add('hidden');
    openProductId = null;
  });
  $('#productModal').addEventListener('click', e => {
    if (e.target.id === 'productModal') {
      $('#productModal').classList.add('hidden');
      openProductId = null;
    }
  });

  /* ---- Conexión automática tras completar el perfil ---- */
  let connectionError = false;
  let connectionStartPromise = null;
  let lastTransferTotals = P2P.transferTotals();
  let lastTransferAt = performance.now();
  let transferRates = { sent: 0, received: 0 };

  function refreshConnectionStatus() {
    const now = performance.now();
    const totals = P2P.transferTotals();
    const seconds = Math.max((now - lastTransferAt) / 1000, 0.001);
    transferRates = {
      sent: (totals.sent - lastTransferTotals.sent) / 1024 / seconds,
      received: (totals.received - lastTransferTotals.received) / 1024 / seconds,
    };
    lastTransferTotals = totals;
    lastTransferAt = now;

    const profile = Store.loadProfile();
    const discovery = P2P.autoConnectState();
    const status = P2P.connectionStatus();
    const el = $('#connectionStatus');
    let label;
    let state = 'offline';
    if (!hasCompleteProfile(profile)) label = 'Perfil incompleto';
    else if (connectionError) { label = 'Error de conexión'; state = 'error'; }
    else if (status.openChannels) {
      label = `Relay activo (${status.openChannels} peers)`;
      state = 'connected';
    } else if (discovery.active) {
      label = discovery.count ? `Conectando (${discovery.count} detectados)` : 'Buscando peers';
      state = 'connecting';
    } else label = 'Desconectado';
    el.dataset.state = state;
    el.textContent = `Estado: ${label} · ↑${transferRates.sent.toFixed(1)} KB/s ↓${transferRates.received.toFixed(1)} KB/s`;
  }

  async function startAutoConnection(notifyError = false) {
    if (!hasCompleteProfile()) {
      refreshConnectionStatus();
      return;
    }
    if (connectionStartPromise) return connectionStartPromise;

    connectionError = false;
    connectionStartPromise = (async () => {
      try {
        const server = Store.getSignalingServers()[0];
        if (!server) throw new Error('No hay servidor de señalización configurado.');
        await P2P.autoConnect(server.url);
      } catch (error) {
        connectionError = true;
        if (notifyError) toast('Error al conectar: ' + error.message, true);
      } finally {
        connectionStartPromise = null;
        refreshConnectionStatus();
      }
    })();
    refreshConnectionStatus();
    return connectionStartPromise;
  }

  setInterval(refreshConnectionStatus, 1000);
  setInterval(() => Store.expireProducts().catch(error => {
    console.warn('[Store] No se pudieron caducar los anuncios:', error);
  }), 60 * 1000);

  /* ---- Valoraciones recibidas y resumen del perfil ---- */
  async function renderMyRating() {
    const reviews = await Store.getReviews();
    const { avg, count } = avgRating(reviews, P2P.localId);

    const sum = $('#myRatingSummary');
    if (avg > 0) {
      sum.innerHTML = renderStars(Math.round(avg)) + `<div style="font-size:14px;color:var(--muted)">(${count} valoraciones)</div>`;
    } else {
      sum.textContent = 'Sin valoraciones todavía';
    }

    const received = reviews.filter(r => r.targetId === P2P.localId);
    const list = $('#reviewsReceived');
    if (!received.length) {
      list.innerHTML = '<li class="hint">Aún no has recibido valoraciones.</li>';
    } else {
      list.innerHTML = received.map(r => `
        <li class="review-item">
          ${renderStars(r.rating, 'small')}
          <strong>${escapeHtml(r.authorName || 'Anónimo')}</strong>
          <div style="color:var(--muted);font-size:13px">${escapeHtml(r.comment || '')}</div>
        </li>
      `).join('');
    }
  }

  /* ---- Utilidades ---- */
  function formatPrice(n) { return '€' + Number(n).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function escapeHtml(str) {
    if (str == null) return '';
    return String(str).replace(/[&<>"']/g, s => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[s]));
  }
  function safeImageSrc(value) {
    if (typeof value !== 'string' || value.length > 7_000_000) return '';
    return /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/]+={0,2}$/i.test(value) ? value : '';
  }
  async function readFileAsDataURL(file, { maxDimension, maxBytes }) {
    const allowedTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
    if (!allowedTypes.has(file.type) || file.size > 5 * 1024 * 1024) {
      throw new Error('formato o tamaño de imagen no válido');
    }
    const bitmap = await createImageBitmap(file);
    try {
      const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
      const baseWidth = Math.max(1, Math.round(bitmap.width * scale));
      const baseHeight = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d', { alpha: true });
      if (!context) throw new Error('canvas no disponible');

      for (const dimensionScale of [1, 0.85, 0.7, 0.55, 0.42]) {
        canvas.width = Math.max(1, Math.round(baseWidth * dimensionScale));
        canvas.height = Math.max(1, Math.round(baseHeight * dimensionScale));
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

        for (const quality of [0.82, 0.7, 0.58, 0.46]) {
          const blob = await new Promise((resolve, reject) => {
            canvas.toBlob(result => result ? resolve(result) : reject(new Error('falló la compresión')),
              'image/webp', quality);
          });
          if (blob.size <= maxBytes) {
            return await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result);
              reader.onerror = reject;
              reader.readAsDataURL(blob);
            });
          }
        }
      }
      throw new Error('la imagen optimizada excede el límite');
    } finally {
      bitmap.close();
    }
  }

  /* ---- Arranque ---- */
  window.addEventListener('rummage:store-updated', (event) => {
    const incomingMessages = event.detail?.messageChanges?.added || [];
    let unreadChanged = false;
    for (const message of incomingMessages) {
      if (message.senderId === P2P.localId ||
          (openChatDealId === message.dealId && !$('#chatModal').classList.contains('hidden'))) continue;
      const messageIds = Array.isArray(unreadChatMessages[message.dealId])
        ? unreadChatMessages[message.dealId]
        : (unreadChatMessages[message.dealId] = []);
      if (!messageIds.includes(message.id)) {
        messageIds.push(message.id);
        unreadChanged = true;
      }
    }
    if (unreadChanged) {
      localStorage.setItem(UNREAD_CHAT_MESSAGES_KEY, JSON.stringify(unreadChatMessages));
      updateDealsUnreadBadge();
    }

    refreshCatalog();
    renderMyProducts();
    renderDeals();
    renderClosedDeals();
    renderMyRating();

    if (openChatDealId && !$('#chatModal').classList.contains('hidden')) renderChat(openChatDealId);
    if (openProductId && !$('#productModal').classList.contains('hidden')) {
      const selectedProductId = openProductId;
      Store.getProducts().then(products => {
        const product = products.find(item => item.id === selectedProductId);
        if (openProductId === selectedProductId && (!product || product.deleted)) {
          $('#productModal').classList.add('hidden');
          openProductId = null;
        }
      });
    }

    const changes = event.detail?.dealChanges;
    if (!changes) return;
    const addedDeals = changes.added || [];
    const updatedDeals = changes.updated || [];
    const acceptedForBuyer = [
      ...addedDeals.filter(d => d.status === 'accepted'),
      ...updatedDeals.filter(change => change.current.status === 'accepted' && change.previous.status !== 'accepted').map(change => change.current),
    ].some(isCurrentBuyer);
    const newIncomingOffer = addedDeals.some(d => dealRole(d) === 'received' && d.status === 'pending');
    if (acceptedForBuyer) toast('¡El vendedor ha aceptado tu oferta! Confirma la compra en Tratos.');
    else if (newIncomingOffer) toast('Has recibido una nueva oferta.');
  });

  await refreshCatalog();
  await renderMyProducts();
  await renderDeals();
  await renderClosedDeals();
  renderMyRating();
  refreshConnectionStatus();
  if (hasCompleteProfile()) startAutoConnection();
})();
