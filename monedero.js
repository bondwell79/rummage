/* Adaptador de pago Bitcoin sin custodia: las claves permanecen en el wallet externo. */
const Monedero = (() => {
  const SATOSHIS_PER_BTC = 100_000_000;
  const MAX_SATOSHIS = 21_000_000 * SATOSHIS_PER_BTC;
  const ADDRESS_PATTERN = /^(?:[13][a-km-zA-HJ-NP-Z1-9]{25,34}|bc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{11,71})$/;
  const MEMPOOL_API = 'https://mempool.space/api';
  const TXID_PATTERN = /^[a-f0-9]{64}$/i;

  function isBitcoinAddress(address) {
    // This is a format check only; the receiving wallet must validate the checksum too.
    return typeof address === 'string' && ADDRESS_PATTERN.test(address.trim());
  }

  async function quoteSatoshis(euros) {
    if (!Number.isFinite(euros) || euros <= 0) throw new Error('El importe en euros no es válido.');
    const response = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=eur', {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (!response.ok) throw new Error('No se pudo consultar la cotización EUR/BTC.');
    const data = await response.json();
    const eurosPerBitcoin = Number(data?.bitcoin?.eur);
    if (!Number.isFinite(eurosPerBitcoin) || eurosPerBitcoin <= 0) {
      throw new Error('La cotización EUR/BTC recibida no es válida.');
    }
    const satoshis = Math.round((euros / eurosPerBitcoin) * SATOSHIS_PER_BTC);
    if (!Number.isSafeInteger(satoshis) || satoshis <= 0 || satoshis > MAX_SATOSHIS) {
      throw new Error('El importe no se puede convertir a satoshis.');
    }
    return { satoshis, eurosPerBitcoin, fetchedAt: Date.now() };
  }

  function formatBtc(satoshis) {
    if (!Number.isSafeInteger(satoshis) || satoshis <= 0 || satoshis > MAX_SATOSHIS) {
      throw new Error('El importe en satoshis no es válido.');
    }
    return (satoshis / SATOSHIS_PER_BTC).toFixed(8);
  }

  function createPaymentUri({ address, satoshis, label, message }) {
    const cleanAddress = typeof address === 'string' ? address.trim() : '';
    if (!isBitcoinAddress(cleanAddress)) throw new Error('La dirección Bitcoin no tiene un formato válido.');
    const params = new URLSearchParams({
      amount: formatBtc(satoshis),
      label: String(label || '').slice(0, 80),
      message: String(message || '').slice(0, 120),
    });
    return `bitcoin:${cleanAddress}?${params.toString()}`;
  }

  async function requestJson(path) {
    const response = await fetch(`${MEMPOOL_API}${path}`, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (!response.ok) throw new Error('No se pudo consultar el explorador Bitcoin.');
    return response.json();
  }

  async function getAddressTransactions(address) {
    if (!isBitcoinAddress(address)) throw new Error('La dirección Bitcoin no tiene un formato válido.');
    const encodedAddress = encodeURIComponent(address);
    const [confirmed, unconfirmed] = await Promise.all([
      requestJson(`/address/${encodedAddress}/txs`),
      requestJson(`/address/${encodedAddress}/txs/mempool`),
    ]);
    if (!Array.isArray(confirmed) || !Array.isArray(unconfirmed)) {
      throw new Error('El explorador Bitcoin devolvió datos no válidos.');
    }
    return [...new Map([...confirmed, ...unconfirmed]
      .filter(tx => typeof tx?.txid === 'string' && TXID_PATTERN.test(tx.txid))
      .map(tx => [tx.txid.toLowerCase(), { ...tx, txid: tx.txid.toLowerCase() }])).values()];
  }

  function receivedSatoshis(transaction, address) {
    if (!Array.isArray(transaction?.vout)) return 0;
    let total = 0;
    for (const output of transaction.vout) {
      if (output?.scriptpubkey_address !== address || !Number.isSafeInteger(output.value) || output.value <= 0) {
        continue;
      }
      if (output.value > MAX_SATOSHIS - total) return 0;
      total += output.value;
    }
    return total;
  }

  async function getTransactionStatus(txid) {
    if (typeof txid !== 'string' || !TXID_PATTERN.test(txid)) {
      throw new Error('El identificador de transacción no es válido.');
    }
    const status = await requestJson(`/tx/${txid}/status`);
    if (typeof status?.confirmed !== 'boolean') {
      throw new Error('El explorador Bitcoin devolvió un estado no válido.');
    }
    return status;
  }

  return {
    isBitcoinAddress,
    quoteSatoshis,
    formatBtc,
    createPaymentUri,
    getAddressTransactions,
    receivedSatoshis,
    getTransactionStatus,
  };
})();
