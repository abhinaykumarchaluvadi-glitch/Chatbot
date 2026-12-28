'use strict';

const $ = (s) => document.querySelector(s);
const el = {
  form: $('#chat-form'),
  prompt: $('#prompt'),
  messages: $('#messages'),
  welcome: $('#welcome'),
  model: $('#model'),
  temp: $('#temp'),
  tempVal: $('#temp-val'),
  sendBtn: $('#send-btn'),
  wrap: $('.composer-wrap'),
  badge: $('#status-badge'),
  banner: $('#key-banner'),
  keyInput: $('#key-input'),
  keySave: $('#key-save'),
  keyMsg: $('#key-msg'),
  recheck: $('#recheck-btn'),
  newChat: $('#new-chat'),
  themeBtn: $('#theme-toggle'),
  canvas: $('#fx'),
};

let history = [];
let controller = null;
let busy = false;
const KEY_STORE = 'groq_api_key';

function getStoredKey() {
  try { return (localStorage.getItem(KEY_STORE) || '').trim(); } catch { return ''; }
}

function setStoredKey(k) {
  try { k ? localStorage.setItem(KEY_STORE, k) : localStorage.removeItem(KEY_STORE); } catch {}
}

function authHeaders(extra = {}) {
  const k = getStoredKey();
  return k ? { ...extra, 'X-Groq-Key': k } : extra;
}

