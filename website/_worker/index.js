/**
 * getstilo.app: serves the static site from this folder and handles the
 * contact form (POST /api/contact), which is emailed through Cloudflare
 * Email Routing to the address in the CONTACT_TO secret (a verified
 * destination address of Email Routing).
 */
import { EmailMessage } from 'cloudflare:email';

import { buildMessage } from './mime.js';

const TOPICS = { question: 'Pytanie', bug: 'Błąd', idea: 'Propozycja' };
const LIMITS = { email: 200, message: 5000 };
/** Forms sent faster than this are bots. */
const MIN_FILL_MS = 3000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function field(data, name) {
  const value = data[name];
  return typeof value === 'string' ? value.trim() : '';
}

async function handleContact(request, env) {
  if (request.method !== 'POST') return json({ error: 'method' }, 405);

  let data;
  try {
    data = await request.json();
  } catch {
    return json({ error: 'invalid' }, 400);
  }

  // Spam: a field hidden from people, and forms sent in a blink. Bots get
  // an "ok", so they do not try again.
  const startedAt = Number(data.startedAt);
  if (field(data, 'website') || !Number.isFinite(startedAt) || Date.now() - startedAt < MIN_FILL_MS) {
    return json({ ok: true });
  }

  const email = field(data, 'email');
  const message = field(data, 'message');
  const topic = TOPICS[field(data, 'topic')] ?? TOPICS.question;
  if (!message || message.length > LIMITS.message || email.length > LIMITS.email || !EMAIL_PATTERN.test(email)) {
    return json({ error: 'invalid' }, 400);
  }
  // Trimmed: a pasted secret easily ends with a space or a new line.
  const to = (env.CONTACT_TO ?? '').trim();
  const from = (env.CONTACT_FROM ?? '').trim();
  if (!to || !from) return json({ error: 'config' }, 500);

  const preview = message.replace(/\s+/g, ' ').slice(0, 60);
  const raw = buildMessage({
    from: { email: from, name: 'Formularz Stilo' },
    to,
    replyTo: email,
    subject: `[Stilo] ${topic}: ${preview}`,
    text: [`Temat: ${topic}`, `Od: ${email}`, `Kraj: ${request.cf?.country ?? '—'}`, '', message].join('\n'),
  });
  try {
    await env.EMAIL.send(new EmailMessage(from, to, raw));
  } catch (error) {
    const code = error?.code ?? error?.message ?? 'unknown';
    console.error('Contact form email failed', code);
    return json({ error: 'send', code: String(code) }, 502);
  }
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/contact') return handleContact(request, env);
    return env.ASSETS.fetch(request);
  },
};
