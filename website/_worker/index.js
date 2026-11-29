/**
 * getstilo.app: serves the static site from this folder and handles the
 * contact form (POST /api/contact), which is emailed through Cloudflare
 * Email Routing to the address in the CONTACT_TO secret.
 */

const TOPICS = { question: 'Pytanie', bug: 'Błąd', idea: 'Propozycja' };
const LIMITS = { name: 100, email: 200, message: 5000 };
/** Forms sent faster than this are bots. */
const MIN_FILL_MS = 3000;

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

  const name = field(data, 'name');
  const email = field(data, 'email');
  const message = field(data, 'message');
  const topic = TOPICS[field(data, 'topic')] ?? TOPICS.question;
  if (
    !message ||
    message.length > LIMITS.message ||
    name.length > LIMITS.name ||
    email.length > LIMITS.email ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    return json({ error: 'invalid' }, 400);
  }
  if (!env.CONTACT_TO) return json({ error: 'config' }, 500);

  const preview = message.replace(/\s+/g, ' ').slice(0, 60);
  try {
    await env.EMAIL.send({
      to: env.CONTACT_TO,
      from: { email: env.CONTACT_FROM, name: 'Formularz Stilo' },
      replyTo: { email, name: name || email },
      subject: `[Stilo] ${topic}: ${preview}`,
      text: [
        `Temat: ${topic}`,
        `Od: ${name || '—'} <${email}>`,
        `Kraj: ${request.cf?.country ?? '—'}`,
        '',
        message,
      ].join('\n'),
    });
  } catch (error) {
    console.error('Contact form email failed', error?.code ?? error);
    return json({ error: 'send' }, 502);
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
