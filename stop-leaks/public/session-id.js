// A session id is what a link to a recording contains: 50 random bits as 10
// characters of Crockford base32, which has no I, L, O or U to misread.

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(10)), (byte) => ALPHABET[byte & 31]).join('');
}

// Accepts what people type or paste, whole links included. null if it is no id.
export function parseId(text) {
  const id = text.split('#').at(-1).toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replaceAll('O', '0');
  return /^[0-9A-HJKMNP-TV-Z]{10}$/.test(id) ? id : null;
}

export const formatId = (id) => `${id.slice(0, 5)}-${id.slice(5)}`;

// The id goes in the fragment, which browsers do not send, so that it stays out
// of request logs.
export const monitorUrl = () => new URL('monitor', document.baseURI).href;
export const linkTo = (id) => `${monitorUrl()}#${formatId(id)}`;