function esc(str) {
  return String(str).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function renderMarkdown(raw) {
  const blocks = [];
  const codes = [];
  let s = esc(raw).replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
    blocks.push(
      `<div class="code-block"><div class="code-head"><span>${lang || 'code'}</span><button type="button" class="code-copy">Copy</button></div><pre><code>${code.replace(/\n$/, '')}</code></pre></div>`
    );
    return `\n\x00B${blocks.length - 1}\x00\n`;
  });
  s = s
    .replace(/`([^`\n]+)`/g, (_, c) => `\x00C${codes.push(`<code>${c}</code>`) - 1}\x00`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');

  const out = [];
  let list = '';
  const closeList = () => {
    if (list) {
      out.push(`</${list}>`);
      list = '';
    }
  };
  for (const line of s.split('\n')) {
    const bm = line.match(/^\x00B(\d+)\x00$/);
    const ul = line.match(/^\s*[-*]\s+(.*)$/);
    const ol = line.match(/^\s*\d+\.\s+(.*)$/);
    if (bm) {
      closeList();
      out.push(blocks[Number(bm[1])]);
    } else if (ul || ol) {
      const tag = ul ? 'ul' : 'ol';
      if (list !== tag) {
        closeList();
        out.push(`<${tag}>`);
        list = tag;
      }
      out.push(`<li>${(ul || ol)[1]}</li>`);
    } else if (!line.trim()) {
      closeList();
    } else {
      closeList();
      out.push(`<p>${line}</p>`);
    }
  }
  closeList();
  return out.join('').replace(/\x00C(\d+)\x00/g, (_, i) => codes[Number(i)]);
}

function copyText(text, btn) {
  const done = () => {
    const prev = btn.textContent;
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = prev; }, 1200);
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
  } else {
    fallbackCopy(text, done);
  }
}

function fallbackCopy(text, cb) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;opacity:0';
  document.body.append(ta);
  ta.select();
  try { document.execCommand('copy'); cb(); } catch {}
  ta.remove();
}

function setBusy(on) {
  busy = on;
  el.wrap.classList.toggle('busy', on);
  el.sendBtn.setAttribute('aria-label', on ? 'Stop streaming' : 'Send message');
}

function growInput() {
  el.prompt.style.height = 'auto';
  el.prompt.style.height = `${el.prompt.scrollHeight}px`;
}

function scrollBottom(force = false) {
  const dist = el.messages.scrollHeight - el.messages.scrollTop - el.messages.clientHeight;
  if (force || dist < 100) el.messages.scrollTop = el.messages.scrollHeight;
}

async function checkStatusAndModels() {
  el.badge.textContent = 'Checking…';
  el.badge.className = 'badge';
  el.keyMsg.textContent = '';
  try {
    const res = await fetch('/api/models', { headers: authHeaders() });
    const data = await res.json();
    const prev = el.model.value;
    el.model.innerHTML = '';
    for (const id of data.models || []) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = id;
      el.model.append(opt);
    }
    if (prev && !prev.toLowerCase().includes('allam') && [...el.model.options].some((o) => o.value === prev)) {
      el.model.value = prev;
    } else if ([...el.model.options].some((o) => o.value === 'llama-3.3-70b-versatile')) {
      el.model.value = 'llama-3.3-70b-versatile';
    }
    if (data.configured && !data.error) {
      el.badge.textContent = 'Groq connected';
      el.badge.className = 'badge ok';
      el.banner.hidden = true;
    } else if (!data.configured) {
      el.badge.textContent = 'Add API key';
      el.badge.className = 'badge miss';
      el.banner.hidden = false;
    } else {
      el.badge.textContent = 'Key error';
      el.badge.className = 'badge miss';
      el.banner.hidden = false;
      el.keyMsg.textContent = data.error;
    }
  } catch {
    el.badge.textContent = 'Server offline';
    el.badge.className = 'badge miss';
  }
}

function addUserBubble(text) {
  el.welcome.hidden = true;
  const wrap = document.createElement('div');
  wrap.className = 'msg user';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  wrap.append(bubble);
  el.messages.append(wrap);
  scrollBottom(true);
}

function addError(text) {
  const div = document.createElement('div');
  div.className = 'msg msg-error';
  div.textContent = text;
  el.messages.append(div);
  scrollBottom(true);
}

async function sendMessage(text) {
  if (busy) {
    controller?.abort();
    return;
  }
  const clean = text.trim();
  if (!clean) return;

  el.prompt.value = '';
  growInput();
  addUserBubble(clean);
  history.push({ role: 'user', content: clean });

  const msg = document.createElement('div');
  msg.className = 'msg assistant streaming';
  const body = document.createElement('div');
  body.className = 'body';
  msg.append(body);
  el.messages.append(msg);
  scrollBottom(true);

  controller = new AbortController();
  setBusy(true);
  let reply = '';
  let raf = 0;
  const usedModel = el.model.value;
  const usedTemp = Number(el.temp.value);

  const paint = () => {
    raf = 0;
    body.innerHTML = renderMarkdown(reply);
    scrollBottom();
  };

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      signal: controller.signal,
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        model: usedModel,
        temperature: usedTemp,
        messages: history,
      }),
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      msg.remove();
      addError(errData.error || `Request failed (${res.status})`);
      history.pop();
      if (res.status === 400 || res.status === 401) checkStatusAndModels();
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const ln of lines) {
        const s = ln.trim();
        if (!s.startsWith('data:')) continue;
        const payload = s.slice(5).trim();
        if (payload === '[DONE]') continue;
        const parsed = JSON.parse(payload);
        if (parsed.error) {
          throw new Error(parsed.error);
        }
        if (parsed.content) {
          reply += parsed.content;
          if (!raf) raf = requestAnimationFrame(paint);
        }
      }
    }
    if (raf) {
      cancelAnimationFrame(raf);
      paint();
    }
    msg.classList.remove('streaming');
    if (reply) {
      msg.dataset.raw = reply;
      history.push({ role: 'assistant', content: reply });
      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      meta.innerHTML = `<span>${esc(usedModel)} · t ${usedTemp.toFixed(1)}</span><button type="button" class="copy-msg">Copy</button>`;
      msg.append(meta);
    } else {
      msg.remove();
    }
  } catch (err) {
    msg.classList.remove('streaming');
    if (err.name === 'AbortError') {
      if (reply) {
        msg.dataset.raw = reply;
        history.push({ role: 'assistant', content: reply });
      } else {
        msg.remove();
      }
    } else {
      msg.remove();
      addError(err.message || 'Could not reach the backend.');
    }
  } finally {
    controller = null;
    setBusy(false);
  }
}

function startParticles() {
  const ctx = el.canvas.getContext?.('2d');
  if (!ctx || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  let w = 0, h = 0;
  const resize = () => { w = el.canvas.width = innerWidth; h = el.canvas.height = innerHeight; };
  resize();
  addEventListener('resize', resize);
  const pts = Array.from({ length: 28 }, () => ({
    x: Math.random() * w, y: Math.random() * h,
    vx: (Math.random() - 0.5) * 0.25, vy: -0.15 - Math.random() * 0.25,
    r: 1 + Math.random() * 1.8, a: 0.15 + Math.random() * 0.28,
  }));
  const tick = () => {
    ctx.clearRect(0, 0, w, h);
    for (const p of pts) {
      p.x += p.vx;
      p.y += p.vy;
      if (p.y < -8) { p.y = h + 8; p.x = Math.random() * w; }
      ctx.fillStyle = `rgba(255,107,74,${p.a})`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
    requestAnimationFrame(tick);
  };
  tick();
}

el.form.addEventListener('submit', (e) => {
  e.preventDefault();
  sendMessage(el.prompt.value);
});
el.prompt.addEventListener('input', growInput);
el.prompt.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendMessage(el.prompt.value);
  }
});
el.temp.addEventListener('input', () => {
  el.tempVal.textContent = Number(el.temp.value).toFixed(1);
});
el.recheck.addEventListener('click', checkStatusAndModels);
el.keySave.addEventListener('click', () => {
  const k = el.keyInput.value.trim();
  if (!k) { el.keyMsg.textContent = 'Paste your gsk_... key first.'; return; }
  setStoredKey(k);
  el.keyInput.value = '';
  checkStatusAndModels();
});
el.keyInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); el.keySave.click(); }
});
el.newChat.addEventListener('click', () => {
  controller?.abort();
  history = [];
  el.messages.innerHTML = '';
  el.messages.append(el.welcome);
  el.welcome.hidden = false;
  el.prompt.focus();
});
el.themeBtn.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  el.themeBtn.textContent = next === 'dark' ? 'Light' : 'Dark';
});
document.querySelectorAll('.chip-q').forEach((btn) => {
  btn.addEventListener('click', () => {
    el.prompt.value = btn.textContent;
    growInput();
    el.prompt.focus();
  });
});
el.messages.addEventListener('click', (e) => {
  const t = e.target;
  if (t.classList.contains('copy-msg')) copyText(t.closest('.msg').dataset.raw || '', t);
  else if (t.classList.contains('code-copy')) copyText(t.closest('.code-block').querySelector('code').textContent, t);
});

checkStatusAndModels();
startParticles();
el.prompt.focus();
