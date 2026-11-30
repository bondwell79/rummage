/* Adaptador de pago Bitcoin sin custodia: las claves permanecen en el wallet externo. */
const Monedero = (() => {
  const SATOSHIS_PER_BTC = 100_000_000;
  const MAX_SATOSHIS = 21_000_000 * SATOSHIS_PER_BTC;
  const ADDRESS_PATTERN = /^(?:[13][a-km-zA-HJ-NP-Z1-9]{25,34}|bc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{11,71})$/;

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

  return { isBitcoinAddress, quoteSatoshis, formatBtc, createPaymentUri };
})();
