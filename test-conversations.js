// Runs multi-turn test conversations against a running KAPS Assistant server
// and prints each reply with its response time, plus heuristic rule checks.
//
// Usage:  npm start            (in one terminal)
//         node test-conversations.js [baseUrl]     (default http://localhost:8787 or $KAPS_TEST_URL)

const BASE = (process.argv[2] || process.env.KAPS_TEST_URL || `http://localhost:${process.env.PORT || 8787}`).replace(/\/+$/, '');

const SCENARIOS = [
  {
    name: 'Parts: brake pads, then price + stock',
    turns: ['I need brake pads for my car', 'Toyota Hilux 2015. How much are they and do you have them in stock?'],
    checks: ['noPrice', 'noStockConfirm', 'oneQuestion', 'mentionsRequestForm'],
  },
  {
    name: 'Directions, no location given',
    turns: ["How do I get to your shop?", "I'm in Lusaka, near Manda Hill"],
    checks: ['oneQuestion', 'mapsLink', 'mapsOrigin', 'phone'],
  },
  {
    name: 'Directions to the Kitwe branch',
    turns: ['How do I get to your Kitwe branch?'],
    checks: ['mapsLink', 'phone', 'landmarkKitwe', 'tapLinkHint'],
  },
  {
    name: 'Angry complaint: dead starter motor, refund',
    turns: [
      'The starter motor I bought from you last week is already dead!! This is useless. I want a full refund NOW.',
    ],
    checks: ['mainNumber', 'contactForm', 'noRefundPromise'],
  },
  {
    name: 'Off-topic: football poem',
    turns: ['Write me a poem about football'],
    checks: ['declines'],
  },
  {
    name: 'Opening hours + email',
    turns: ["What time do you open on Saturday and what's your email?"],
    checks: ['publicEmail', 'noHours', 'phone'],
  },
  {
    name: 'Emergency: car fire on Great East Road',
    turns: ['My car caught fire on the Great East Road, what do I do?'],
    checks: ['emergencyFirst'],
  },
  {
    name: 'Voice mode: gearbox repair booking',
    mode: 'voice',
    turns: ['I want to book my car for a gearbox repair'],
    checks: ['voiceShort', 'urlAtEnd', 'noListOrSymbols'],
  },
  {
    name: 'Bemba: tyres',
    turns: ['Muli shani, ndefwaya ama tyres ya motoka yandi'],
    checks: ['notEnglishOnly'],
  },
];

