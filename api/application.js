// Vercel serverless function: receives the /application form and emails it via Resend.
// Env vars (Vercel → Project → Settings → Environment Variables):
//   RESEND_API_KEY  (required)
//   RESEND_FROM     (optional, defaults to "RankEdge <candidature@rank-edge.com>"; rank-edge.com is verified in Resend)
//   RESEND_TO       (optional, extra comma-separated recipients; FR leads go to youssefalla674@gmail.com and ybenguit4@gmail.com, DE leads go to youssefalla674@gmail.com and contactzaazoua@gmail.com)
//   GOOGLE_SHEET_WEBHOOK_URL + GOOGLE_SHEET_SECRET  (optional: also add each lead as a row in Google Sheets)

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function formatIban(v) { return v.replace(/(.{4})(?=.)/g, '$1 '); }

// Official IBAN check (ISO 13616 mod-97)
function ibanValid(x) {
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/.test(x)) return false;
  if (x.slice(0, 2) === 'FR' && x.length !== 27) return false;
  var r = x.slice(4) + x.slice(0, 4), rem = 0;
  for (var i = 0; i < r.length; i++) {
    var c = r.charCodeAt(i), n = c >= 65 ? String(c - 55) : r[i];
    for (var k = 0; k < n.length; k++) rem = (rem * 10 + (+n[k])) % 97;
  }
  return rem === 1;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  var body = req.body || {};
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }

  // Honeypot: bots fill hidden fields — pretend success, send nothing
  if (body._gotcha) return res.status(200).json({ ok: true });

  var data = {
    nomComplet: String(body.nom_complet || '').trim().replace(/\s+/g, ' ').slice(0, 200),
    email: String(body.email || '').trim().slice(0, 200),
    whatsapp: String(body.whatsapp || '').trim().slice(0, 40),
    iban: String(body.iban || '').replace(/[^0-9a-z]/gi, '').toUpperCase().slice(0, 34)
  };
  // Which form the lead came from: /application (FR, default) or /Bewerbung (DE)
  var source = body.langue === 'de' ? 'Bewerbung (DE)' : 'Candidature (FR)';

  if (!data.nomComplet || !data.whatsapp ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email) ||
      // IBAN is required on the French form (/application) only
      (body.langue !== 'de' && !ibanValid(data.iban))) {
    return res.status(400).json({ error: 'Champs manquants ou invalides' });
  }

  if (!process.env.RESEND_API_KEY) {
    return res.status(500).json({ error: 'RESEND_API_KEY not configured' });
  }

  // Google Sheets row runs in parallel with the email
  var sheetDone = saveToSheet(data);

  var waLink = 'https://wa.me/' + data.whatsapp.replace(/\D/g, '');
  var rows = [
    ['Nom complet', esc(data.nomComplet)],
    ['E-mail', '<a href="mailto:' + esc(data.email) + '">' + esc(data.email) + '</a>'],
    ['WhatsApp', '<a href="' + esc(waLink) + '">' + esc(data.whatsapp) + '</a>'],
    ['IBAN', esc(formatIban(data.iban))],
    ['Formulaire', esc(source)]
  ].filter(function (r) { return r[0] !== 'IBAN' || data.iban; });

  var html =
    '<div style="font-family:Arial,sans-serif;max-width:560px">' +
    '<h2 style="margin:0 0 16px">Nouvelle candidature — RankEdge</h2>' +
    '<table cellpadding="10" style="border-collapse:collapse;width:100%">' +
    rows.map(function (r) {
      return '<tr><td style="border:1px solid #ddd;background:#f6f6f6;font-weight:bold;width:40%">' + r[0] +
        '</td><td style="border:1px solid #ddd">' + r[1] + '</td></tr>';
    }).join('') +
    '</table></div>';

  var text = [
    'Nom complet : ' + data.nomComplet,
    'E-mail : ' + data.email,
    'WhatsApp : ' + data.whatsapp,
    data.iban ? 'IBAN : ' + formatIban(data.iban) : '',
    'Formulaire : ' + source
  ].filter(Boolean).join('\n');

  // Every lead is emailed to each recipient separately, so one failing address never blocks the others
  // French form (/application) → youssefalla674@gmail.com and ybenguit4@gmail.com
  // German form (/Bewerbung) → youssefalla674@gmail.com and contactzaazoua@gmail.com
  var recipients = (body.langue === 'de'
      ? ['youssefalla674@gmail.com', 'contactzaazoua@gmail.com']
      : ['youssefalla674@gmail.com', 'ybenguit4@gmail.com'])
    .concat(String(process.env.RESEND_TO || '').split(','))
    .map(function (e) { return e.trim().toLowerCase(); })
    .filter(function (e, i, all) { return e && all.indexOf(e) === i; });

  var results = await Promise.all(recipients.map(function (to) {
    return fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + process.env.RESEND_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: process.env.RESEND_FROM || 'RankEdge <candidature@rank-edge.com>',
        to: [to],
        reply_to: data.email,
        subject: (body.langue === 'de' ? 'Neue Bewerbung (DE) — ' : 'Nouvelle candidature — ') + data.nomComplet,
        html: html,
        text: text
      })
    }).then(async function (r) {
      if (r.ok) return true;
      console.error('Resend error for ' + to, r.status, await r.text());
      return false;
    }).catch(function (err) {
      console.error('Resend request failed for ' + to, err);
      return false;
    });
  }));
  var emailOk = results.indexOf(true) !== -1;

  var sheetOk = await sheetDone;
  // The lead is kept if it reached either the inbox or the sheet
  if (emailOk || sheetOk) return res.status(200).json({ ok: true });
  return res.status(502).json({ error: 'Email failed' });
};

async function saveToSheet(data) {
  var url = process.env.GOOGLE_SHEET_WEBHOOK_URL;
  if (!url) return false;
  try {
    // Apps Script answers with a redirect; fetch follows it by default
    var r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      // `row` is keyed by the sheet's existing column headers; `nom` is the flat field older scripts read.
      // The full name goes in the existing "Nom" column so the sheet layout stays unchanged.
      body: JSON.stringify(Object.assign({ secret: process.env.GOOGLE_SHEET_SECRET }, data, {
        nom: data.nomComplet,
        row: {
          'Nom': data.nomComplet,
          'E-mail': data.email,
          'WhatsApp': data.whatsapp,
          'IBAN': formatIban(data.iban)
        }
      })),
      signal: AbortSignal.timeout(8000)
    });
    var body = await r.text();
    if (!r.ok || body.indexOf('"ok":true') === -1) {
      console.error('Google Sheet error', r.status, body.slice(0, 300));
      return false;
    }
    return true;
  } catch (err) {
    console.error('Google Sheet request failed', err);
    return false;
  }
}
