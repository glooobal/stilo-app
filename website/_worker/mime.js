/** A plain text email as raw MIME, as Email Routing sends it. */

function base64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** A header value with Polish letters: `=?UTF-8?B?…?=`. */
function encodeWord(text) {
  return /^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${base64(text)}?=`;
}

/** Only the address, so a value can never add another header line. */
function address(email) {
  if (/[\r\n<>"]/.test(email)) throw new Error('Invalid address');
  return `<${email}>`;
}

export function buildMessage({ from, to, replyTo, subject, text, now = new Date(), id = crypto.randomUUID() }) {
  const domain = from.email.split('@')[1];
  const body = base64(text.replace(/\r?\n/g, '\r\n')).replace(/.{76}/g, '$&\r\n');
  return [
    `From: ${encodeWord(from.name)} ${address(from.email)}`,
    `To: ${address(to)}`,
    `Reply-To: ${address(replyTo)}`,
    `Subject: ${encodeWord(subject.replace(/[\r\n]+/g, ' '))}`,
    `Date: ${now.toUTCString()}`,
    `Message-ID: <${id}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ].join('\r\n');
}