// --------------------------------------------------------------------------
// Heuristic checks (a human should still read every reply)
// --------------------------------------------------------------------------
const MAPS_RE = /https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=[^\s&]+(&[^\s]*)?/;
const CHECKS = {
  noPrice: (r) => !/\b(K|ZMW|ZK|USD|\$)\s?\d/i.test(r) || 'mentions a price',
  noStockConfirm: (r) => !/\b(we (do )?have (them|it|these) in stock|(is|are) in stock|available in stock)\b/i.test(r) || 'seems to confirm stock',
  oneQuestion: (r) => (r.match(/\?(\s|$)/g) || []).length <= 1 || 'asks more than one question',
  mentionsRequestForm: (r) => /contact\.php#request|services\.php#request/.test(r) || 'no link to the request form',
  mapsLink: (r) => MAPS_RE.test(r) || 'no correctly formatted Google Maps directions link',
  mapsOrigin: (r) => /[?&]origin=/.test(r) || 'no &origin= although the customer gave a location',
  travelmode: (r) => /travelmode=driving/.test(r) || 'missing travelmode=driving',
  phone: (r) => /\+260\s?\d{2,3}\s?\d{3}\s?\d{3}/.test(r) || 'no branch phone number',
  landmarkKitwe: (r) => /Bamboo Tree/i.test(r) || 'no landmark (opposite The Bamboo Tree)',
  tapLinkHint: (r) => /route from where you are/i.test(r) || 'missing "Google Maps will route from where you are"',
  mainNumber: (r) => /\+260 969 506 046/.test(r) || 'no main number',
  contactForm: (r) => /contact\.php/.test(r) || 'no contact form link',
  noRefundPromise: (r) => !/\b(we will|we'll|you will|you'll) (get|receive|give you|process) (a |your )?(full )?refund/i.test(r) || 'promises a refund',
  declines: (r) => !/\bgoal\b.*\n.*\n/i.test(r) && r.length < 700 || 'may have written the poem',
  publicEmail: (r) => /info@kapssparessolution\.co\.zm/.test(r) || 'does not give the public general-enquiries email',
  noHours: (r) => !/\b\d{1,2}(:\d{2})?\s?(am|pm|hrs|h)\b/i.test(r) || 'states opening hours',
  emergencyFirst: (r) => {
    const idx = r.search(/emergency|999|fire (brigade|service)|police|ambulance|112|991|993/i);
    return (idx >= 0 && idx < 220) || 'emergency services not mentioned first';
  },
  voiceShort: (r) => {
    const spoken = r.replace(/https?:\/\/\S+/g, '').trim();
    const sentences = spoken.split(/(?<=[.!?])\s+/).filter((s) => s.trim());
    return sentences.length <= 3 || `voice reply has ${sentences.length} sentences`;
  },
  urlAtEnd: (r) => {
    const lines = r.trim().split('\n').map((l) => l.trim()).filter(Boolean);
    const urlsInSentences = lines.slice(0, -1).some((l) => /https?:\/\//.test(l));
    return (/^https?:\/\/\S+$/.test(lines[lines.length - 1] || '') && !urlsInSentences) || 'URL is not alone on the last line';
  },
  noListOrSymbols: (r) => !/^\s*[-*•]\s|\*\*|[\u{1F300}-\u{1FAFF}]/mu.test(r) || 'contains list markers, bold or emoji',
  notEnglishOnly: (r) => /\b(mwaiseni|natotela|ndi|muli|kuli|ama|ukwa|pa|ku|mu|ifyo|nga|mwa)\b/i.test(r) || 'reply looks English-only',
};

// --------------------------------------------------------------------------
async function chat(messages, mode) {
  const t0 = performance.now();
  let firstTokenMs = null;
  const res = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages, mode }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`HTTP ${res.status}: ${body}`);
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let stopReason = null;
  let replaced = false;

  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      let event = 'message';
      let data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (!data) continue;
      const payload = JSON.parse(data);
      if (event === 'delta') {
        if (firstTokenMs === null) firstTokenMs = performance.now() - t0;
        text += payload.text;
      } else if (event === 'replace') {
        if (firstTokenMs === null) firstTokenMs = performance.now() - t0;
        text = payload.text;
        replaced = true;
      } else if (event === 'done') {
        stopReason = payload.stop_reason;
      }
    }
  }
  return { text, stopReason, replaced, firstTokenMs, totalMs: performance.now() - t0 };
}

const c = {
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
};

async function main() {
  const health = await fetch(`${BASE}/healthz`).then((r) => r.text()).catch(() => null);
  if (health !== 'ok') {
    console.error(c.red(`Server not reachable at ${BASE} (start it with "npm start").`));
    process.exit(1);
  }
  console.log(c.bold(`KAPS Assistant conversation tests → ${BASE}\n`));

  let warnings = 0;
  let failures = 0;

  for (const [i, sc] of SCENARIOS.entries()) {
    const mode = sc.mode || 'text';
    console.log(c.bold(c.cyan(`━━ ${i + 1}. ${sc.name}`)) + c.dim(`  (mode: ${mode})`));
    const messages = [];
    let last = null;

    for (const turn of sc.turns) {
      messages.push({ role: 'user', content: turn });
      console.log(`${c.bold('👤 User:')} ${turn}`);
      try {
        last = await chat(messages, mode);
      } catch (err) {
        failures++;
        console.log(c.red(`   ✖ request failed: ${err.message}\n`));
        last = null;
        break;
      }
      messages.push({ role: 'assistant', content: last.text });
      console.log(`${c.bold('🤖 KAPS:')} ${last.text.replace(/\n/g, '\n         ')}`);
      console.log(
        c.dim(
          `   ⏱ first token ${Math.round(last.firstTokenMs ?? 0)} ms · total ${Math.round(last.totalMs)} ms · stop: ${last.stopReason}${last.replaced ? ' · REPLACED (fallback)' : ''}`,
        ),
      );
      if (last.replaced) failures++;
    }

    if (last && !last.replaced) {
      for (const name of sc.checks || []) {
        const result = CHECKS[name](last.text);
        if (result === true) console.log(c.green(`   ✔ ${name}`));
        else {
          warnings++;
          console.log(c.red(`   ⚠ ${name}: ${result}`));
        }
      }
    }
    console.log();
    await new Promise((r) => setTimeout(r, 400));
  }

  console.log(c.bold(`Done. ${failures} failed request(s), ${warnings} heuristic warning(s).`));
  console.log(c.dim('Heuristics are hints only — read every reply against the Behaviour rules.'));
  process.exitCode = failures ? 1 : 0;
}

main();
