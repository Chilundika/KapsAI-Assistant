/*!
 * KAPS Assistant widget — floating chat + voice for the KAPS website.
 * Embed (replace YOUR-VERCEL-DOMAIN after deploy; do not ship the placeholder):
 *   <script src="https://YOUR-VERCEL-DOMAIN/widget.js" data-assistant-url="https://YOUR-VERCEL-DOMAIN" data-position="bottom-right" defer></script>
 *   data-assistant-url  API origin. data-api is accepted as an alias. Defaults to this script's origin.
 *   data-position       bottom-right (default) or bottom-left
 *   data-open="true"    open on load. Omit it on the company site so the bubble starts closed.
 * JS API: window.KAPSAssistant.open() / .close() / .send(text)
 * Shadow DOM isolates styles from the host page. The knowledge prompt stays on the server.
 */
(function () {
  'use strict';

  if (window.KAPSAssistant && window.KAPSAssistant.__loaded) return;

  // ---------------------------------------------------------------------------
  // Config
  // ---------------------------------------------------------------------------
  var script =
    document.currentScript ||
    document.querySelector('script[data-assistant-url][src*="widget.js"]') ||
    (function () {
      var all = document.querySelectorAll('script[src*="widget.js"]');
      return all[all.length - 1] || null;
    })();

  var scriptOrigin = location.origin;
  try {
    if (script && script.src) scriptOrigin = new URL(script.src, location.href).origin;
  } catch (e) { /* keep page origin */ }

  var configuredUrl = script && (script.getAttribute('data-assistant-url') || script.getAttribute('data-api'));
  var API_BASE = (configuredUrl || scriptOrigin).replace(/\/+$/, '') || scriptOrigin;
  // The KAPS site opens this page in an iframe that already has its own header.
  // Fill that frame with the chat and skip the preview page around it.
  var FRAMED = false;
  try { FRAMED = window.self !== window.top; } catch (e) { FRAMED = true; }
  var OPEN_ON_LOAD = FRAMED || (!!script && script.getAttribute('data-open') === 'true');
  var POSITION = script && script.getAttribute('data-position') === 'bottom-left' ? 'bottom-left' : 'bottom-right';

  // The server replaces this literal with OPENING_MESSAGE from system-prompt.js.
  var INJECTED_OPENING = "__KAPS_OPENING_MESSAGE__";
  var OPENING_MESSAGE =
    INJECTED_OPENING.indexOf('__KAPS_') === 0
      ? "Hi, I'm the KAPS Assistant. I can help you find spare parts or services, show you around the website, connect you with your nearest branch, or give you directions. What do you need today?"
      : INJECTED_OPENING;

  var FALLBACK_REPLY =
    "Sorry, I'm having trouble right now. Please call +260 969 506 046 or use the form at https://kapssparessolution.co.zm/contact.php#request";

  var CHIPS = ['I need a spare part', 'Book a service', 'Find my nearest branch', 'Directions to a branch'];
  var STORE_KEY = 'kaps-assistant:v1';
  var MAX_STORED = 30;

  var SR = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  var synth = 'speechSynthesis' in window && window.SpeechSynthesisUtterance ? window.speechSynthesis : null;

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  var state = {
    messages: [],      // [{ role: 'user'|'assistant', content }]
    open: false,
    speakReplies: true,
    audioChosen: false,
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
      }
      // Only an explicit speaker toggle overrides the default (audio on).
      if (saved && saved.audioChosen === true) state.speakReplies = !!saved.speakReplies;
      if (saved && saved.audioChosen === true) state.audioChosen = true;
    } catch (e) { /* storage unavailable or corrupt */ }
  }

  function saveState() {
    try {
      state.messages = state.messages.slice(-MAX_STORED);
      sessionStorage.setItem(
        STORE_KEY,
        JSON.stringify({ messages: state.messages, speakReplies: state.speakReplies, audioChosen: state.audioChosen })
      );
    } catch (e) { /* ignore quota / privacy mode */ }
  }

  // ---------------------------------------------------------------------------
  // Styles + markup
  // ---------------------------------------------------------------------------
  var CSS = [
    ':host{all:initial;}',
    '*,*::before,*::after{box-sizing:border-box;}',
    '.root{--red:#c8102e;--red-dark:#9e0c24;--red-soft:#fdecef;--black:#111;--ink:#1d1d1f;--muted:#5c5c66;--line:#ececee;--bg:#f6f6f7;',
    'pointer-events:none;font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;font-size:15px;line-height:1.45;color:var(--ink);',
    '-webkit-font-smoothing:antialiased;-webkit-tap-highlight-color:transparent;}',
    'button{font:inherit;color:inherit;cursor:pointer;border:0;background:none;padding:0;}',
    'svg{display:block;}',

    /* Launcher — compact labelled bubble. Closed by default. */
    '.launcher{position:fixed;z-index:2147483000;right:max(16px,env(safe-area-inset-right));bottom:max(16px,env(safe-area-inset-bottom));',
    'display:inline-flex;align-items:center;gap:10px;height:52px;padding:6px 16px 6px 6px;border-radius:999px;',
    'background:#c8102e;color:#fff;',
    'box-shadow:0 12px 32px rgba(200,16,46,.38),0 2px 6px rgba(0,0,0,.2);pointer-events:auto;',
    'transition:transform .2s ease,box-shadow .2s ease;}',
    '.launcher:hover{transform:translateY(-2px);box-shadow:0 16px 36px rgba(200,16,46,.48),0 3px 8px rgba(0,0,0,.22);}',
    '.launcher:active{transform:translateY(0) scale(.98);}',
    '.launcher:focus-visible{outline:3px solid #111;outline-offset:3px;}',
    '.badge{width:40px;height:40px;border-radius:50%;background:#111;color:#fff;display:grid;place-items:center;',
    'font-weight:800;font-size:10px;letter-spacing:.06em;flex:none;}',
    '.label{font-weight:700;font-size:14.5px;letter-spacing:.01em;white-space:nowrap;}',
    '.launcher .ic-close{display:none;}',
    '.root.is-open .launcher{width:52px;height:52px;padding:0;justify-content:center;gap:0;}',
    '.root.is-open .launcher .badge,.root.is-open .launcher .label{display:none;}',
    '.root.is-open .launcher .ic-close{display:grid;}',
    '.root.pos-bl .launcher{left:max(16px,env(safe-area-inset-left));right:auto;}',

    /* Panel */
    '.panel{position:fixed;z-index:2147483001;right:max(16px,env(safe-area-inset-right));bottom:84px;width:min(380px,calc(100vw - 32px));height:min(600px,calc(100dvh - 116px));max-height:calc(100dvh - 116px);',
    'background:#fff;border-radius:18px;overflow:hidden;display:flex;flex-direction:column;',
    'box-shadow:0 24px 60px rgba(17,17,17,.28),0 4px 14px rgba(17,17,17,.12);border:1px solid rgba(0,0,0,.06);',
    'transform-origin:bottom right;opacity:0;transform:translateY(16px) scale(.96);pointer-events:none;visibility:hidden;',
    'transition:opacity .22s ease,transform .26s cubic-bezier(.2,.9,.3,1.1),visibility 0s linear .26s;}',
    '.root.is-open .panel{opacity:1;transform:none;pointer-events:auto;visibility:visible;transition:opacity .22s ease,transform .26s cubic-bezier(.2,.9,.3,1.1),visibility 0s;}',
    '.root.pos-bl .panel{left:max(16px,env(safe-area-inset-left));right:auto;transform-origin:bottom left;}',
    '.root.is-framed .panel{top:0;right:0;bottom:0;left:0;width:auto;height:auto;max-height:none;border:0;border-radius:0;box-shadow:none;}',
    '.root.is-framed .launcher{display:none !important;}',
    '.root.is-framed .head{display:none;}',

    /* Header */
    '.head{display:flex;align-items:center;gap:10px;padding:12px 10px 12px 14px;color:#fff;',
    'background:linear-gradient(135deg,#1a1a1a 0%,var(--black) 55%,#2a0a10 100%);position:relative;flex:none;}',
    '.head::after{content:"";position:absolute;left:0;right:0;bottom:0;height:3px;background:linear-gradient(90deg,var(--red),#ff4d6a,var(--red));}',
    '.avatar{width:40px;height:40px;border-radius:50%;background:var(--red);display:grid;place-items:center;flex:none;',
    'font-weight:800;font-size:11.5px;letter-spacing:.06em;color:#fff;box-shadow:0 0 0 2px rgba(255,255,255,.14);position:relative;}',
    '.avatar::after{content:"";position:absolute;right:0;bottom:1px;width:10px;height:10px;border-radius:50%;background:#2ecc71;border:2px solid #111;}',
    '.titles{flex:1;min-width:0;}',
    '.title{font-weight:700;font-size:15.5px;line-height:1.2;margin:0;}',
    '.subtitle{font-size:12px;color:rgba(255,255,255,.88);margin:1px 0 0;font-style:italic;letter-spacing:.01em;}',
    '.hbtn{width:36px;height:36px;border-radius:10px;display:grid;place-items:center;color:rgba(255,255,255,.82);transition:background .15s,color .15s;flex:none;}',
    '.hbtn:hover{background:rgba(255,255,255,.1);color:#fff;}',
    '.hbtn:focus-visible{outline:2px solid #fff;outline-offset:-2px;}',
    '.hbtn[aria-pressed="true"]{color:#fff;background:var(--red);}',
    '.hbtn .ic-off{display:block}.hbtn .ic-on{display:none}',
    '.hbtn[aria-pressed="true"] .ic-off{display:none}.hbtn[aria-pressed="true"] .ic-on{display:block}',

    /* Log */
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

    /* Typing */
    '.typing{display:inline-flex;gap:4px;padding:13px 14px;}',
    '.typing i{width:7px;height:7px;border-radius:50%;background:#b5b5bb;animation:blink 1.2s infinite ease-in-out;}',
    '.typing i:nth-child(2){animation-delay:.15s}.typing i:nth-child(3){animation-delay:.3s}',
    '@keyframes blink{0%,60%,100%{transform:translateY(0);opacity:.5}30%{transform:translateY(-4px);opacity:1}}',

    /* Chips */
    '.chips{display:flex;flex-wrap:wrap;gap:7px;padding:2px 0 8px;}',
    '.chip{background:#fff;border:1.5px solid var(--red);color:var(--red);border-radius:999px;padding:7px 12px;font-size:13.5px;font-weight:600;',
    'transition:background .15s,color .15s,transform .15s;}',
    '.chip:hover{background:var(--red);color:#fff;transform:translateY(-1px);}',
    '.chip:focus-visible{outline:2px solid var(--black);outline-offset:2px;}',

    /* Status */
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
    '.mic:hover:not(:disabled){background:#e6e6e9;}',
    '.mic:disabled{color:#8b8b93;background:#f3f3f5;cursor:not-allowed;}',
    '.mic.listening{background:var(--red);color:#fff;animation:pulse 1.3s infinite;}',
    '.mic.speaking{background:var(--black);color:#fff;}',
    '.mic.thinking{background:#f0f0f2;color:var(--red);}',
    '@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(200,16,46,.55)}70%{box-shadow:0 0 0 12px rgba(200,16,46,0)}100%{box-shadow:0 0 0 0 rgba(200,16,46,0)}}',
    '.send{background:var(--red);color:#fff;}',
    '.send:hover:not(:disabled){background:var(--red-dark);transform:scale(1.05);}',
    '.send:disabled{background:#e4e4e7;color:#a1a1aa;cursor:default;}',
    '.foot{flex:none;font-size:12px;line-height:1.4;color:#4e4e55;text-align:center;padding:0 14px 10px;background:#fff;}',
    '[hidden]{display:none !important;}',

    /* Phones: full screen */
    '@media (max-width:480px){',
    '.panel{inset:0;width:100%;height:100%;height:100dvh;max-height:none;border-radius:0;border:0;transform-origin:bottom center;}',
    '.root.pos-bl .panel{left:0;right:0;}',
    '.root.is-open .launcher{display:none;}',
    '.launcher{height:48px;padding:5px 14px 5px 5px;}',
    '.badge{width:36px;height:36px;}',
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
    '<div class="panel" id="kaps-panel" role="dialog" aria-modal="false" aria-hidden="true" aria-labelledby="kaps-title">' +
    '<header class="head">' +
    '<div class="avatar" aria-hidden="true">KAPS</div>' +
    '<div class="titles"><p class="title" id="kaps-title">KAPS Assistant</p><p class="subtitle">Spares That Drive You</p></div>' +
    '<button class="hbtn" id="kaps-speak" type="button" aria-pressed="true" aria-label="Read replies aloud" title="Stop reading replies aloud">' + ICONS.spkOff + ICONS.spkOn + '</button>' +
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
    '<div class="foot" id="kaps-foot">Type a message, or use the microphone. Replies are read aloud until you mute the speaker.</div>' +
    '</div>' +
    '<button class="launcher" id="kaps-launcher" type="button" aria-label="Ask KAPS. Open the KAPS Assistant chat." aria-expanded="false" aria-controls="kaps-panel">' +
    '<span class="badge" aria-hidden="true">KAPS</span><span class="label">Ask KAPS</span><span class="ic ic-close">' + ICONS.close + '</span>' +
    '</button>' +
    '</div>';

  // ---------------------------------------------------------------------------
  // Text formatting (escape everything, then linkify URLs / phones, bold)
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
  // Build DOM
  // ---------------------------------------------------------------------------
  var host, shadow, el = {};

  function build() {
    host = document.createElement('div');
    host.id = 'kaps-assistant';
    host.setAttribute('data-kaps-assistant', '');
    host.style.setProperty('all', 'initial', 'important');
    host.style.setProperty('position', 'fixed', 'important');
    host.style.setProperty('inset', '0', 'important');
    host.style.setProperty('width', '0', 'important');
    host.style.setProperty('height', '0', 'important');
    host.style.setProperty('margin', '0', 'important');
    host.style.setProperty('padding', '0', 'important');
    host.style.setProperty('border', '0', 'important');
    host.style.setProperty('overflow', 'visible', 'important');
    host.style.setProperty('background', 'transparent', 'important');
    host.style.setProperty('pointer-events', 'none', 'important');
    host.style.setProperty('z-index', '2147483000', 'important');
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
    el.root.classList.add(POSITION === 'bottom-left' ? 'pos-bl' : 'pos-br');
    if (FRAMED) el.root.classList.add('is-framed');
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
    el.foot = $('kaps-foot');

    el.panel.inert = true;
    if (!SR) {
      el.mic.disabled = true;
      el.mic.setAttribute('aria-disabled', 'true');
      el.mic.title = 'Voice input is unavailable in this browser';
      el.mic.setAttribute('aria-label', 'Voice input is unavailable in this browser');
      el.foot.textContent = 'Voice input is unavailable in this browser. You can still type your message.';
    } else if (!synth) {
      el.foot.textContent = 'Type a message, or use the microphone. Read-aloud is unavailable in this browser.';
    }
    if (!synth) el.speak.hidden = true;
    syncSpeakButton();
    el.panel.addEventListener('pointerdown', function (e) {
      if (e.target && e.target.closest && e.target.closest('#kaps-speak')) return;
      resumeBlockedGreeting();
    });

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
  // Open / close / reset
  // ---------------------------------------------------------------------------
  function open() {
    if (!host) return;
    var wasOpen = state.open;
    state.open = true;
    el.root.classList.add('is-open');
    el.panel.inert = false;
    el.panel.setAttribute('aria-hidden', 'false');
    el.launcher.setAttribute('aria-expanded', 'true');
    el.launcher.setAttribute('aria-label', 'Close KAPS Assistant chat');
    saveState();
    scrollToBottom();
    if (!wasOpen) maybeSpeakGreeting();
    // Don't pop the keyboard open on phones automatically.
    // A framed chat has no close button of its own, so the composer takes focus.
    if (FRAMED || !window.matchMedia('(max-width: 480px)').matches) {
      setTimeout(function () { el.input.focus({ preventScroll: true }); }, 120);
    } else {
      setTimeout(function () { el.close.focus({ preventScroll: true }); }, 120);
    }
  }

  function close() {
    if (!host) return;
    stopVoice();
    stopSpeaking();
    state.open = false;
    el.root.classList.remove('is-open');
    el.panel.inert = true;
    el.panel.setAttribute('aria-hidden', 'true');
    el.launcher.setAttribute('aria-expanded', 'false');
    el.launcher.setAttribute('aria-label', 'Ask KAPS. Open the KAPS Assistant chat.');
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
  // Chat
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

    var controller = new AbortController();
    state.controller = controller;

    fetch(API_BASE + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: state.messages.slice(-MAX_STORED), mode: mode }),
      signal: controller.signal,
    })
      .then(function (res) {
        if (!res.ok) {
          return res.json().catch(function () { return {}; }).then(function (data) {
            if (res.status === 429 && data && data.error) reply = data.error;
            else if (res.status === 403) reply = "This website isn't allowed to use the KAPS Assistant yet. Please call +260 969 506 046.";
            else reply = FALLBACK_REPLY;
            render();
            return { error: true };
          });
        }
        return readSSE(res, function (event, data) {
          if (event === 'delta' && data && typeof data.text === 'string') {
            reply += data.text;
            render();
          } else if (event === 'replace' && data && typeof data.text === 'string') {
            reply = data.text;
            render();
          }
        });
      })
      .catch(function (err) {
        if (err && err.name === 'AbortError') return { aborted: true };
        reply = FALLBACK_REPLY;
        render();
        return { error: true };
      })
      .then(function (result) {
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
        // Rate-limit notices are not part of the conversation.
        if (!(result && result.error && reply !== FALLBACK_REPLY)) {
          state.messages.push({ role: 'assistant', content: reply });
          saveState();
        }

        if (state.speakReplies) {
          speak(reply, function () {
            if (state.voice && state.open && state.speakReplies) startListening();
          });
        } else if (state.voice && state.open) {
          startListening();
        }
      });
  }

  function readSSE(res, onEvent) {
    if (!res.body || !res.body.getReader) {
      // Very old browsers: parse the whole body at once.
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
        if (line.indexOf('event:') === 0) name = line.slice(6).trim();
        else if (line.indexOf('data:') === 0) data += line.slice(5).replace(/^ /, '');
      });
      if (!data) return;
      try { onEvent(name, JSON.parse(data)); } catch (e) { /* ignore malformed */ }
    });
  }

  // ---------------------------------------------------------------------------
  // Voice: text-to-speech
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
        // Prefer natural/online voices when several match.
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
      // Voices spell all-caps words letter by letter; "Caps" gives the right sound, /kæps/.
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
    // Chrome cuts off long utterances, so speak sentence-sized chunks.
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
    // Odd token = speaking, even = idle.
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
        if (token !== state.speakToken) return;
        if (e && (e.error === 'interrupted' || e.error === 'canceled')) return;
        if (e && e.error === 'not-allowed') {
          state.speakToken++;
          if (!state.voice) setStatus('');
          onDone('blocked');
          return;
        }
        next();
      };
      try {
        synth.speak(u);
        if (synth.paused) synth.resume();
      } catch (err) {
        state.speakToken++;
        if (!state.voice) setStatus('');
        onDone('blocked');
      }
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

  // iOS/Safari only allow speech after a user gesture: prime the engine on tap.
  function unlockSpeech() {
    if (!synth || unlockSpeech.done) return;
    unlockSpeech.done = true;
    try {
      var u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      synth.speak(u);
    } catch (e) { /* ignore */ }
  }

  function syncSpeakButton() {
    if (!el.speak) return;
    var on = !!(state.speakReplies && synth);
    el.speak.setAttribute('aria-pressed', on ? 'true' : 'false');
    el.speak.setAttribute('title', on ? 'Stop reading replies aloud' : 'Read replies aloud');
  }

  // Greeting is spoken once per page load. Reopening must not read it, or older messages, again.
  var greetingSpoken = false;
  var greetingBlocked = false;
  var audioHintShown = false;

  function maybeSpeakGreeting() {
    if (!synth || !state.speakReplies || greetingSpoken || greetingBlocked) return;
    if (state.messages.length) {
      greetingSpoken = true;
      return;
    }
    greetingSpoken = true;
    speak(OPENING_MESSAGE, function (reason) {
      if (reason === 'blocked') {
        greetingSpoken = false;
        greetingBlocked = true;
        if (!audioHintShown) {
          audioHintShown = true;
          setStatus('Audio is on. Tap the chat once to hear the greeting.', 'info');
        }
      }
    });
  }

  function resumeBlockedGreeting() {
    if (!greetingBlocked || !state.speakReplies || !synth) return;
    greetingBlocked = false;
    maybeSpeakGreeting();
  }

  function toggleSpeak() {
    state.speakReplies = !state.speakReplies;
    state.audioChosen = true;
    syncSpeakButton();
    if (state.speakReplies) {
      unlockSpeech();
    } else {
      greetingBlocked = false;
      if (!greetingSpoken) greetingSpoken = true;
      stopSpeaking();
      if (state.voice && state.open) startListening();
    }
    saveState();
  }

  if (synth) {
    // Voices load asynchronously in Chrome.
    synth.getVoices();
    if (typeof synth.addEventListener === 'function') synth.addEventListener('voiceschanged', function () {});
  }

  // ---------------------------------------------------------------------------
  // Voice: hands-free conversation (speech-to-text loop)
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
    if (!SR) {
      addNote('Voice input is unavailable in this browser. You can still type your message.');
      return;
    }
    unlockSpeech();

    // Speaking (voice reply or read-aloud): tapping the mic stops the speech.
    if (isSpeaking() || state.phase === 'speaking') {
      stopSpeaking();
      if (state.voice) startListening(); // interrupt and let the customer talk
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
      if (state.recognition !== rec) return; // superseded
      state.recognition = null;
      if (!state.voice) return;

      var text = (finalText || interimText).trim();
      if (text) {
        el.input.value = '';
        autoGrow();
        sendMessage(text, 'voice');
        return;
      }

      // Nothing heard, or an error: end the voice conversation.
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
  // Public API + init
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
