/* ==========================================================================
 * relay.js — Transporte de mensajes a través del servidor relay HTTP.
 * ======================================================================== */

const P2P = (() => {
  let localId = '';
  let localToken = '';
  let relay = null;
  let polling = false;
  const knownPeers = new Set();
  const transferTotals = { sent: 0, received: 0 };
  const incomingTransfers = new Map();
  const CHUNK_SIZE = 16 * 1024;
  const BATCH_SIZE = 4;
  const MAX_TRANSFER_SIZE = 64 * 1024 * 1024;

  function payloadByteLength(data) {
    return new TextEncoder().encode(typeof data === 'string' ? data : JSON.stringify(data)).byteLength;
  }

  function randomId() {
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  }

  async function initLocalId() {
    if (!localId) {
      localId = localStorage.getItem('rummage-peer-id');
      if (!localId || !/^[a-f0-9]{24}$/i.test(localId)) {
        localId = randomId();
        localStorage.setItem('rummage-peer-id', localId);
      }
      localId = localId.toLowerCase();
    }
    localToken = localStorage.getItem('rummage-peer-token') || '';
    if (!/^[a-f0-9]{64}$/i.test(localToken)) {
      localToken = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
      localStorage.setItem('rummage-peer-token', localToken);
    }
    localToken = localToken.toLowerCase();
    return localId;
  }

  async function request(path, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (relay?.token) headers['X-Peer-Token'] = relay.token;
    const response = await fetch(new URL(path, relay.serverUrl), {
      ...options,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      const failure = new Error(error.error || `error del servidor (${response.status})`);
      failure.status = response.status;
      throw failure;
    }
    return response.status === 204 ? {} : response.json();
  }

  async function sendToPeer(peerId, message) {
    if (!relay || !peerId || peerId === localId) return false;
    const body = JSON.stringify(message);
    if (body.length > MAX_TRANSFER_SIZE) throw new Error('mensaje superior al límite de 64 MB');
    const transferId = message.replicationId || randomId();

    async function sendBatch(messages, startIndex = 0, chunked = false) {
      await request('/api/messages', {
        method: 'POST',
        body: {
          from: localId,
          to: peerId,
          messages: messages.map((part, index) => ({
            id: chunked ? `${transferId}:${startIndex + index}` : transferId,
            message: part,
          })),
        },
      });
      transferTotals.sent += messages.reduce((size, part) => size + payloadByteLength(part), 0);
    }

    if (body.length <= CHUNK_SIZE) {
      await sendBatch([message]);
      return true;
    }

    const total = Math.ceil(body.length / CHUNK_SIZE);
    for (let index = 0; index < total; index += BATCH_SIZE) {
      const messages = [];
      for (let offset = index; offset < Math.min(index + BATCH_SIZE, total); offset++) {
        messages.push({
          type: 'sync-chunk', transferId, index: offset, total,
          data: body.slice(offset * CHUNK_SIZE, (offset + 1) * CHUNK_SIZE),
        });
      }
      await sendBatch(messages, index, true);
    }
    return true;
  }

  async function sendAll(message) {
    await Promise.all(Array.from(knownPeers, peerId => sendToPeer(peerId, message)));
  }

  async function verifyBitcoinPayment({ txid, address, satoshis, minConfirmations = 1, notBefore }) {
    if (!relay) throw new Error('Conecta con el relay para verificar el pago.');
    const result = await request('/api/bitcoin/verify', {
      method: 'POST',
      headers: { 'X-Peer-Id': localId },
      body: { txid, address, satoshis, minConfirmations, notBefore },
    });
    if (typeof result?.valid !== 'boolean' || !Number.isInteger(result.confirmations) ||
        !Number.isSafeInteger(result.receivedSatoshis)) {
      throw new Error('El relay devolvió una verificación no válida.');
    }
    return result;
  }

  async function verifyIncomingDealClosures(remoteData, from) {
    if (!Array.isArray(remoteData.deals)) return { data: remoteData, verifiedClosedDealIds: new Set() };
    const localDeals = await Store.getDeals();
    const verifiedClosedDealIds = new Set();
    const usedPaymentTxids = new Set(localDeals
      .filter(deal => deal.sellerId === localId && deal.status === 'closed' && deal.paymentTxid)
      .map(deal => deal.paymentTxid.toLowerCase()));
    const deals = [];
    for (const remoteDeal of remoteData.deals) {
      if (!remoteDeal || typeof remoteDeal !== 'object' || typeof remoteDeal.id !== 'string') continue;
      if (remoteDeal?.status !== 'closed') {
        deals.push(remoteDeal);
        continue;
      }
      const existing = localDeals.find(deal => deal.id === remoteDeal.id);
      if (!existing || existing.status === 'closed' || from === existing.sellerId) {
        deals.push(remoteDeal);
        continue;
      }
      const buyerIds = [existing.buyerId, existing.buyerPeerId].filter(Boolean);
      if (existing.sellerId !== localId || existing.status !== 'accepted' || !buyerIds.includes(from)) {
        deals.push(remoteDeal);
        continue;
      }
      const immutableTerms = [
        'sellerId', 'buyerId', 'buyerPeerId', 'productId', 'price', 'offerAmount',
        'sellerBitcoinAddress', 'paymentAddress', 'paymentSatoshis', 'paymentQuoteFetchedAt', 'paymentAcceptedAt',
      ];
      if (immutableTerms.some(key => remoteDeal[key] !== existing[key])) continue;
      const address = existing.paymentAddress;
      const satoshis = existing.paymentSatoshis;
      const acceptedAt = existing.paymentAcceptedAt;
      if (!Monedero.isBitcoinAddress(address) || !Number.isSafeInteger(satoshis) || satoshis <= 0 ||
          !Number.isSafeInteger(acceptedAt) || acceptedAt <= 0 ||
          typeof remoteDeal.paymentTxid !== 'string' || !/^[a-f0-9]{64}$/i.test(remoteDeal.paymentTxid)) {
        continue;
      }
      const txid = remoteDeal.paymentTxid.toLowerCase();
      if (usedPaymentTxids.has(txid)) continue;
      const verification = await verifyBitcoinPayment({
        txid,
        address,
        satoshis,
        minConfirmations: 1,
        notBefore: Math.floor(acceptedAt / 1000),
      });
      if (!verification.valid) continue;
      usedPaymentTxids.add(txid);
      verifiedClosedDealIds.add(remoteDeal.id);
      deals.push({
        ...remoteDeal,
        paymentTxid: txid,
        paymentAddress: address,
        paymentSatoshis: satoshis,
        paymentConfirmations: verification.confirmations,
        paymentConfirmationMethod: 'relay-verified',
        paymentConfirmedAt: Date.now(),
      });
    }
    return { data: { ...remoteData, deals }, verifiedClosedDealIds };
  }

  async function processMessage({ from, message, id }) {
    const acknowledgements = from && id ? [{ from, id }] : [];
    if (!from || from === localId || !message || typeof message !== 'object') return acknowledgements;
    transferTotals.received += payloadByteLength(message);

    if (message.type === 'sync-chunk') {
      if (!Number.isInteger(message.index) || !Number.isInteger(message.total) ||
          message.index < 0 || message.index >= message.total || message.total > 8192 ||
          typeof message.transferId !== 'string' || typeof message.data !== 'string') return acknowledgements;
      const key = `${from}:${message.transferId}`;
      let transfer = incomingTransfers.get(key);
      if (!transfer) {
        transfer = { parts: new Array(message.total), received: 0, length: 0, timer: null, acknowledgements: new Map() };
        transfer.timer = setTimeout(() => incomingTransfers.delete(key), 120000);
        incomingTransfers.set(key, transfer);
      }
      if (id) transfer.acknowledgements.set(id, { from, id });
      if (transfer.parts.length !== message.total || transfer.parts[message.index] !== undefined) return [];
      transfer.parts[message.index] = message.data;
      transfer.received++;
      transfer.length += message.data.length;
      if (transfer.length > MAX_TRANSFER_SIZE) {
        clearTimeout(transfer.timer);
        incomingTransfers.delete(key);
        return Array.from(transfer.acknowledgements.values());
      }
      if (transfer.received !== transfer.parts.length) return [];
      clearTimeout(transfer.timer);
      incomingTransfers.delete(key);
      acknowledgements.splice(0, acknowledgements.length, ...transfer.acknowledgements.values());
      try { message = JSON.parse(transfer.parts.join('')); }
      catch { return acknowledgements; }
    }

    if (message.type === 'hello') {
      await Replication.peerConnected(from);
    } else if (message.type === 'deal-document') {
      const saved = await Store.saveDealDocument(message, from);
      if (saved === 'pending') {
        console.info('[Relay] Documento retenido hasta recibir el estado de compraventa cerrada.');
        return [];
      }
      if (saved) console.info('[Relay] Documento de compraventa guardado para el comprador.');
      else console.warn('[Relay] Documento de compraventa rechazado por permisos o formato.');
    } else if (message.type === 'deal-message' && message.message) {
      await Store.merge({ messages: [message.message] }, from);
    } else if (message.type === 'sync' && message.data && typeof message.data === 'object') {
      const { data, verifiedClosedDealIds } = await verifyIncomingDealClosures(message.data, from);
      if (await Store.merge(data, from, { verifiedClosedDealIds })) {
        for (const dealId of verifiedClosedDealIds) {
          const deal = (await Store.getDeals()).find(item => item.id === dealId);
          if (deal?.productId) await Store.deleteProduct(deal.productId);
        }
        await Replication.peerConnected(from);
      }
    }
    return acknowledgements;
  }

  async function poll() {
    if (!relay || polling) return;
    polling = true;
    try {
      const peers = await request(`/api/peers?exclude=${encodeURIComponent(localId)}`);
      const current = new Set(peers.map(peer => peer.peerId));
      for (const peerId of current) {
        if (!knownPeers.has(peerId)) {
          knownPeers.add(peerId);
          await Replication.peerConnected(peerId);
        }
      }
      for (const peerId of knownPeers) {
        if (!current.has(peerId)) knownPeers.delete(peerId);
      }

      const result = await request(`/api/peer/${localId}/messages`);
      const acknowledgements = [];
      for (const item of result.messages || []) {
        try {
          acknowledgements.push(...await processMessage(item));
        }
        catch (error) { console.warn('[Relay] No se pudo procesar un mensaje:', error.message); }
      }
      for (let index = 0; index < acknowledgements.length; index += 100) {
        await request(`/api/peer/${localId}/ack`, {
          method: 'POST', body: { messages: acknowledgements.slice(index, index + 100) },
        });
      }

      if (Date.now() - relay.lastHeartbeat > 30_000) {
        await request(`/api/peer/${localId}/heartbeat`, { method: 'POST', body: {} });
        relay.lastHeartbeat = Date.now();
      }
    } catch (error) {
      console.warn('[Relay] Error de polling:', error.message);
      if (error.status === 403 && relay) {
        try { await registerPeer(relay.serverUrl); }
        catch (registrationError) { console.warn('[Relay] No se pudo renovar el registro:', registrationError.message); }
      }
    } finally {
      polling = false;
      if (relay) setTimeout(poll, 2000);
    }
  }

  async function registerPeer(serverUrl) {
    await initLocalId();
    const server = new URL(serverUrl);
    const registration = await fetch(new URL('/api/peer', server), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ peerId: localId, token: localToken }),
    });
    if (!registration.ok) {
      const error = await registration.json().catch(() => ({}));
      const failure = new Error(error.error || `error del servidor (${registration.status})`);
      failure.status = registration.status;
      throw failure;
    }
    return server.href;
  }

  async function autoConnect(serverUrl) {
    if (relay) return relay;
    const registeredUrl = await registerPeer(serverUrl);
    relay = { serverUrl: registeredUrl, token: localToken, lastHeartbeat: Date.now() };
    Replication.start();
    poll();
    return relay;
  }

  function stopAutoConnect() {
    if (!relay) return;
    const current = relay;
    relay = null;
    Replication.stop();
    knownPeers.clear();
    fetch(new URL(`/api/peer/${localId}`, current.serverUrl), {
      method: 'DELETE', headers: { 'X-Peer-Token': current.token },
    }).catch(() => {});
    renderPeers();
  }

  function autoConnectState() {
    return { active: !!relay, count: knownPeers.size };
  }

  function listPeers() {
    return Array.from(knownPeers, id => ({ id, label: `Peer ${id.slice(0, 6)}`, state: 'relay' }));
  }

  function renderPeers() {
    const el = document.getElementById('peersList');
    if (!el) return;
    const list = listPeers();
    el.innerHTML = list.length
      ? list.map(peer => `<li>${peer.label} <span style="color:var(--muted)">(servidor)</span></li>`).join('')
      : '<li>Sin peers conectados todavía.</li>';
  }

  function connectedPeerIds() { return Array.from(knownPeers); }

  function connectionStatus() { return { openChannels: relay ? knownPeers.size : 0 }; }

  function transferTotalsSnapshot() { return { ...transferTotals }; }

  return {
    initLocalId,
    autoConnect,
    stopAutoConnect,
    autoConnectState,
    connectionStatus,
    transferTotals: transferTotalsSnapshot,
    listPeers,
    renderPeers,
    sendAll,
    sendToPeer,
    connectedPeerIds,
    verifyBitcoinPayment,
    get localId() { return localId; },
  };
})();
