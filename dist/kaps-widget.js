/*!
 * KAPS Assistant Embeddable Widget — standalone production bundle
 * KAPS Spares Solutions Ltd (https://kapssparessolution.co.zm) — "Spares That Drive You"
 *
 * Embed on any page before </body>:
 *   <script id="kaps-assistant-widget" src="/assistant/kaps-widget.js" data-api="https://assistant.kapssparessolution.co.zm" defer></script>
 *
 * Optional attributes:
 *   data-kaps          Alternative identifier attribute for script detection
 *   data-open="true"   Automatically open the chat panel on initial load
 *
 * Public JS API:
 *   window.KAPSAssistant.open()
 *   window.KAPSAssistant.close()
 *   window.KAPSAssistant.send(text)
 *
 * Renders entirely inside an isolated Shadow DOM with all CSS bundled.
 */
(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // 1. Prevent double-loading if the script is included twice
  // ---------------------------------------------------------------------------
  if (window.KAPSAssistant && window.KAPSAssistant.__loaded) return;
  if (typeof document !== 'undefined' && (document.getElementById('kaps-assistant') || document.querySelector('[data-kaps-assistant]'))) {
    return;
  }

  // ---------------------------------------------------------------------------
  // 2. Detect script tag & read configuration (no hardcoded localhost URLs)
  // ---------------------------------------------------------------------------
  var script =
    document.currentScript ||
    document.getElementById('kaps-assistant-widget') ||
    document.querySelector('script[data-kaps], script[data-kaps-widget], script[data-api][src*="kaps-widget"]');

  var rawApi = script ? (script.getAttribute('data-api') || '').trim() : '';
  var API_BASE = rawApi.replace(/\/+$/, '');
  var OPEN_ON_LOAD = !!script && script.getAttribute('data-open') === 'true';

  if (!API_BASE) {
    console.warn(
      '[KAPS Assistant] Missing required "data-api" attribute on the widget <script> tag ' +
        '(e.g. <script id="kaps-assistant-widget" src="/assistant/kaps-widget.js" data-api="https://assistant.kapssparessolution.co.zm" defer></script>). ' +
        'Chat requests cannot be sent until data-api is configured.'
    );
  }

  // ---------------------------------------------------------------------------
  // 3. Bundled constants & assistant messages
  // ---------------------------------------------------------------------------
  var OPENING_MESSAGE =
    "Hi, I'm the KAPS Assistant. I can help you find spare parts or services, show you around the website, connect you with your nearest branch, or give you directions. What do you need today?";

  var FALLBACK_REPLY =
    "Sorry, I'm having trouble right now. Please call +260 969 506 046 or use the form at https://kapssparessolution.co.zm/contact.php#request";

  var CHIPS = [
    'I need a spare part',
    'Book a service',
    'Find my nearest branch',
    'Directions to a branch',
  ];

  var STORE_KEY = 'kaps-assistant:v1';
  var MAX_STORED = 30;
  // If the SSE stream does not deliver any data within this window, retry with non-streaming JSON.
  var STREAM_FIRST_DATA_TIMEOUT_MS = 9000;

  var SR = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  var synth = 'speechSynthesis' in window && window.SpeechSynthesisUtterance ? window.speechSynthesis : null;

  // ---------------------------------------------------------------------------
  // 4. State management (sessionStorage)
  // ---------------------------------------------------------------------------
  var state = {
    messages: [],      // [{ role: 'user'|'assistant', content }]
    open: false,
    speakReplies: false,
    busy: false,
    controller: null,  // AbortController of the in-flight request
    voice: false,      // hands-free voice conversation active
    phase: 'idle',     // idle | listening | thinking | speaking
    recognition: null,
    speakToken: 0,
  };

  function loadState() {
    try {
      var saved = JSON.parse(sessionStorage.getItem(STORE_KEY) || 'null');
      if (saved && Array.isArray(saved.messages)) {
        state.messages = saved.messages
          .filter(function (m) {
            return m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string';
          })
          .slice(-MAX_STORED);
        state.open = !!saved.open;
        state.speakReplies = !!saved.speakReplies;
      }
    } catch (e) { /* storage unavailable or corrupt */ }
  }

  function saveState() {
    try {
      state.messages = state.messages.slice(-MAX_STORED);
      sessionStorage.setItem(
        STORE_KEY,
        JSON.stringify({ messages: state.messages, open: state.open, speakReplies: state.speakReplies })
      );
    } catch (e) { /* ignore quota / privacy mode */ }
  }

  // ---------------------------------------------------------------------------
  // 5. Shadow DOM CSS & HTML template
  // ---------------------------------------------------------------------------
  var CSS = [
    ':host{all:initial;}',
    '*,*::before,*::after{box-sizing:border-box;}',
    '.root{--red:#c8102e;--red-dark:#9e0c24;--red-soft:#fdecef;--black:#111;--ink:#1d1d1f;--muted:#6b6b70;--line:#ececee;--bg:#f6f6f7;',
    'font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;font-size:15px;line-height:1.45;color:var(--ink);',
    '-webkit-font-smoothing:antialiased;-webkit-tap-highlight-color:transparent;}',
    'button{font:inherit;color:inherit;cursor:pointer;border:0;background:none;padding:0;}',
    'svg{display:block;}',

    /* Floating Launcher Bubble */
    '.launcher{position:fixed;right:20px;bottom:20px;z-index:2147483000;width:62px;height:62px;border-radius:50%;',
    'background:linear-gradient(145deg,#e0193b,var(--red) 55%,var(--red-dark));color:#fff;display:grid;place-items:center;',
    'box-shadow:0 10px 28px rgba(200,16,46,.42),0 2px 6px rgba(0,0,0,.18);transition:transform .25s cubic-bezier(.2,.9,.3,1.3),box-shadow .25s;}',
    '.launcher:hover{transform:translateY(-2px) scale(1.05);box-shadow:0 14px 34px rgba(200,16,46,.5),0 3px 8px rgba(0,0,0,.2);}',
    '.launcher:active{transform:scale(.96);}',
    '.launcher:focus-visible{outline:3px solid #111;outline-offset:3px;}',
    '.launcher::after{content:"";position:absolute;inset:0;border-radius:50%;border:2px solid var(--red);animation:ring 2.8s ease-out infinite;}',
    '.launcher .ic{transition:transform .3s,opacity .2s;position:absolute;}',
    '.launcher .ic-close{opacity:0;transform:rotate(-90deg) scale(.6);}',
    '.root.is-open .launcher::after{display:none;}',
    '.root.is-open .launcher .ic-chat{opacity:0;transform:rotate(90deg) scale(.6);}',
    '.root.is-open .launcher .ic-close{opacity:1;transform:none;}',
    '@keyframes ring{0%{transform:scale(1);opacity:.55}70%,100%{transform:scale(1.45);opacity:0}}',

    /* Chat Panel */
    '.panel{position:fixed;right:20px;bottom:96px;z-index:2147483001;width:370px;height:560px;max-height:calc(100vh - 116px);',
    'background:#fff;border-radius:18px;overflow:hidden;display:flex;flex-direction:column;',
    'box-shadow:0 24px 60px rgba(17,17,17,.28),0 4px 14px rgba(17,17,17,.12);border:1px solid rgba(0,0,0,.06);',
    'transform-origin:bottom right;opacity:0;transform:translateY(16px) scale(.96);pointer-events:none;visibility:hidden;',
    'transition:opacity .22s ease,transform .26s cubic-bezier(.2,.9,.3,1.1),visibility 0s linear .26s;}',
    '.root.is-open .panel{opacity:1;transform:none;pointer-events:auto;visibility:visible;transition:opacity .22s ease,transform .26s cubic-bezier(.2,.9,.3,1.1),visibility 0s;}',

    /* Header */
    '.head{display:flex;align-items:center;gap:10px;padding:12px 10px 12px 14px;color:#fff;',
    'background:linear-gradient(135deg,#1a1a1a 0%,var(--black) 55%,#2a0a10 100%);position:relative;flex:none;}',
    '.head::after{content:"";position:absolute;left:0;right:0;bottom:0;height:3px;background:linear-gradient(90deg,var(--red),#ff4d6a,var(--red));}',
    '.avatar{width:40px;height:40px;border-radius:50%;background:var(--red);display:grid;place-items:center;flex:none;',
    'font-weight:800;font-size:11.5px;letter-spacing:.06em;color:#fff;box-shadow:0 0 0 2px rgba(255,255,255,.14);position:relative;}',
    '.avatar::after{content:"";position:absolute;right:0;bottom:1px;width:10px;height:10px;border-radius:50%;background:#2ecc71;border:2px solid #111;}',
    '.titles{flex:1;min-width:0;}',
    '.title{font-weight:700;font-size:15.5px;line-height:1.2;margin:0;}',
    '.subtitle{font-size:12px;color:rgba(255,255,255,.66);margin:1px 0 0;font-style:italic;letter-spacing:.01em;}',
    '.hbtn{width:36px;height:36px;border-radius:10px;display:grid;place-items:center;color:rgba(255,255,255,.82);transition:background .15s,color .15s;flex:none;}',
    '.hbtn:hover{background:rgba(255,255,255,.1);color:#fff;}',
    '.hbtn:focus-visible{outline:2px solid #fff;outline-offset:-2px;}',
    '.hbtn[aria-pressed="true"]{color:#fff;background:var(--red);}',
    '.hbtn .ic-off{display:block}.hbtn .ic-on{display:none}',
    '.hbtn[aria-pressed="true"] .ic-off{display:none}.hbtn[aria-pressed="true"] .ic-on{display:block}',

    /* Message Log */
    '.log{flex:1;overflow-y:auto;padding:16px 14px 8px;background:var(--bg);scroll-behavior:smooth;overscroll-behavior:contain;}',
    '.log::-webkit-scrollbar{width:6px}.log::-webkit-scrollbar-thumb{background:#d4d4d8;border-radius:3px}',
    '.row{display:flex;margin:0 0 10px;animation:pop .22s ease-out;}',
    '.row.user{justify-content:flex-end;}',
    '.bubble{max-width:86%;padding:9px 13px;border-radius:16px;white-space:pre-wrap;word-wrap:break-word;overflow-wrap:anywhere;font-size:14.5px;}',
    '.row.bot .bubble{background:#fff;color:var(--ink);border-bottom-left-radius:5px;box-shadow:0 1px 2px rgba(0,0,0,.06);border:1px solid var(--line);}',
    '.row.user .bubble{background:linear-gradient(135deg,#d81636,var(--red));color:#fff;border-bottom-right-radius:5px;box-shadow:0 2px 6px rgba(200,16,46,.25);}',
    '.bubble a{color:var(--red);font-weight:600;text-decoration:underline;text-underline-offset:2px;word-break:break-all;}',
    '.bubble a.map{display:inline-block;word-break:normal;text-decoration:none;background:var(--red-soft);padding:3px 9px;border-radius:999px;margin:2px 0;}',
    '.bubble a.map:hover{background:#fbd5dc;}',
    '.bubble a.tel{word-break:normal;white-space:nowrap;}',
    '.row.user .bubble a{color:#fff;}',
    '.bubble strong{font-weight:700;}',
    '.note{font-size:12.5px;color:var(--muted);text-align:center;margin:4px 8px 10px;}',
    '@keyframes pop{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}',

    /* Typing Indicator */
    '.typing{display:inline-flex;gap:4px;padding:13px 14px;}',
    '.typing i{width:7px;height:7px;border-radius:50%;background:#b5b5bb;animation:blink 1.2s infinite ease-in-out;}',
    '.typing i:nth-child(2){animation-delay:.15s}.typing i:nth-child(3){animation-delay:.3s}',
    '@keyframes blink{0%,60%,100%{transform:translateY(0);opacity:.5}30%{transform:translateY(-4px);opacity:1}}',

    /* Quick-Reply Chips */
    '.chips{display:flex;flex-wrap:wrap;gap:7px;padding:2px 0 8px;}',
    '.chip{background:#fff;border:1.5px solid var(--red);color:var(--red);border-radius:999px;padding:7px 12px;font-size:13.5px;font-weight:600;',
    'transition:background .15s,color .15s,transform .15s;}',
    '.chip:hover{background:var(--red);color:#fff;transform:translateY(-1px);}',
    '.chip:focus-visible{outline:2px solid var(--black);outline-offset:2px;}',

    /* Status Bar */
    '.status{flex:none;font-size:12.5px;color:var(--red);font-weight:600;padding:0 14px;max-height:0;overflow:hidden;background:#fff;transition:max-height .2s,padding .2s;display:flex;align-items:center;gap:7px;}',
    '.status.show{max-height:48px;padding:8px 14px 0;}',
    '.status .dot{width:8px;height:8px;border-radius:50%;background:var(--red);flex:none;animation:blink 1s infinite;}',
    '.status.info{color:var(--muted);}.status.info .dot{background:var(--muted);animation:none;}',

    /* Composer */
    '.composer{flex:none;display:flex;align-items:flex-end;gap:6px;padding:10px 10px 8px;background:#fff;border-top:1px solid var(--line);}',
    '.input{flex:1;min-width:0;resize:none;border:1.5px solid #e2e2e6;border-radius:14px;padding:9px 12px;font:inherit;font-size:16px;line-height:1.35;',
    'color:var(--ink);background:#fafafa;max-height:120px;min-height:42px;outline:none;transition:border-color .15s,background .15s;}',
    '.input:focus{border-color:var(--red);background:#fff;}',
    '.input::placeholder{color:#9a9aa0;}',
    '.cbtn{width:42px;height:42px;border-radius:50%;display:grid;place-items:center;flex:none;transition:background .15s,transform .15s,color .15s;}',
    '.cbtn:focus-visible{outline:2px solid var(--black);outline-offset:2px;}',
    '.mic{color:#4a4a50;background:#f0f0f2;}',
    '.mic:hover{background:#e6e6e9;}',
    '.mic.listening{background:var(--red);color:#fff;animation:pulse 1.3s infinite;}',
    '.mic.speaking{background:var(--black);color:#fff;}',
    '.mic.thinking{background:#f0f0f2;color:var(--red);}',
    '@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(200,16,46,.55)}70%{box-shadow:0 0 0 12px rgba(200,16,46,0)}100%{box-shadow:0 0 0 0 rgba(200,16,46,0)}}',
    '.send{background:var(--red);color:#fff;}',
    '.send:hover:not(:disabled){background:var(--red-dark);transform:scale(1.05);}',
    '.send:disabled{background:#e4e4e7;color:#a1a1aa;cursor:default;}',
    '.foot{flex:none;font-size:11px;color:#8a8a90;text-align:center;padding:0 12px 9px;background:#fff;}',
    '[hidden]{display:none !important;}',

    /* Responsive Mobile (<480px): Full-Screen Panel */
    '@media (max-width:480px){',
    '.panel{inset:0;width:100%;height:100%;height:100dvh;max-height:none;border-radius:0;border:0;transform-origin:bottom center;}',
    '.root.is-open .launcher{display:none;}',
    '.launcher{right:16px;bottom:16px;width:58px;height:58px;}',
    '.head{padding-top:max(12px,env(safe-area-inset-top));}',
    '.foot{padding-bottom:max(9px,env(safe-area-inset-bottom));}',
    '.bubble{max-width:90%;}',
    '}',
    '@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none !important;transition:none !important;}}',
  ].join('');

  var ICONS = {
    chat: '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8.5 8.5 0 0 1-12.6 7.4L3 21l1.6-5.1A8.5 8.5 0 1 1 21 12z"/><path d="M8.5 11h.01M12 11h.01M15.5 11h.01" stroke-width="2.6"/></svg>',
    close: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
    down: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
    spkOff: '<svg class="ic-off" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="m23 9-6 6M17 9l6 6"/></svg>',
    spkOn: '<svg class="ic-on" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/></svg>',
    reset: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
    mic: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5M8 22h8"/></svg>',
    send: '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4 20-7z"/></svg>',
  };

  var HTML =
    '<div class="root" part="root">' +
    '<div class="panel" id="kaps-panel" role="dialog" aria-modal="false" aria-labelledby="kaps-title">' +
    '<header class="head">' +
    '<div class="avatar" aria-hidden="true">KAPS</div>' +
    '<div class="titles"><p class="title" id="kaps-title">KAPS Assistant</p><p class="subtitle">Spares That Drive You</p></div>' +
    '<button class="hbtn" id="kaps-speak" type="button" aria-pressed="false" aria-label="Read replies aloud" title="Read replies aloud">' + ICONS.spkOff + ICONS.spkOn + '</button>' +
    '<button class="hbtn" id="kaps-reset" type="button" aria-label="Start a new conversation" title="New conversation">' + ICONS.reset + '</button>' +
    '<button class="hbtn" id="kaps-close" type="button" aria-label="Close chat" title="Close">' + ICONS.close + '</button>' +
    '</header>' +
    '<div class="log" id="kaps-log" role="log" aria-live="polite" aria-relevant="additions text"></div>' +
    '<div class="status" id="kaps-status" aria-live="polite"><span class="dot"></span><span class="txt"></span></div>' +
    '<form class="composer" id="kaps-form" autocomplete="off">' +
    '<textarea class="input" id="kaps-input" rows="1" placeholder="Type your message…" aria-label="Type your message" enterkeyhint="send" maxlength="2000"></textarea>' +
    '<button class="cbtn mic" id="kaps-mic" type="button" aria-label="Start voice conversation" title="Talk to KAPS">' + ICONS.mic + '</button>' +
    '<button class="cbtn send" id="kaps-send" type="submit" aria-label="Send message" disabled>' + ICONS.send + '</button>' +
    '</form>' +
    '<div class="foot">AI assistant. Prices and stock are confirmed by KAPS staff.</div>' +
    '</div>' +
    '<button class="launcher" id="kaps-launcher" type="button" aria-label="Open KAPS Assistant chat" aria-expanded="false" aria-controls="kaps-panel">' +
    '<span class="ic ic-chat">' + ICONS.chat + '</span><span class="ic ic-close">' + ICONS.down + '</span>' +
    '</button>' +
    '</div>';

  // ---------------------------------------------------------------------------
  // 6. Text formatting (escape HTML, linkify URLs / Google Maps / phones, bold)
  // ---------------------------------------------------------------------------
  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  var URL_RE = /https?:\/\/[^\s<>"'`]+/g;
  var MAPS_RE = /^https?:\/\/(?:(?:www\.)?google\.[a-z.]+\/maps|maps\.google\.[a-z.]+|maps\.app\.goo\.gl|goo\.gl\/maps)/i;
  var PHONE_RE = /\+260(?:[\s\u00a0-]?\d){9}/g;

  function formatText(text) {
    // Flatten any markdown links the model might produce: [label](url) -> url
    text = text.replace(/\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)/g, function (m, label, url) {
      return label.trim() === url ? url : label + ' ' + url;
    });
    text = text.replace(/^[ \t]*[-*•][ \t]+/gm, '• ').replace(/^#{1,6}[ \t]+/gm, '');

    var out = '';
    var last = 0;
    URL_RE.lastIndex = 0;
    var m;
    while ((m = URL_RE.exec(text))) {
      var url = m[0];
      // Trim trailing punctuation that is probably not part of the URL.
      var trail = '';
      while (/[.,;:!?)\]*_]$/.test(url)) {
        if (url.slice(-1) === ')' && (url.match(/\(/g) || []).length >= (url.match(/\)/g) || []).length) break;
        trail = url.slice(-1) + trail;
        url = url.slice(0, -1);
      }
      out += formatPlain(text.slice(last, m.index));
      out += linkHtml(url);
      last = m.index + m[0].length - trail.length;
      URL_RE.lastIndex = last;
    }
    out += formatPlain(text.slice(last));
    return out;
  }

  function linkHtml(url) {
    var safe = escapeHtml(url);
    if (MAPS_RE.test(url)) {
      return '<a class="map" href="' + safe + '" target="_blank" rel="noopener noreferrer" title="' + safe + '">📍 Open in Google Maps</a>';
    }
    return '<a href="' + safe + '" target="_blank" rel="noopener noreferrer">' + safe + '</a>';
  }

  function formatPlain(s) {
    if (!s) return '';
    var h = escapeHtml(s);
    h = h.replace(/\*\*([^*\n][\s\S]*?)\*\*/g, '<strong>$1</strong>');
    h = h.replace(/__([^_\n][^_]*?)__/g, '<strong>$1</strong>');
    h = h.replace(PHONE_RE, function (num) {
      return '<a class="tel" href="tel:' + num.replace(/[^\d+]/g, '') + '">' + num + '</a>';
    });
    return h;
  }

  // ---------------------------------------------------------------------------
  // 7. Build Shadow DOM & bind events
  // ---------------------------------------------------------------------------
  var host, shadow, el = {};

  function build() {
    host = document.createElement('div');
    host.id = 'kaps-assistant';
    host.setAttribute('data-kaps-assistant', '');
    shadow = host.attachShadow({ mode: 'open' });
    var style = document.createElement('style');
    style.textContent = CSS;
    shadow.appendChild(style);
    var wrap = document.createElement('div');
    wrap.innerHTML = HTML;
    shadow.appendChild(wrap.firstChild);
    document.body.appendChild(host);

    var $ = function (id) { return shadow.getElementById(id); };
    el.root = shadow.querySelector('.root');
    el.panel = $('kaps-panel');
    el.launcher = $('kaps-launcher');
    el.log = $('kaps-log');
    el.status = $('kaps-status');
    el.statusTxt = el.status.querySelector('.txt');
    el.form = $('kaps-form');
    el.input = $('kaps-input');
    el.mic = $('kaps-mic');
    el.send = $('kaps-send');
    el.speak = $('kaps-speak');
    el.reset = $('kaps-reset');
    el.close = $('kaps-close');

    if (!SR) el.mic.hidden = true;
    if (!synth) el.speak.hidden = true;
    el.speak.setAttribute('aria-pressed', String(state.speakReplies && !!synth));

    el.launcher.addEventListener('click', function () { state.open ? close() : open(); });
    el.close.addEventListener('click', close);
    el.reset.addEventListener('click', resetConversation);
    el.speak.addEventListener('click', toggleSpeak);
    el.mic.addEventListener('click', onMicClick);
    el.form.addEventListener('submit', function (e) {
      e.preventDefault();
      submitTyped();
    });
    el.input.addEventListener('input', function () {
      autoGrow();
      updateSendButton();
    });
    el.input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submitTyped();
      }
    });
    el.panel.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    });

    renderAll();
  }

  function autoGrow() {
    el.input.style.height = 'auto';
    el.input.style.height = Math.min(el.input.scrollHeight + 3, 120) + 'px';
  }

  function updateSendButton() {
    el.send.disabled = state.busy || !el.input.value.trim();
  }

  function scrollToBottom() {
    el.log.scrollTop = el.log.scrollHeight;
  }

  function addRow(role, text) {
    var row = document.createElement('div');
    row.className = 'row ' + (role === 'user' ? 'user' : 'bot');
    var bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.innerHTML = formatText(text);
    row.appendChild(bubble);
    el.log.appendChild(row);
    scrollToBottom();
    return bubble;
  }

  function addNote(text) {
    var p = document.createElement('p');
    p.className = 'note';
    p.textContent = text;
    el.log.appendChild(p);
    scrollToBottom();
  }

  function renderChips() {
    var old = el.log.querySelector('.chips');
    if (old) old.remove();
    if (state.messages.length) return;
    var box = document.createElement('div');
    box.className = 'chips';
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', 'Suggested questions');
    CHIPS.forEach(function (label) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = label;
      b.addEventListener('click', function () { sendMessage(label, 'text'); });
      box.appendChild(b);
    });
    el.log.appendChild(box);
  }

  function renderAll() {
    el.log.innerHTML = '';
    addRow('assistant', OPENING_MESSAGE);
    state.messages.forEach(function (m) { addRow(m.role, m.content); });
    renderChips();
    scrollToBottom();
  }

  function setStatus(text, kind) {
    if (!text) {
      el.status.classList.remove('show');
      el.statusTxt.textContent = '';
      return;
    }
    el.statusTxt.textContent = text;
    el.status.classList.toggle('info', kind === 'info');
    el.status.classList.add('show');
  }

  // ---------------------------------------------------------------------------
  // 8. Open / close / reset controls
  // ---------------------------------------------------------------------------
  function open() {
    if (!host) return;
    state.open = true;
    el.root.classList.add('is-open');
    el.launcher.setAttribute('aria-expanded', 'true');
    el.launcher.setAttribute('aria-label', 'Close KAPS Assistant chat');
    saveState();
    scrollToBottom();
    // Don't pop the keyboard open on phones automatically.
    if (!window.matchMedia('(max-width: 480px)').matches) {
      setTimeout(function () { el.input.focus({ preventScroll: true }); }, 120);
    }
  }

  function close() {
    if (!host) return;
    stopVoice();
    stopSpeaking();
    state.open = false;
    el.root.classList.remove('is-open');
    el.launcher.setAttribute('aria-expanded', 'false');
    el.launcher.setAttribute('aria-label', 'Open KAPS Assistant chat');
    saveState();
    el.launcher.focus({ preventScroll: true });
  }

  function resetConversation() {
    if (state.controller) state.controller.abort();
    stopVoice();
    stopSpeaking();
    state.messages = [];
    state.busy = false;
    saveState();
    el.input.value = '';
    autoGrow();
    updateSendButton();
    setStatus('');
    renderAll();
  }

  // ---------------------------------------------------------------------------
  // 9. Chat request (SSE streaming + automatic non-streaming JSON fallback)
  // ---------------------------------------------------------------------------
  function submitTyped() {
    var text = el.input.value.trim();
    if (!text || state.busy) return;
    if (state.voice) stopVoice();
    sendMessage(text, 'text');
  }

  function sendMessage(text, mode) {
    text = String(text || '').trim().slice(0, 2000);
    if (!text || state.busy) return;
    if (!state.open) open();

    stopSpeaking();
    state.messages.push({ role: 'user', content: text });
    saveState();
    renderChips();
    addRow('user', text);
    el.input.value = '';
    autoGrow();

    streamReply(mode === 'voice' ? 'voice' : 'text');
  }

  function streamReply(mode) {
    state.busy = true;
    updateSendButton();
    if (state.voice) setPhase('thinking');

    var row = document.createElement('div');
    row.className = 'row bot';
    var bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.innerHTML = '<span class="typing" aria-label="KAPS Assistant is typing"><i></i><i></i><i></i></span>';
    bubble.style.padding = '0';
    row.appendChild(bubble);
    el.log.appendChild(row);
    scrollToBottom();

    var reply = '';
    var started = false;
    function render() {
      if (!started) {
        started = true;
        bubble.style.padding = '';
      }
      var nearBottom = el.log.scrollHeight - el.log.scrollTop - el.log.clientHeight < 80;
      bubble.innerHTML = formatText(reply);
      if (nearBottom) scrollToBottom();
    }

    if (!API_BASE) {
      console.warn('[KAPS Assistant] Cannot send message: data-api attribute is not configured.');
      state.busy = false;
      updateSendButton();
      reply = FALLBACK_REPLY;
      render();
      state.messages.push({ role: 'assistant', content: reply });
      saveState();
      return;
    }

    var controller = new AbortController();
    state.controller = controller;
    var payloadMessages = state.messages.slice(-MAX_STORED);

    // Non-streaming JSON fallback if SSE fails or stalls before delivering data
    function fetchNonStreamingFallback() {
      if (controller.signal.aborted) return Promise.resolve({ aborted: true });
      return fetch(API_BASE + '/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ messages: payloadMessages, mode: mode, stream: false }),
        signal: controller.signal,
      })
        .then(function (res) {
          return res.json().catch(function () { return {}; }).then(function (data) {
            if (!res.ok) {
              reply = res.status === 429 && data && data.error ? data.error : FALLBACK_REPLY;
              render();
              return { error: true };
            }
            var text = (data && (data.reply || data.text)) || '';
            if (text) {
              reply = text;
              render();
              return {};
            }
            reply = FALLBACK_REPLY;
            render();
            return { error: true };
          });
        })
        .catch(function (err) {
          if (err && err.name === 'AbortError') return { aborted: true };
          reply = FALLBACK_REPLY;
          render();
          return { error: true };
        });
    }

    // Stream attempt with first-data watchdog timer
    var streamAbort = new AbortController();
    var onParentAbort = function () { streamAbort.abort(); };
    controller.signal.addEventListener('abort', onParentAbort);

    var gotFirstData = false;
    var timedOutWaitingForStream = false;
    var firstDataTimer = setTimeout(function () {
      if (!gotFirstData) {
        timedOutWaitingForStream = true;
        streamAbort.abort();
      }
    }, STREAM_FIRST_DATA_TIMEOUT_MS);

    function markFirstData() {
      if (!gotFirstData) {
        gotFirstData = true;
        clearTimeout(firstDataTimer);
      }
    }

    fetch(API_BASE + '/api/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({ messages: payloadMessages, mode: mode, stream: true }),
      signal: streamAbort.signal,
    })
      .then(function (res) {
        if (!res.ok) {
          clearTimeout(firstDataTimer);
          return res.json().catch(function () { return {}; }).then(function (data) {
            // If rate-limited (429) or client error (400/403/413), show directly without retrying
            if (res.status === 429 || (res.status >= 400 && res.status < 500)) {
              reply = res.status === 429 && data && data.error ? data.error : FALLBACK_REPLY;
              render();
              return { error: true };
            }
            // Server error on SSE endpoint: try non-streaming JSON fallback
            return fetchNonStreamingFallback();
          });
        }

        var ctype = (res.headers.get('content-type') || '').toLowerCase();
        if (ctype.indexOf('application/json') !== -1) {
          markFirstData();
          return res.json().catch(function () { return {}; }).then(function (data) {
            var text = (data && (data.reply || data.text)) || '';
            if (text) {
              reply = text;
              render();
              return {};
            }
            return fetchNonStreamingFallback();
          });
        }

        return readSSE(res, function (event, data) {
          markFirstData();
          if (event === 'delta' && data && typeof data.text === 'string') {
            reply += data.text;
            render();
          } else if (event === 'replace' && data && typeof data.text === 'string') {
            reply = data.text;
            render();
          }
        }).then(function (sseRes) {
          clearTimeout(firstDataTimer);
          if (!reply.trim() && !controller.signal.aborted) {
            return fetchNonStreamingFallback();
          }
          return sseRes;
        });
      })
      .catch(function (err) {
        clearTimeout(firstDataTimer);
        if (controller.signal.aborted) return { aborted: true };
        // Stream failed or timed out waiting for data -> retry with non-streaming JSON
        if (timedOutWaitingForStream || !reply.trim()) {
          return fetchNonStreamingFallback();
        }
        return {};
      })
      .then(function (result) {
        controller.signal.removeEventListener('abort', onParentAbort);
        if (state.controller !== controller) return; // conversation was reset
        state.controller = null;
        state.busy = false;
        updateSendButton();

        if (result && result.aborted) {
          row.remove();
          return;
        }
        if (!reply.trim()) {
          reply = FALLBACK_REPLY;
          render();
        }
        // Rate-limit notices are not stored in the conversation history.
        if (!(result && result.error && reply !== FALLBACK_REPLY)) {
          state.messages.push({ role: 'assistant', content: reply });
          saveState();
        }

        if (state.voice) {
          speak(reply, function () {
            if (state.voice && state.open) startListening();
          });
        } else if (state.speakReplies) {
          speak(reply);
        }
      });
  }

  function readSSE(res, onEvent) {
    if (!res.body || !res.body.getReader) {
      return res.text().then(function (t) { parseSSEChunk(t + '\n\n', onEvent); return {}; });
    }
    var reader = res.body.getReader();
    var decoder = new TextDecoder();
    var buffer = '';
    function pump() {
      return reader.read().then(function (r) {
        if (r.done) {
          if (buffer.trim()) parseSSEChunk(buffer + '\n\n', onEvent);
          return {};
        }
        buffer += decoder.decode(r.value, { stream: true });
        buffer = buffer.replace(/\r\n/g, '\n');
        var idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          parseSSEChunk(buffer.slice(0, idx + 2), onEvent);
          buffer = buffer.slice(idx + 2);
        }
        return pump();
      });
    }
    return pump();
  }

  function parseSSEChunk(block, onEvent) {
    block.split('\n\n').forEach(function (evt) {
      if (!evt.trim()) return;
      var name = 'message';
      var data = '';
      evt.split('\n').forEach(function (line) {
        if (!line || line.charAt(0) === ':') return; // ignore SSE keep-alive comments
        if (line.indexOf('event:') === 0) name = line.slice(6).trim();
        else if (line.indexOf('data:') === 0) data += line.slice(5).replace(/^ /, '');
      });
      if (!data) return;
      try { onEvent(name, JSON.parse(data)); } catch (e) { /* ignore malformed */ }
    });
  }

  // ---------------------------------------------------------------------------
  // 10. Voice: Text-to-Speech (SpeechSynthesis)
  // ---------------------------------------------------------------------------
  function pageLang() {
    return (document.documentElement.lang || navigator.language || 'en').trim() || 'en';
  }

  function recognitionLang() {
    var lang = pageLang();
    return /^en\b/i.test(lang) ? 'en-ZA' : lang;
  }

  function pickVoice() {
    if (!synth) return null;
    var voices = synth.getVoices() || [];
    if (!voices.length) return null;
    var lang = pageLang().toLowerCase();
    var base = lang.split('-')[0];
    var norm = function (v) { return (v.lang || '').replace('_', '-').toLowerCase(); };
    var order = base === 'en'
      ? ['en-za', 'en-gb', lang, 'en']
      : [lang, base, 'en-za', 'en-gb', 'en'];
    for (var i = 0; i < order.length; i++) {
      var want = order[i];
      var matches = voices.filter(function (v) {
        var l = norm(v);
        return want.indexOf('-') > 0 ? l === want : l.split('-')[0] === want;
      });
      if (matches.length) {
        matches.sort(function (a, b) {
          var s = function (v) { return /natural|neural|online|google/i.test(v.name) ? 0 : v.localService ? 1 : 2; };
          return s(a) - s(b);
        });
        return matches[0];
      }
    }
    return null;
  }

  function cleanForSpeech(text) {
    return text
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/www\.\S+/g, '')
      .replace(/\bKAPS\b/gi, 'Caps')
      .replace(/[*_`#>~|]+/g, '')
      .replace(/^[ \t]*[-•][ \t]+/gm, '')
      .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
      .replace(/\(\s*\)/g, '')
      .replace(/[ \t]*:[ \t]*$/gm, '.')
      .replace(/\n{2,}/g, '\n')
      .replace(/\s*\n\s*/g, '. ')
      .replace(/([.!?])(\s*\.)+/g, '$1')
      .replace(/\s{2,}/g, ' ')
      .replace(/\s+([.,!?])/g, '$1')
      .trim();
  }

  function splitForSpeech(text) {
    var parts = text.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) || [text];
    var chunks = [];
    var cur = '';
    parts.forEach(function (p) {
      if ((cur + p).length > 220 && cur) {
        chunks.push(cur.trim());
        cur = '';
      }
      cur += p;
    });
    if (cur.trim()) chunks.push(cur.trim());
    return chunks;
  }

  function speak(text, onDone) {
    onDone = onDone || function () {};
    if (!synth) return onDone();
    var clean = cleanForSpeech(text);
    if (!clean) return onDone();

    synth.cancel();
    if (state.speakToken % 2 === 1) state.speakToken++;
    var token = ++state.speakToken;
    var chunks = splitForSpeech(clean);
    var voice = pickVoice();
    var i = 0;
    if (state.voice) setPhase('speaking');
    else setStatus('Reading reply aloud…', 'info');

    function finish() {
      if (token !== state.speakToken) return;
      state.speakToken++;
      if (!state.voice) setStatus('');
      onDone();
    }
    function next() {
      if (token !== state.speakToken) return;
      if (i >= chunks.length) return finish();
      var u = new SpeechSynthesisUtterance(chunks[i++]);
      if (voice) {
        u.voice = voice;
        u.lang = voice.lang;
      } else {
        u.lang = /^en\b/i.test(pageLang()) ? 'en-GB' : pageLang();
      }
      u.rate = 1;
      u.pitch = 1;
      u.onend = next;
      u.onerror = function (e) {
        if (e && (e.error === 'interrupted' || e.error === 'canceled')) return;
        next();
      };
      synth.speak(u);
      if (synth.paused) synth.resume();
    }
    next();
  }

  function isSpeaking() {
    return !!synth && state.speakToken % 2 === 1 && (synth.speaking || synth.pending);
  }

  function stopSpeaking() {
    if (!synth) return;
    if (state.speakToken % 2 === 1) state.speakToken++;
    synth.cancel();
    if (!state.voice) setStatus('');
  }

  function unlockSpeech() {
    if (!synth || unlockSpeech.done) return;
    unlockSpeech.done = true;
    try {
      var u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      synth.speak(u);
    } catch (e) { /* ignore */ }
  }

  function toggleSpeak() {
    state.speakReplies = !state.speakReplies;
    el.speak.setAttribute('aria-pressed', String(state.speakReplies));
    el.speak.setAttribute('title', state.speakReplies ? 'Stop reading replies aloud' : 'Read replies aloud');
    if (state.speakReplies) unlockSpeech();
    else if (!state.voice) stopSpeaking();
    saveState();
  }

  if (synth) {
    synth.getVoices();
    if (typeof synth.addEventListener === 'function') synth.addEventListener('voiceschanged', function () {});
  }

  // ---------------------------------------------------------------------------
  // 11. Voice: Hands-free speech-to-text conversation loop (SpeechRecognition)
  // ---------------------------------------------------------------------------
  function setPhase(phase) {
    state.phase = phase;
    el.mic.classList.remove('listening', 'speaking', 'thinking');
    if (phase !== 'idle') el.mic.classList.add(phase);
    var labels = {
      idle: 'Start voice conversation',
      listening: 'Stop voice conversation',
      thinking: 'Stop voice conversation',
      speaking: 'Stop speaking',
    };
    el.mic.setAttribute('aria-label', labels[phase]);
    el.mic.setAttribute('aria-pressed', String(phase !== 'idle'));
    if (phase === 'listening') setStatus('Listening… speak now');
    else if (phase === 'thinking') setStatus('Thinking…', 'info');
    else if (phase === 'speaking') setStatus('Speaking… tap the mic to interrupt');
    else setStatus('');
  }

  function onMicClick() {
    if (!SR) return;
    unlockSpeech();

    if (isSpeaking() || state.phase === 'speaking') {
      stopSpeaking();
      if (state.voice) startListening();
      return;
    }
    if (state.voice) {
      stopVoice();
      return;
    }
    if (state.busy) return;
    state.voice = true;
    startListening();
  }

  function startListening() {
    if (!SR || !state.voice) return;
    if (state.recognition) {
      try { state.recognition.abort(); } catch (e) { /* ignore */ }
    }

    var rec = new SR();
    state.recognition = rec;
    rec.lang = recognitionLang();
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;

    var finalText = '';
    var interimText = '';
    var errored = null;

    rec.onresult = function (e) {
      interimText = '';
      for (var i = e.resultIndex; i < e.results.length; i++) {
        var r = e.results[i];
        if (r.isFinal) finalText += r[0].transcript;
        else interimText += r[0].transcript;
      }
      el.input.value = (finalText + interimText).trim();
      autoGrow();
      updateSendButton();
    };

    rec.onerror = function (e) {
      errored = e.error || 'unknown';
    };

    rec.onend = function () {
      if (state.recognition !== rec) return;
      state.recognition = null;
      if (!state.voice) return;

      var text = (finalText || interimText).trim();
      if (text) {
        el.input.value = '';
        autoGrow();
        sendMessage(text, 'voice');
        return;
      }

      stopVoice();
      if (errored === 'not-allowed' || errored === 'service-not-allowed') {
        addNote("I can't use your microphone — permission was blocked. You can still type your message below, or allow microphone access in your browser settings.");
      } else if (errored === 'audio-capture') {
        addNote('No microphone was found. You can still type your message below.');
      } else if (errored === 'network') {
        addNote('Voice input needs an internet connection. Please type your message instead.');
      } else if (errored === 'language-not-supported') {
        addNote("Voice input isn't available for this language in your browser. Please type your message.");
      } else if (errored !== 'aborted') {
        setStatus("I didn't catch that. Tap the mic to try again.", 'info');
        setTimeout(function () { if (!state.voice) setStatus(''); }, 4000);
      }
    };

    try {
      rec.start();
      setPhase('listening');
    } catch (err) {
      state.recognition = null;
      stopVoice();
      addNote("Voice input couldn't start. You can still type your message below.");
    }
  }

  function stopVoice() {
    var wasVoice = state.voice;
    state.voice = false;
    if (state.recognition) {
      var rec = state.recognition;
      state.recognition = null;
      try { rec.abort(); } catch (e) { /* ignore */ }
    }
    if (wasVoice && state.phase === 'speaking') stopSpeaking();
    if (host) {
      setPhase('idle');
      updateSendButton();
    }
  }

  // ---------------------------------------------------------------------------
  // 12. Public JS API & Initialization
  // ---------------------------------------------------------------------------
  var pending = [];
  window.KAPSAssistant = {
    __loaded: true,
    open: function () { host ? open() : pending.push(open); },
    close: function () { host ? close() : pending.push(close); },
    send: function (text) {
      var go = function () {
        if (state.voice) stopVoice();
        sendMessage(text, 'text');
      };
      host ? go() : pending.push(go);
    },
  };

  function init() {
    loadState();
    build();
    if (OPEN_ON_LOAD || state.open) open();
    pending.splice(0).forEach(function (fn) { fn(); });
  }

  if (document.body) init();
  else document.addEventListener('DOMContentLoaded', init);
})();

