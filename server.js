'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3456);
const HOST = process.env.HOST || '0.0.0.0';
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : (process.env.VERCEL ? '/tmp/gramsatya-data' : path.join(ROOT_DIR, 'data'));
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const LEDGER_FILE = path.join(DATA_DIR, 'ledger.jsonl');
const BACKUP_FILE = path.join(DATA_DIR, 'ledger.backup.jsonl');
const ANCHORS_FILE = path.join(DATA_DIR, 'anchors.jsonl');

const REQUIRED_VERIFICATIONS = 3;

const ESCALATION_LEVELS = [
  'Gram Panchayat',
  'Mandal / Block Office',
  'District Collector',
  'State Grievance Portal'
];

const CATEGORY_DEPARTMENTS = {
  road: 'R&B / Rural Roads',
  water: 'Drinking Water (RWS)',
  power: 'Electricity Board',
  drainage: 'Panchayat Sanitation',
  ration: 'Civil Supplies (PDS)',
  health: 'Primary Health & School',
  agriculture: 'Agriculture & Irrigation'
};

const CATEGORY_SLA_DAYS = {
  water: 3,
  power: 2,
  drainage: 5,
  road: 10,
  ration: 4,
  health: 3,
  agriculture: 7
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

function ensureDirs() {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringify).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function computeBlockHash(blockWithoutHash) {
  return sha256(stableStringify(blockWithoutHash));
}

function computeMerkleRoot(hashes) {
  if (!hashes || hashes.length === 0) return '0'.repeat(64);
  let level = hashes.map(h => String(h || '0'.repeat(64)));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] || left;
      next.push(sha256(left + ':' + right));
    }
    level = next;
  }
  return level[0];
}

function buildMerkleProof(hashes, targetIndex) {
  if (targetIndex < 0 || targetIndex >= hashes.length) return [];
  let level = hashes.map(h => String(h || '0'.repeat(64)));
  let idx = targetIndex;
  const proof = [];
  while (level.length > 1) {
    const isRight = idx % 2 === 1;
    const siblingIdx = isRight ? idx - 1 : Math.min(idx + 1, level.length - 1);
    proof.push({ position: isRight ? 'left' : 'right', hash: level[siblingIdx] });
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] || left;
      next.push(sha256(left + ':' + right));
    }
    level = next;
    idx = Math.floor(idx / 2);
  }
  return proof;
}

function readAnchors() {
  if (!fs.existsSync(ANCHORS_FILE)) return [];
  return fs.readFileSync(ANCHORS_FILE, 'utf8')
    .split(/\r?\n/)
    .filter(l => l.trim().length > 0)
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

function createAnchor(note, channel) {
  const blocks = readLedger();
  const hashes = blocks.map(b => b.hash);
  const anchor = {
    anchorIndex: readAnchors().length,
    timestamp: new Date().toISOString(),
    blockCount: blocks.length,
    headHash: blocks.length ? blocks[blocks.length - 1].hash : '0'.repeat(64),
    merkleRoot: computeMerkleRoot(hashes),
    channel: String(channel || 'Public Village Board / WhatsApp').slice(0, 80),
    note: String(note || 'Daily cryptographic snapshot published externally').slice(0, 200)
  };
  fs.appendFileSync(ANCHORS_FILE, JSON.stringify(anchor) + '\n', 'utf8');
  return anchor;
}

function verifyAgainstLatestAnchor(blocks) {
  const anchors = readAnchors();
  if (anchors.length === 0) return { hasAnchor: false, status: 'NO_ANCHOR', message: 'No snapshot anchored yet.' };
  const latest = anchors[anchors.length - 1];
  if (blocks.length < latest.blockCount) {
    return {
      hasAnchor: true,
      valid: false,
      status: 'TRUNCATED',
      latest,
      message: `Ledger shrank! Anchor expected at least ${latest.blockCount} blocks, found ${blocks.length}.`
    };
  }
  const prefixHashes = blocks.slice(0, latest.blockCount).map(b => b.hash);
  const currentPrefixRoot = computeMerkleRoot(prefixHashes);
  const currentPrefixHead = blocks[latest.blockCount - 1]?.hash;
  const matches = currentPrefixRoot === latest.merkleRoot && currentPrefixHead === latest.headHash;
  return {
    hasAnchor: true,
    valid: matches,
    status: matches ? 'MATCHED' : 'REWRITTEN',
    latest,
    currentPrefixRoot,
    message: matches
      ? `All ${latest.blockCount} anchored blocks match the published Merkle root (${latest.merkleRoot.slice(0, 14)}…).`
      : 'History rewrite detected! Past blocks no longer match the published external Merkle root.'
  };
}

function parseSmsMessage(rawText) {
  const text = String(rawText || '').trim().replace(/\s+/g, ' ');
  if (text.length < 8) {
    throw new Error('SMS text is too short. Example: GS WATER Rampur No tap water in Ward 4 since 3 days');
  }
  // Optional prefix: GS <CATEGORY> <VILLAGE> <MESSAGE>
  const words = text.split(' ');
  let idx = 0;
  if (/^(gs|gram|gramsatya)$/i.test(words[0])) idx = 1;
  const catWord = (words[idx] || '').toLowerCase();
  const catAlias = {
    road: 'road', roads: 'road', pothole: 'road',
    water: 'water', tap: 'water', drinking: 'water',
    power: 'power', light: 'power', electricity: 'power', transformer: 'power',
    drain: 'drainage', drainage: 'drainage', sewage: 'drainage',
    ration: 'ration', pds: 'ration', rice: 'ration',
    health: 'health', hospital: 'health', phc: 'health', school: 'health',
    farm: 'agriculture', farming: 'agriculture', agriculture: 'agriculture', crop: 'agriculture'
  };
  let category = 'road';
  if (catAlias[catWord]) {
    category = catAlias[catWord];
    idx += 1;
  }
  let village = 'Rampur';
  if (words[idx] && /^[A-Za-z][A-Za-z-]{2,24}$/.test(words[idx]) && !['no', 'the', 'our', 'near', 'need', 'broken', 'from'].includes(words[idx].toLowerCase())) {
    village = words[idx].charAt(0).toUpperCase() + words[idx].slice(1).toLowerCase();
    idx += 1;
  }
  const body = words.slice(idx).join(' ') || text;
  const title = body.length > 72 ? body.slice(0, 69) + '…' : body;
  return { category, village, title, description: body };
}

function generateGramSabhaHtml(projected, integrity, merkleRoot) {
  const dateStr = new Date().toISOString().slice(0, 10);
  const urgent = projected.issues.filter(i => i.status !== 'VERIFIED_CLOSED');
  const rows = urgent.map((i, idx) => `
    <tr>
      <td>${idx + 1}</td>
      <td><strong>${escapeXml(i.id)}</strong></td>
      <td><strong>${escapeXml(i.title)}</strong><br/><span style="color:#4b5563;font-size:11px;">${escapeXml(i.village)} · ${escapeXml(i.department)}</span></td>
      <td>${escapeXml(i.status)}</td>
      <td>L${i.escalationLevel} (${escapeXml(i.escalationLabel)})</td>
      <td>${i.overdueDays > 0 ? `<strong style="color:#b91c1c;">+${i.overdueDays}d overdue</strong>` : `${i.ageDays}/${i.slaDays}d`}</td>
      <td>${i.upvoteCount} ▲ / ${i.disputeCount} ⚠</td>
      <td style="font-family:monospace;font-size:10px;">${escapeXml(i.genesisHash.slice(0, 10))}…</td>
    </tr>
  `).join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/><title>Gram Sabha Public Agenda — ${dateStr}</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;max-width:960px;margin:24px auto;padding:0 16px;color:#111827;}
    h1{margin:0 0 4px;color:#14532d;font-size:22px;} .meta{font-size:13px;color:#4b5563;margin-bottom:16px;}
    table{width:100%;border-collapse:collapse;font-size:12px;} th,td{border:1px solid #d1d5db;padding:8px;text-align:left;vertical-align:top;}
    th{background:#f0fdf4;color:#14532d;} .proof{margin-top:18px;padding:10px 12px;background:#f9fafb;border:1px solid #d1d5db;font-family:monospace;font-size:11px;word-break:break-all;}
    .sigs{display:flex;justify-content:space-between;margin-top:42px;font-size:12px;} .sigs div{border-top:1px solid #374151;padding-top:6px;width:28%;text-align:center;}
    @media print{.no-print{display:none;}}
  </style></head><body>
  <div class="no-print" style="margin-bottom:14px;"><button onclick="window.print()" style="padding:8px 16px;background:#14532d;color:#fff;border:none;border-radius:6px;font-weight:700;cursor:pointer;">🖨️ Print Panchayat Notice Board Sheet</button></div>
  <h1>GRAM SABHA PUBLIC GRIEVANCE AGENDA</h1>
  <div class="meta">Date: ${dateStr} · Suryapet District, Telangana · Total Unresolved: ${urgent.length} · Disputed Closures: ${projected.summary.disputed} · Ledger Status: <strong>${integrity.valid ? 'VERIFIED INTACT' : 'TAMPER ALERT'}</strong></div>
  <table><thead><tr><th>#</th><th>ID</th><th>Issue &amp; Department</th><th>Status</th><th>Authority Level</th><th>SLA Age</th><th>Votes / Disputes</th><th>Hash Seal</th></tr></thead><tbody>${rows || '<tr><td colspan="8">No unresolved issues.</td></tr>'}</tbody></table>
  <div class="proof"><strong>Tamper-Proof Verification Seal</strong><br/>Merkle Root: ${merkleRoot}<br/>Total Blocks: ${integrity.totalBlocks} · Head Hash: ${integrity.headHash}<br/>Verify publicly at GramSatya Audit &amp; Verify. Any edit or deletion breaks this root.</div>
  <div class="sigs"><div>Ward Member / Sarpanch</div><div>Panchayat Secretary</div><div>Citizen Witness (Gram Sabha)</div></div>
  </body></html>`;
}

function readLedger() {
  if (!fs.existsSync(LEDGER_FILE)) return [];
  const raw = fs.readFileSync(LEDGER_FILE, 'utf8');
  const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0);
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      blocks.push(JSON.parse(lines[i]));
    } catch (err) {
      blocks.push({
        index: i,
        type: 'CORRUPTED_LINE',
        timestamp: null,
        issueId: null,
        actorRole: 'unknown',
        actorId: 'unknown',
        payload: { rawLine: lines[i], parseError: err.message },
        prevHash: '',
        hash: 'INVALID_JSON'
      });
    }
  }
  return blocks;
}

function appendBlock({ type, issueId, actorRole, actorId, payload, timestamp }) {
  const blocks = readLedger();
  const prev = blocks.length > 0 ? blocks[blocks.length - 1] : null;
  const blockWithoutHash = {
    index: blocks.length,
    timestamp: timestamp || new Date().toISOString(),
    type,
    issueId,
    actorRole,
    actorId,
    payload,
    prevHash: prev ? prev.hash : '0'.repeat(64)
  };
  const hash = computeBlockHash(blockWithoutHash);
  const block = { ...blockWithoutHash, hash };
  fs.appendFileSync(LEDGER_FILE, JSON.stringify(block) + '\n', 'utf8');
  return block;
}

function saveSvgEvidence(name, svgMarkup) {
  const buffer = Buffer.from(svgMarkup, 'utf8');
  const digest = sha256(buffer);
  const filename = `${digest}.svg`;
  const target = path.join(UPLOADS_DIR, filename);
  if (!fs.existsSync(target)) {
    fs.writeFileSync(target, buffer);
  }
  return { filename, photoHash: digest, mime: 'image/svg+xml', sizeBytes: buffer.length, label: name };
}

function saveDataUrlEvidence(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const match = dataUrl.match(/^data:(image\/(?:jpeg|jpg|png|webp|svg\+xml));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) {
    throw new Error('Invalid image format. Please attach a JPEG, PNG, WebP, or SVG image.');
  }
  const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (buffer.length > 3 * 1024 * 1024) {
    throw new Error('Image exceeds 3 MB limit after compression.');
  }
  const extMap = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/svg+xml': 'svg'
  };
  const digest = sha256(buffer);
  const filename = `${digest}.${extMap[mime] || 'jpg'}`;
  const target = path.join(UPLOADS_DIR, filename);
  if (!fs.existsSync(target)) {
    fs.writeFileSync(target, buffer);
  }
  return { filename, photoHash: digest, mime, sizeBytes: buffer.length };
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildEvidenceSvg({ title, subtitle, bg1, bg2, accent, scene }) {
  const safeTitle = escapeXml(title);
  const safeSubtitle = escapeXml(subtitle);
  const scenes = {
    road: `
      <rect x="0" y="210" width="640" height="190" fill="#5b5750"/>
      <path d="M180 210 L460 210 L620 400 L20 400 Z" fill="#46433e"/>
      <line x1="320" y1="220" x2="320" y2="390" stroke="#e5e0d5" stroke-width="6" stroke-dasharray="22 18"/>
      <ellipse cx="290" cy="308" rx="95" ry="34" fill="#2c2926"/>
      <ellipse cx="290" cy="312" rx="76" ry="23" fill="#6b5c4d"/>
      <ellipse cx="290" cy="313" rx="64" ry="17" fill="#526a73" opacity="0.88"/>
      <ellipse cx="420" cy="350" rx="58" ry="19" fill="#2c2926"/>
      <ellipse cx="420" cy="353" rx="45" ry="13" fill="#5f5244"/>
      <circle cx="95" cy="180" r="38" fill="#3f6a3f"/>
      <rect x="89" y="205" width="12" height="36" fill="#5d422d"/>
      <circle cx="545" cy="175" r="44" fill="#365c36"/>
      <rect x="538" y="205" width="14" height="38" fill="#5d422d"/>
    `,
    water: `
      <rect x="0" y="260" width="640" height="140" fill="#7c6d56"/>
      <rect x="195" y="130" width="110" height="170" rx="10" fill="#cbd5e1" stroke="#475569" stroke-width="4"/>
      <rect x="180" y="116" width="140" height="22" rx="6" fill="#64748b"/>
      <rect x="305" y="180" width="80" height="16" fill="#94a3b8"/>
      <path d="M385 188 L398 188 L398 208 L382 208 Z" fill="#64748b"/>
      <ellipse cx="390" cy="240" rx="4" ry="9" fill="#38bdf8" opacity="0.45"/>
      <path d="M100 310 L170 310 L160 365 L110 365 Z" fill="#d97706"/>
      <path d="M225 320 L290 320 L282 372 L233 372 Z" fill="#0284c7"/>
      <path d="M430 308 L498 308 L488 368 L440 368 Z" fill="#16a34a"/>
      <path d="M518 320 L576 320 L568 370 L526 370 Z" fill="#be123c"/>
    `,
    power: `
      <rect x="0" y="270" width="640" height="130" fill="#6b7f58"/>
      <rect x="260" y="110" width="120" height="150" fill="#475569" rx="6"/>
      <rect x="235" y="260" width="170" height="20" fill="#334155"/>
      <rect x="275" y="135" width="90" height="58" fill="#1e293b"/>
      <line x1="285" y1="135" x2="285" y2="95" stroke="#94a3b8" stroke-width="6"/>
      <line x1="320" y1="135" x2="320" y2="95" stroke="#94a3b8" stroke-width="6"/>
      <line x1="355" y1="135" x2="355" y2="95" stroke="#94a3b8" stroke-width="6"/>
      <path d="M0 95 Q160 130 285 95" fill="none" stroke="#1f2937" stroke-width="4"/>
      <path d="M355 95 Q500 120 640 85" fill="none" stroke="#1f2937" stroke-width="4"/>
      <polygon points="322,148 302,175 318,175 308,200 340,168 324,168" fill="#facc15"/>
      <rect x="130" y="175" width="95" height="95" fill="#94a3b8" opacity="0.6"/>
      <polygon points="120,175 178,138 235,175" fill="#7c2d12" opacity="0.7"/>
    `,
    drainage: `
      <rect x="0" y="210" width="640" height="190" fill="#857b6c"/>
      <rect x="0" y="255" width="640" height="82" fill="#4b5145"/>
      <rect x="0" y="248" width="640" height="14" fill="#a8a29e"/>
      <rect x="0" y="330" width="640" height="16" fill="#a8a29e"/>
      <path d="M0 296 Q90 280 180 298 T360 294 T540 302 L640 296 L640 330 L0 330 Z" fill="#5c6340"/>
      <rect x="120" y="274" width="38" height="24" rx="5" fill="#e5e7eb" transform="rotate(-12 139 286)"/>
      <circle cx="290" cy="288" r="14" fill="#d97706" opacity="0.85"/>
      <rect x="405" y="268" width="52" height="22" rx="6" fill="#cbd5e1" transform="rotate(8 431 279)"/>
      <rect x="70" y="135" width="160" height="113" fill="#e7e5e4"/>
      <rect x="115" y="182" width="44" height="66" fill="#78350f"/>
      <rect x="330" y="145" width="180" height="103" fill="#d6d3d1"/>
    `,
    drainage_fixed: `
      <rect x="0" y="210" width="640" height="190" fill="#7e8474"/>
      <rect x="0" y="252" width="640" height="84" fill="#cbd5e1"/>
      <line x1="128" y1="252" x2="128" y2="336" stroke="#94a3b8" stroke-width="3"/>
      <line x1="256" y1="252" x2="256" y2="336" stroke="#94a3b8" stroke-width="3"/>
      <line x1="384" y1="252" x2="384" y2="336" stroke="#94a3b8" stroke-width="3"/>
      <line x1="512" y1="252" x2="512" y2="336" stroke="#94a3b8" stroke-width="3"/>
      <rect x="0" y="246" width="640" height="12" fill="#64748b"/>
      <rect x="70" y="135" width="160" height="111" fill="#e7e5e4"/>
      <rect x="115" y="180" width="44" height="66" fill="#78350f"/>
      <rect x="330" y="145" width="180" height="101" fill="#d6d3d1"/>
      <circle cx="560" cy="294" r="32" fill="#16a34a" opacity="0.9"/>
      <path d="M545 294 L556 306 L577 282" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>
    `,
    ration: `
      <rect x="0" y="260" width="640" height="140" fill="#9c8a72"/>
      <rect x="120" y="120" width="400" height="150" fill="#fef3c7" stroke="#b45309" stroke-width="4"/>
      <rect x="108" y="106" width="424" height="32" fill="#166534"/>
      <rect x="200" y="168" width="240" height="102" fill="#475569"/>
      <line x1="200" y1="194" x2="440" y2="194" stroke="#64748b" stroke-width="3"/>
      <line x1="200" y1="220" x2="440" y2="220" stroke="#64748b" stroke-width="3"/>
      <line x1="200" y1="246" x2="440" y2="246" stroke="#64748b" stroke-width="3"/>
      <rect x="255" y="205" width="130" height="36" rx="4" fill="#dc2626"/>
      <text x="320" y="229" text-anchor="middle" fill="#fff" font-size="18" font-family="sans-serif" font-weight="700">CLOSED</text>
    `,
    health: `
      <rect x="0" y="260" width="640" height="140" fill="#6d825e"/>
      <rect x="130" y="110" width="380" height="160" fill="#f8fafc" stroke="#cbd5e1" stroke-width="4"/>
      <rect x="115" y="96" width="410" height="24" fill="#0f766e"/>
      <rect x="292" y="182" width="56" height="88" fill="#0f766e"/>
      <rect x="165" y="150" width="68" height="54" fill="#bae6fd" stroke="#64748b" stroke-width="3"/>
      <rect x="407" y="150" width="68" height="54" fill="#bae6fd" stroke="#64748b" stroke-width="3"/>
      <rect x="307" y="130" width="26" height="40" fill="#dc2626"/>
      <rect x="296" y="141" width="48" height="18" fill="#dc2626"/>
    `,
    health_fixed: `
      <rect x="0" y="260" width="640" height="140" fill="#6d825e"/>
      <rect x="130" y="110" width="380" height="160" fill="#f8fafc" stroke="#16a34a" stroke-width="4"/>
      <rect x="115" y="96" width="410" height="24" fill="#15803d"/>
      <rect x="292" y="182" width="56" height="88" fill="#0f766e"/>
      <rect x="165" y="150" width="68" height="54" fill="#fef08a" stroke="#64748b" stroke-width="3"/>
      <rect x="407" y="150" width="68" height="54" fill="#fef08a" stroke="#64748b" stroke-width="3"/>
      <rect x="307" y="130" width="26" height="40" fill="#dc2626"/>
      <rect x="296" y="141" width="48" height="18" fill="#dc2626"/>
      <circle cx="560" cy="295" r="32" fill="#16a34a"/>
      <path d="M545 295 L556 307 L577 283" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>
    `,
    school_after_fake: `
      <rect x="0" y="210" width="640" height="190" fill="#5b5750"/>
      <path d="M180 210 L460 210 L620 400 L20 400 Z" fill="#46433e"/>
      <ellipse cx="300" cy="312" rx="88" ry="30" fill="#7c6345"/>
      <ellipse cx="300" cy="315" rx="72" ry="20" fill="#927551"/>
      <ellipse cx="420" cy="350" rx="52" ry="18" fill="#6d573e"/>
      <rect x="225" y="276" width="150" height="10" rx="4" fill="#9ca3af" opacity="0.5"/>
    `
  };

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400" width="640" height="400">
    <defs>
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${bg1}"/>
        <stop offset="100%" stop-color="${bg2}"/>
      </linearGradient>
    </defs>
    <rect width="640" height="400" fill="url(#sky)"/>
    ${scenes[scene] || scenes.road}
    <rect x="0" y="0" width="640" height="58" fill="#0f172a" opacity="0.68"/>
    <circle cx="28" cy="29" r="9" fill="${accent}"/>
    <text x="48" y="26" fill="#ffffff" font-family="system-ui, sans-serif" font-size="16" font-weight="700">${safeTitle}</text>
    <text x="48" y="45" fill="#e2e8f0" font-family="system-ui, sans-serif" font-size="12">${safeSubtitle}</text>
    <rect x="0" y="366" width="640" height="34" fill="#0f172a" opacity="0.72"/>
    <text x="18" y="388" fill="#bbf7d0" font-family="monospace" font-size="11">GRAMSATYA GEO-EVIDENCE • HASH-SEALED SAMPLE</text>
  </svg>`;
}

function seedLedgerIfEmpty() {
  if (fs.existsSync(LEDGER_FILE) && readLedger().length > 0) return;
  if (fs.existsSync(LEDGER_FILE)) fs.unlinkSync(LEDGER_FILE);
  if (fs.existsSync(BACKUP_FILE)) fs.unlinkSync(BACKUP_FILE);

  const now = Date.now();
  const day = 86400000;
  const isoDaysAgo = d => new Date(now - d * day).toISOString();

  // Genesis block
  appendBlock({
    type: 'GENESIS',
    issueId: 'SYSTEM',
    actorRole: 'system',
    actorId: 'gramsatya-root',
    timestamp: isoDaysAgo(22),
    payload: {
      network: 'GramSatya Public Village Ledger',
      region: 'Suryapet District, Telangana',
      rule: 'Append-only SHA-256 chain. Officials cannot edit or delete complaints. Closures require 3 independent villager verifications.'
    }
  });

  // Issue 1: Road (DISPUTED - official tried to mark fixed with mud patch!)
  const roadBefore = saveSvgEvidence('road-before', buildEvidenceSvg({
    title: 'Main Approach Road — Deep Potholes',
    subtitle: 'Rampur Village • 17.1412° N, 79.6224° E',
    bg1: '#bae6fd', bg2: '#f0f9ff', accent: '#dc2626', scene: 'road'
  }));
  const roadAfterFake = saveSvgEvidence('road-after-fake', buildEvidenceSvg({
    title: 'Official Claimed Fix — Loose Mud Patch',
    subtitle: 'Submitted by R&B Field Officer • Disputed by Villagers',
    bg1: '#cbd5e1', bg2: '#f1f5f9', accent: '#f59e0b', scene: 'school_after_fake'
  }));

  appendBlock({
    type: 'REPORT',
    issueId: 'GS-1001',
    actorRole: 'villager',
    actorId: sha256('seed-villager-a'),
    timestamp: isoDaysAgo(16),
    payload: {
      title: 'Main approach road washed out near bus stop',
      description: 'Three large water-filled potholes block ambulances, school autos, and grain tractors for the last 4 months. Two bike riders fell last week.',
      category: 'road',
      village: 'Rampur',
      mandal: 'Atmakur',
      district: 'Suryapet',
      state: 'Telangana',
      gps: { lat: 17.1412, lng: 79.6224, accuracyM: 9, mapX: 28, mapY: 36 },
      anonymous: false,
      reporterLabel: 'Ramesh K. (Ward 3)',
      viaVolunteer: false,
      photo: roadBefore
    }
  });
  appendBlock({
    type: 'UPVOTE',
    issueId: 'GS-1001',
    actorRole: 'villager',
    actorId: sha256('seed-villager-b'),
    timestamp: isoDaysAgo(15),
    payload: { note: 'School bus got stuck here yesterday.' }
  });
  appendBlock({
    type: 'UPVOTE',
    issueId: 'GS-1001',
    actorRole: 'villager',
    actorId: sha256('seed-villager-c'),
    timestamp: isoDaysAgo(14),
    payload: { note: 'Need proper BT/CC tarmac patch.' }
  });
  appendBlock({
    type: 'OFFICIAL_UPDATE',
    issueId: 'GS-1001',
    actorRole: 'official',
    actorId: 'off-rb-04',
    timestamp: isoDaysAgo(4),
    payload: {
      officialName: 'R&B Assistant Engineer',
      status: 'PENDING_VERIFICATION',
      note: 'Potholes filled and levelled. Requesting closure.',
      photo: roadAfterFake
    }
  });
  appendBlock({
    type: 'DISPUTE',
    issueId: 'GS-1001',
    actorRole: 'villager',
    actorId: sha256('seed-villager-d'),
    timestamp: isoDaysAgo(3),
    payload: {
      reason: 'Only dumped loose mud without roller or gravel. After one light rain it became worse mudpit. Do not close!'
    }
  });

  // Issue 2: Drinking Water (ESCALATED - overdue > SLA, anonymous!)
  const waterBefore = saveSvgEvidence('water-before', buildEvidenceSvg({
    title: 'Ward 5 Overhead Tank Dry for 9 Days',
    subtitle: 'Rampur Village • 17.1438° N, 79.6261° E',
    bg1: '#fef3c7', bg2: '#fffbeb', accent: '#dc2626', scene: 'water'
  }));
  appendBlock({
    type: 'REPORT',
    issueId: 'GS-1002',
    actorRole: 'volunteer',
    actorId: sha256('seed-volunteer-1'),
    timestamp: isoDaysAgo(9),
    payload: {
      title: 'No Mission Bhagiratha drinking water in Ward 5',
      description: 'Main feeder valve broken near Hanuman temple. 65 families walking 1.4 km daily to the handpump. Reported on behalf of elderly residents.',
      category: 'water',
      village: 'Rampur',
      mandal: 'Atmakur',
      district: 'Suryapet',
      state: 'Telangana',
      gps: { lat: 17.1438, lng: 79.6261, accuracyM: 7, mapX: 66, mapY: 28 },
      anonymous: true,
      reporterLabel: 'Anonymous Villager',
      viaVolunteer: true,
      volunteerLabel: 'Youth Sahayak Desk #2',
      photo: waterBefore
    }
  });
  appendBlock({
    type: 'UPVOTE',
    issueId: 'GS-1002',
    actorRole: 'villager',
    actorId: sha256('seed-villager-e'),
    timestamp: isoDaysAgo(8),
    payload: { note: 'Same issue in East lane.' }
  });
  appendBlock({
    type: 'ESCALATE',
    issueId: 'GS-1002',
    actorRole: 'system',
    actorId: 'sla-watchdog',
    timestamp: isoDaysAgo(5),
    payload: { level: 1, reason: 'SLA of 3 days breached with no official response.' }
  });
  appendBlock({
    type: 'ESCALATE',
    issueId: 'GS-1002',
    actorRole: 'system',
    actorId: 'sla-watchdog',
    timestamp: isoDaysAgo(2),
    payload: { level: 2, reason: 'Escalated to District Collector after Mandal inaction.' }
  });

  // Issue 3: Drainage (PENDING_VERIFICATION — 2/3 villagers verified, 1 more closes it!)
  const drainBefore = saveSvgEvidence('drain-before', buildEvidenceSvg({
    title: 'Blocked Side Drain Overflowing onto Street',
    subtitle: 'Lakshmapur Hamlet • 17.1391° N, 79.6245° E',
    bg1: '#d6d3d1', bg2: '#f5f5f4', accent: '#ea580c', scene: 'drainage'
  }));
  const drainAfter = saveSvgEvidence('drain-after', buildEvidenceSvg({
    title: 'Desilted Drain & Concrete Slab Cover Installed',
    subtitle: 'Submitted by Panchayat Sanitation Team',
    bg1: '#bbf7d0', bg2: '#f0fdf4', accent: '#16a34a', scene: 'drainage_fixed'
  }));
  appendBlock({
    type: 'REPORT',
    issueId: 'GS-1003',
    actorRole: 'villager',
    actorId: sha256('seed-villager-f'),
    timestamp: isoDaysAgo(11),
    payload: {
      title: 'Clogged street drain causing mosquito breeding',
      description: 'Open drain near Anganwadi school overflowing with dirty water every morning. Children have to jump across.',
      category: 'drainage',
      village: 'Lakshmapur',
      mandal: 'Atmakur',
      district: 'Suryapet',
      state: 'Telangana',
      gps: { lat: 17.1391, lng: 79.6245, accuracyM: 11, mapX: 46, mapY: 64 },
      anonymous: false,
      reporterLabel: 'Lakshmi Devi',
      viaVolunteer: false,
      photo: drainBefore
    }
  });
  appendBlock({
    type: 'OFFICIAL_UPDATE',
    issueId: 'GS-1003',
    actorRole: 'official',
    actorId: 'off-san-02',
    timestamp: isoDaysAgo(2),
    payload: {
      officialName: 'Panchayat Secretary',
      status: 'PENDING_VERIFICATION',
      note: 'Drain fully desilted and 4 precast concrete slabs laid in front of Anganwadi.',
      photo: drainAfter
    }
  });
  appendBlock({
    type: 'VERIFY_FIX',
    issueId: 'GS-1003',
    actorRole: 'villager',
    actorId: sha256('seed-villager-g'),
    timestamp: isoDaysAgo(1),
    payload: { note: 'Saw it this morning, water is flowing smoothly now.' }
  });
  appendBlock({
    type: 'VERIFY_FIX',
    issueId: 'GS-1003',
    actorRole: 'villager',
    actorId: sha256('seed-villager-h'),
    timestamp: new Date(now - 12 * 3600000).toISOString(),
    payload: { note: 'Confirmed — slabs are firmly placed.' }
  });

  // Issue 4: Electricity Transformer (OPEN - fresh high urgency)
  const powerBefore = saveSvgEvidence('power-before', buildEvidenceSvg({
    title: 'Low-Voltage / Burnt Transformer Near Fields',
    subtitle: 'Rampur South • 17.1380° N, 79.6199° E',
    bg1: '#dbeafe', bg2: '#eff6ff', accent: '#dc2626', scene: 'power'
  }));
  appendBlock({
    type: 'REPORT',
    issueId: 'GS-1004',
    actorRole: 'villager',
    actorId: sha256('seed-villager-i'),
    timestamp: isoDaysAgo(1.5),
    payload: {
      title: '100 kVA transformer sparking — borewells shut off',
      description: 'Insulation coil burnt out during night surge. 18 paddy farmers cannot irrigate crops for 2 days.',
      category: 'power',
      village: 'Rampur',
      mandal: 'Atmakur',
      district: 'Suryapet',
      state: 'Telangana',
      gps: { lat: 17.138, lng: 79.6199, accuracyM: 6, mapX: 22, mapY: 74 },
      anonymous: false,
      reporterLabel: 'Venkat Reddy',
      viaVolunteer: false,
      photo: powerBefore
    }
  });
  appendBlock({
    type: 'OFFICIAL_UPDATE',
    issueId: 'GS-1004',
    actorRole: 'official',
    actorId: 'off-elec-01',
    timestamp: new Date(now - 14 * 3600000).toISOString(),
    payload: {
      officialName: 'Transco Lineman Office',
      status: 'IN_PROGRESS',
      note: 'Spare transformer requested from Suryapet sub-station store.'
    }
  });

  // Issue 5: Ration Shop (OPEN - anonymous whistleblower)
  const rationBefore = saveSvgEvidence('ration-before', buildEvidenceSvg({
    title: 'Fair Price Ration Shop Closed During Hours',
    subtitle: 'Kondapur • 17.1455° N, 79.6215° E',
    bg1: '#fed7aa', bg2: '#fff7ed', accent: '#b45309', scene: 'ration'
  }));
  appendBlock({
    type: 'REPORT',
    issueId: 'GS-1005',
    actorRole: 'villager',
    actorId: sha256('seed-villager-j'),
    timestamp: isoDaysAgo(6),
    payload: {
      title: 'Ration shop closed 4 days in a row & short-weighing rice',
      description: 'Families returning empty-handed during distribution week. Digital scale shows 100-200g less per 5 kg bag.',
      category: 'ration',
      village: 'Kondapur',
      mandal: 'Atmakur',
      district: 'Suryapet',
      state: 'Telangana',
      gps: { lat: 17.1455, lng: 79.6215, accuracyM: 12, mapX: 78, mapY: 60 },
      anonymous: true,
      reporterLabel: 'Anonymous Villager',
      viaVolunteer: false,
      photo: rationBefore
    }
  });

  // Issue 6: Primary Health Center (VERIFIED_CLOSED — success story!)
  const healthBefore = saveSvgEvidence('health-before', buildEvidenceSvg({
    title: 'PHC Solar Lights & Vaccine Fridge Off',
    subtitle: 'Rampur • 17.1422° N, 79.6282° E',
    bg1: '#e2e8f0', bg2: '#f8fafc', accent: '#0f766e', scene: 'health'
  }));
  const healthAfter = saveSvgEvidence('health-after', buildEvidenceSvg({
    title: 'Battery Bank Replaced & Verified Working',
    subtitle: 'Verified by 3 Independent Villagers',
    bg1: '#bbf7d0', bg2: '#ecfdf5', accent: '#16a34a', scene: 'health_fixed'
  }));
  appendBlock({
    type: 'REPORT',
    issueId: 'GS-1006',
    actorRole: 'villager',
    actorId: sha256('seed-villager-k'),
    timestamp: isoDaysAgo(14),
    payload: {
      title: 'PHC night lights & vaccine cold-chain backup failed',
      description: 'Inverter batteries dead for a week, making night deliveries unsafe for pregnant women.',
      category: 'health',
      village: 'Rampur',
      mandal: 'Atmakur',
      district: 'Suryapet',
      state: 'Telangana',
      gps: { lat: 17.1422, lng: 79.6282, accuracyM: 8, mapX: 48, mapY: 22 },
      anonymous: false,
      reporterLabel: 'Anitha M.',
      viaVolunteer: false,
      photo: healthBefore
    }
  });
  appendBlock({
    type: 'OFFICIAL_UPDATE',
    issueId: 'GS-1006',
    actorRole: 'official',
    actorId: 'off-hlth-01',
    timestamp: isoDaysAgo(10),
    payload: {
      officialName: 'District Health Officer',
      status: 'PENDING_VERIFICATION',
      note: 'Two new 150Ah batteries installed and tested with cold-chain thermometer.',
      photo: healthAfter
    }
  });
  appendBlock({
    type: 'VERIFY_FIX',
    issueId: 'GS-1006',
    actorRole: 'villager',
    actorId: sha256('seed-villager-l'),
    timestamp: isoDaysAgo(9),
    payload: { note: 'Visited at 8 PM — corridor lights working brightly.' }
  });
  appendBlock({
    type: 'VERIFY_FIX',
    issueId: 'GS-1006',
    actorRole: 'villager',
    actorId: sha256('seed-villager-m'),
    timestamp: isoDaysAgo(8),
    payload: { note: 'Nurse confirmed fridge held 4°C all night.' }
  });
  appendBlock({
    type: 'VERIFY_FIX',
    issueId: 'GS-1006',
    actorRole: 'villager',
    actorId: sha256('seed-villager-n'),
    timestamp: isoDaysAgo(7),
    payload: { note: 'Confirmed working properly.' }
  });
}

function verifyLedgerIntegrity() {
  const blocks = readLedger();
  const issues = [];
  let valid = true;

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.type === 'CORRUPTED_LINE') {
      valid = false;
      issues.push({
        blockIndex: i,
        reason: 'Malformed JSON line in ledger file (possible manual edit)',
        expected: 'Valid JSON block',
        actual: 'Unparseable line'
      });
      continue;
    }
    const expectedPrev = i === 0 ? '0'.repeat(64) : blocks[i - 1].hash;
    if (b.prevHash !== expectedPrev) {
      valid = false;
      issues.push({
        blockIndex: i,
        issueId: b.issueId,
        reason: 'Broken chain link (prevHash does not match previous block hash)',
        expected: expectedPrev.slice(0, 16) + '…',
        actual: (b.prevHash || '').slice(0, 16) + '…'
      });
    }
    const { hash, ...withoutHash } = b;
    const recomputed = computeBlockHash(withoutHash);
    if (hash !== recomputed) {
      valid = false;
      issues.push({
        blockIndex: i,
        issueId: b.issueId,
        reason: 'Block data tampered (SHA-256 content hash mismatch)',
        expected: recomputed.slice(0, 16) + '…',
        actual: (hash || '').slice(0, 16) + '…'
      });
    }
    // Check evidence photo integrity on disk if present
    if (b.payload && b.payload.photo && b.payload.photo.filename && b.payload.photo.photoHash) {
      const safeName = path.basename(b.payload.photo.filename);
      const photoPath = path.join(UPLOADS_DIR, safeName);
      if (!fs.existsSync(photoPath)) {
        valid = false;
        issues.push({
          blockIndex: i,
          issueId: b.issueId,
          reason: `Evidence photo missing from disk (${safeName})`,
          expected: b.payload.photo.photoHash.slice(0, 16) + '…',
          actual: 'MISSING'
        });
      } else {
        const fileHash = sha256(fs.readFileSync(photoPath));
        if (fileHash !== b.payload.photo.photoHash) {
          valid = false;
          issues.push({
            blockIndex: i,
            issueId: b.issueId,
            reason: `Evidence photo modified on disk (${safeName})`,
            expected: b.payload.photo.photoHash.slice(0, 16) + '…',
            actual: fileHash.slice(0, 16) + '…'
          });
        }
      }
    }
  }

  return {
    valid,
    totalBlocks: blocks.length,
    headHash: blocks.length ? blocks[blocks.length - 1].hash : null,
    checkedAt: new Date().toISOString(),
    hasTamperBackup: fs.existsSync(BACKUP_FILE),
    issues
  };
}

function projectState(blocks) {
  const map = new Map();
  const now = Date.now();

  for (const b of blocks) {
    if (b.type === 'GENESIS' || b.type === 'CORRUPTED_LINE') continue;
    const id = b.issueId;
    if (b.type === 'REPORT') {
      const p = b.payload || {};
      const slaDays = CATEGORY_SLA_DAYS[p.category] || 7;
      map.set(id, {
        id,
        title: p.title || 'Untitled issue',
        description: p.description || '',
        category: p.category || 'road',
        department: CATEGORY_DEPARTMENTS[p.category] || 'General Administration',
        village: p.village || 'Rampur',
        mandal: p.mandal || 'Atmakur',
        district: p.district || 'Suryapet',
        state: p.state || 'Telangana',
        gps: p.gps || { lat: 17.141, lng: 79.622, accuracyM: 10, mapX: 50, mapY: 50 },
        anonymous: Boolean(p.anonymous),
        reporterLabel: p.anonymous ? 'Anonymous Villager' : (p.reporterLabel || 'Villager'),
        viaVolunteer: Boolean(p.viaVolunteer),
        volunteerLabel: p.volunteerLabel || null,
        reporterId: b.actorId,
        createdAt: b.timestamp,
        updatedAt: b.timestamp,
        slaDays,
        beforePhoto: p.photo || null,
        afterPhoto: null,
        status: 'OPEN',
        escalationLevel: 0,
        upvoters: new Set(),
        verifiers: new Set(),
        disputers: new Set(),
        disputeCount: 0,
        officialUpdates: 0,
        genesisBlockIndex: b.index,
        genesisHash: b.hash,
        latestHash: b.hash,
        history: [b]
      });
      continue;
    }

    const item = map.get(id);
    if (!item) continue;
    item.history.push(b);
    item.updatedAt = b.timestamp;
    item.latestHash = b.hash;

    if (b.type === 'UPVOTE') {
      item.upvoters.add(b.actorId);
    } else if (b.type === 'OFFICIAL_UPDATE') {
      item.officialUpdates += 1;
      const st = (b.payload && b.payload.status) || 'IN_PROGRESS';
      if (b.payload && b.payload.photo) {
        item.afterPhoto = b.payload.photo;
      }
      if (st === 'PENDING_VERIFICATION') {
        item.status = 'PENDING_VERIFICATION';
        item.verifiers = new Set(); // reset confirmations for each new fix submission
      } else if (item.status !== 'VERIFIED_CLOSED' && item.status !== 'DISPUTED') {
        item.status = st === 'ACKNOWLEDGED' ? 'ACKNOWLEDGED' : 'IN_PROGRESS';
      }
    } else if (b.type === 'VERIFY_FIX') {
      if (item.status === 'PENDING_VERIFICATION' || item.status === 'DISPUTED') {
        item.verifiers.add(b.actorId);
        if (item.verifiers.size >= REQUIRED_VERIFICATIONS) {
          item.status = 'VERIFIED_CLOSED';
        }
      }
    } else if (b.type === 'DISPUTE') {
      item.disputers.add(b.actorId);
      item.disputeCount += 1;
      item.status = 'DISPUTED';
      item.verifiers = new Set();
      if (item.escalationLevel < ESCALATION_LEVELS.length - 1) {
        item.escalationLevel += 1;
      }
    } else if (b.type === 'ESCALATE') {
      const requested = b.payload && typeof b.payload.level === 'number'
        ? b.payload.level
        : item.escalationLevel + 1;
      item.escalationLevel = Math.min(ESCALATION_LEVELS.length - 1, Math.max(item.escalationLevel, requested));
      if (item.status === 'OPEN' || item.status === 'ACKNOWLEDGED' || item.status === 'IN_PROGRESS') {
        item.status = 'ESCALATED';
      }
    }
  }

  const issues = [];
  for (const item of map.values()) {
    const ageMs = Math.max(0, now - new Date(item.createdAt).getTime());
    const ageDays = Number((ageMs / 86400000).toFixed(1));
    const overdueDays = item.status === 'VERIFIED_CLOSED'
      ? 0
      : Math.max(0, Number((ageDays - item.slaDays).toFixed(1)));
    const slaProgressPct = item.status === 'VERIFIED_CLOSED'
      ? 100
      : Math.min(100, Math.round((ageDays / item.slaDays) * 100));

    const isOverdue = overdueDays > 0 && item.status !== 'VERIFIED_CLOSED';
    const targetLevelBySla = item.slaDays > 0
      ? Math.min(ESCALATION_LEVELS.length - 1, Math.floor(ageDays / item.slaDays))
      : 0;

    issues.push({
      id: item.id,
      title: item.title,
      description: item.description,
      category: item.category,
      department: item.department,
      village: item.village,
      mandal: item.mandal,
      district: item.district,
      state: item.state,
      gps: item.gps,
      anonymous: item.anonymous,
      reporterLabel: item.reporterLabel,
      viaVolunteer: item.viaVolunteer,
      volunteerLabel: item.volunteerLabel,
      viaChannel: (item.history[0]?.payload?.viaChannel) || 'APP',
      reporterId: item.reporterId,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      ageDays,
      slaDays: item.slaDays,
      overdueDays,
      slaProgressPct,
      isOverdue,
      needsAutoEscalation: item.status !== 'VERIFIED_CLOSED' && targetLevelBySla > item.escalationLevel,
      recommendedEscalationLevel: targetLevelBySla,
      beforePhoto: item.beforePhoto,
      afterPhoto: item.afterPhoto,
      status: item.status,
      escalationLevel: item.escalationLevel,
      escalationLabel: ESCALATION_LEVELS[item.escalationLevel],
      upvoteCount: item.upvoters.size,
      upvoterIds: Array.from(item.upvoters),
      verificationCount: item.verifiers.size,
      verifierIds: Array.from(item.verifiers),
      requiredVerifications: REQUIRED_VERIFICATIONS,
      disputeCount: item.disputeCount,
      disputerIds: Array.from(item.disputers),
      officialUpdates: item.officialUpdates,
      genesisBlockIndex: item.genesisBlockIndex,
      genesisHash: item.genesisHash,
      latestHash: item.latestHash,
      history: item.history
    });
  }

  // Sort: Disputed / Escalated / Overdue first, then newest
  const rank = { DISPUTED: 0, ESCALATED: 1, PENDING_VERIFICATION: 2, OPEN: 3, ACKNOWLEDGED: 3, IN_PROGRESS: 3, VERIFIED_CLOSED: 5 };
  issues.sort((a, b) => {
    const rDiff = (rank[a.status] ?? 4) - (rank[b.status] ?? 4);
    if (rDiff !== 0) return rDiff;
    return b.overdueDays - a.overdueDays || new Date(b.createdAt) - new Date(a.createdAt);
  });

  // Department accountability scorecards
  const deptMap = new Map();
  for (const iss of issues) {
    if (!deptMap.has(iss.department)) {
      deptMap.set(iss.department, {
        department: iss.department,
        total: 0,
        verifiedClosed: 0,
        pendingVerification: 0,
        disputed: 0,
        overdue: 0,
        escalated: 0
      });
    }
    const d = deptMap.get(iss.department);
    d.total += 1;
    if (iss.status === 'VERIFIED_CLOSED') d.verifiedClosed += 1;
    if (iss.status === 'PENDING_VERIFICATION') d.pendingVerification += 1;
    if (iss.status === 'DISPUTED') d.disputed += 1;
    if (iss.isOverdue) d.overdue += 1;
    if (iss.escalationLevel >= 1 && iss.status !== 'VERIFIED_CLOSED') d.escalated += 1;
  }

  const departmentStats = Array.from(deptMap.values()).map(d => {
    const scoreRaw = 100 - (d.disputed * 28) - (d.overdue * 16) - (d.escalated * 8) + (d.verifiedClosed * 12);
    return {
      ...d,
      trustScore: Math.max(10, Math.min(100, Math.round(scoreRaw)))
    };
  }).sort((a, b) => a.trustScore - b.trustScore);

  const summary = {
    total: issues.length,
    open: issues.filter(i => ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'].includes(i.status)).length,
    escalated: issues.filter(i => i.status === 'ESCALATED').length,
    pendingVerification: issues.filter(i => i.status === 'PENDING_VERIFICATION').length,
    disputed: issues.filter(i => i.status === 'DISPUTED').length,
    verifiedClosed: issues.filter(i => i.status === 'VERIFIED_CLOSED').length,
    overdue: issues.filter(i => i.isOverdue).length,
    anonymousCount: issues.filter(i => i.anonymous).length,
    escalationFunnel: ESCALATION_LEVELS.map((label, level) => ({
      level,
      label,
      count: issues.filter(i => i.escalationLevel === level && i.status !== 'VERIFIED_CLOSED').length
    }))
  };

  return { issues, departmentStats, summary, escalationLevels: ESCALATION_LEVELS };
}

function nextIssueId(blocks) {
  let maxNum = 1000;
  for (const b of blocks) {
    if (b.issueId && /^GS-(\d+)$/.test(b.issueId)) {
      maxNum = Math.max(maxNum, Number(b.issueId.split('-')[1]));
    }
  }
  return `GS-${maxNum + 1}`;
}

function readJsonBody(req, limitBytes = 6 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('Request payload too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const str = Buffer.concat(chunks).toString('utf8');
        resolve(str ? JSON.parse(str) : {});
      } catch (err) {
        reject(new Error('Invalid JSON payload.'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function generateRtiText(issue, integrity) {
  const dateStr = new Date().toISOString().slice(0, 10);
  return [
    'APPLICATION UNDER THE RIGHT TO INFORMATION ACT, 2005 (SECTION 6(1))',
    'AND PUBLIC GRIEVANCE ESCALATION NOTICE',
    '====================================================================',
    `Date: ${dateStr}`,
    '',
    'To,',
    `The Public Information Officer (PIO) / ${issue.escalationLabel},`,
    `Department: ${issue.department}`,
    `Mandal/Block: ${issue.mandal}, District: ${issue.district}, ${issue.state}`,
    '',
    `Subject: Status, Action Taken Report & Certified Records for Grievance ${issue.id}`,
    '',
    'Sir / Madam,',
    '',
    `I am bringing to your notice a publicly logged, hash-sealed citizen grievance from ${issue.village} Village:`,
    '',
    `  Grievance ID     : ${issue.id}`,
    `  Issue Title      : ${issue.title}`,
    `  Category         : ${issue.category.toUpperCase()} (${issue.department})`,
    `  Current Status   : ${issue.status}`,
    `  Reported On      : ${issue.createdAt.slice(0, 10)} (${issue.ageDays} days ago; SLA: ${issue.slaDays} days)`,
    `  Escalation Level : Level ${issue.escalationLevel} — ${issue.escalationLabel}`,
    `  GPS Coordinates  : ${issue.gps.lat.toFixed(5)}° N, ${issue.gps.lng.toFixed(5)}° E`,
    `  Community Support: ${issue.upvoteCount} villager confirmations | ${issue.disputeCount} closure dispute(s)`,
    `  Reporter Mode    : ${issue.anonymous ? 'Anonymous Whistleblower (Identity Protected)' : issue.reporterLabel}`,
    '',
    'Description:',
    `  ${issue.description}`,
    '',
    'Tamper-Proof Cryptographic Proof (Independent Public Ledger):',
    `  Report Block Index : #${issue.genesisBlockIndex}`,
    `  Report SHA-256 Hash: ${issue.genesisHash}`,
    `  Latest Block Hash  : ${issue.latestHash}`,
    `  Evidence Photo Hash: ${issue.beforePhoto ? issue.beforePhoto.photoHash : 'N/A'}`,
    `  Ledger Integrity   : ${integrity.valid ? 'VERIFIED INTACT' : 'TAMPERING DETECTED — ESCALATE TO AUDIT'}`,
    '',
    'Information Requested Under RTI Act, 2005 (Please respond within 30 days):',
    '  1. Certified copy of the action taken report and inspection notes for this location.',
    '  2. Name and designation of the officer responsible for resolving the issue within SLA.',
    '  3. Details of any funds sanctioned, contractor work orders, and measurement book (M-Book) entries.',
    '  4. Reasons for delay / any disputed closure marked without actual completion on ground.',
    '',
    'Note: Do not edit or delete records; this grievance is mirrored in a public hash-chained ledger.',
    '',
    'Applicant Name : ___________________________ (or Civic Sahayak Representative)',
    'Contact / Post : ___________________________',
    'Signature      : ___________________________',
    '====================================================================',
    'Generated by GramSatya — Citizen-Owned Tamper-Proof Village Ledger'
  ].join('\n');
}

function escapeCsv(val) {
  const s = String(val ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;
  const method = req.method.toUpperCase();

  // Strictly block any edit/delete attempts on ledger records
  if ((method === 'PUT' || method === 'PATCH' || method === 'DELETE') && pathname.startsWith('/api/issues')) {
    return sendJson(res, 405, {
      error: 'Immutable Ledger Protection: Editing or deleting village complaints is permanently disabled.',
      hint: 'Officials may only append a new status update with proof via POST /api/issues/:id/official-update.'
    });
  }

  if (method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, service: 'gramsatya', time: new Date().toISOString() });
  }

  if (method === 'GET' && pathname === '/api/state') {
    const blocks = readLedger();
    const integrity = verifyLedgerIntegrity();
    const projected = projectState(blocks);
    const anchors = readAnchors();
    const merkleRoot = computeMerkleRoot(blocks.map(b => b.hash));
    const anchorCheck = verifyAgainstLatestAnchor(blocks);
    return sendJson(res, 200, {
      ...projected,
      integrity,
      merkleRoot,
      anchorCount: anchors.length,
      latestAnchor: anchors.length ? anchors[anchors.length - 1] : null,
      anchorCheck,
      requiredVerifications: REQUIRED_VERIFICATIONS
    });
  }

  if (method === 'GET' && pathname === '/api/merkle') {
    const blocks = readLedger();
    const merkleRoot = computeMerkleRoot(blocks.map(b => b.hash));
    const anchors = readAnchors();
    return sendJson(res, 200, {
      blockCount: blocks.length,
      headHash: blocks.length ? blocks[blocks.length - 1].hash : null,
      merkleRoot,
      anchors: [...anchors].reverse(),
      anchorCheck: verifyAgainstLatestAnchor(blocks)
    });
  }

  if (method === 'POST' && pathname === '/api/merkle/anchor') {
    const body = await readJsonBody(req);
    const integrity = verifyLedgerIntegrity();
    if (!integrity.valid) {
      return sendJson(res, 409, { error: 'Cannot anchor a tampered ledger! Restore verified integrity first.' });
    }
    const anchor = createAnchor(body.note, body.channel);
    return sendJson(res, 201, { anchor });
  }

  const proofMatch = pathname.match(/^\/api\/merkle\/proof\/(GS-\d+)$/);
  if (method === 'GET' && proofMatch) {
    const issueId = proofMatch[1];
    const blocks = readLedger();
    const reportIdx = blocks.findIndex(b => b.type === 'REPORT' && b.issueId === issueId);
    if (reportIdx === -1) return sendJson(res, 404, { error: `Issue ${issueId} not found.` });
    const hashes = blocks.map(b => b.hash);
    const merkleRoot = computeMerkleRoot(hashes);
    const proof = buildMerkleProof(hashes, reportIdx);
    return sendJson(res, 200, {
      issueId,
      blockIndex: reportIdx,
      leafHash: blocks[reportIdx].hash,
      merkleRoot,
      totalBlocks: blocks.length,
      proof
    });
  }

  if (method === 'POST' && pathname === '/api/system/auto-escalate') {
    const blocks = readLedger();
    const projected = projectState(blocks);
    const escalated = [];
    for (const iss of projected.issues) {
      if (iss.needsAutoEscalation) {
        const lvl = iss.recommendedEscalationLevel;
        const block = appendBlock({
          type: 'ESCALATE',
          issueId: iss.id,
          actorRole: 'system',
          actorId: 'sla-watchdog',
          payload: {
            level: lvl,
            targetOffice: ESCALATION_LEVELS[lvl],
            reason: `Auto-escalated by SLA Watchdog (${iss.ageDays}d elapsed vs ${iss.slaDays}d SLA).`
          }
        });
        escalated.push({ issueId: iss.id, level: lvl, targetOffice: ESCALATION_LEVELS[lvl], blockIndex: block.index });
      }
    }
    return sendJson(res, 200, { escalatedCount: escalated.length, escalated });
  }

  if (method === 'POST' && pathname === '/api/ingest/sms') {
    const body = await readJsonBody(req);
    const parsed = parseSmsMessage(body.message);
    const blocks = readLedger();
    const issueId = nextIssueId(blocks);
    const phoneMask = String(body.senderPhone || '98XXXX1234').replace(/(\d{2})\d+(\d{2})$/, '$1XXXX$2');
    const actorId = sha256(`sms:${body.senderPhone || 'anonymous-sms'}`);
    const block = appendBlock({
      type: 'REPORT',
      issueId,
      actorRole: 'villager',
      actorId,
      payload: {
        title: parsed.title,
        description: parsed.description,
        category: parsed.category,
        village: parsed.village,
        mandal: String(body.mandal || 'Atmakur').slice(0, 60),
        district: String(body.district || 'Suryapet').slice(0, 60),
        state: String(body.state || 'Telangana').slice(0, 60),
        gps: { lat: 17.1415, lng: 79.6235, accuracyM: 250, mapX: 48, mapY: 42 },
        anonymous: true,
        reporterLabel: `SMS Feature-Phone (${phoneMask})`,
        viaVolunteer: false,
        viaChannel: 'SMS',
        photo: null
      }
    });
    return sendJson(res, 201, { issueId, parsed, block });
  }

  if (method === 'GET' && pathname === '/api/export/gram-sabha') {
    const blocks = readLedger();
    const integrity = verifyLedgerIntegrity();
    const projected = projectState(blocks);
    const merkleRoot = computeMerkleRoot(blocks.map(b => b.hash));
    const html = generateGramSabhaHtml(projected, integrity, merkleRoot);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    return res.end(html);
  }

  if (method === 'GET' && pathname === '/api/ledger') {
    const blocks = readLedger();
    return sendJson(res, 200, { blocks });
  }

  if (method === 'GET' && pathname === '/api/verify') {
    return sendJson(res, 200, verifyLedgerIntegrity());
  }

  if (method === 'GET' && pathname === '/api/export/csv') {
    const blocks = readLedger();
    const { issues } = projectState(blocks);
    const headers = [
      'ID', 'Title', 'Category', 'Department', 'Village', 'Mandal', 'District', 'State',
      'Status', 'Escalation', 'AgeDays', 'SLADays', 'OverdueDays', 'Upvotes',
      'Verifications', 'Disputes', 'Anonymous', 'Lat', 'Lng', 'GenesisHash', 'LatestHash', 'BeforePhotoHash'
    ];
    const rows = issues.map(i => [
      i.id, i.title, i.category, i.department, i.village, i.mandal, i.district, i.state,
      i.status, i.escalationLabel, i.ageDays, i.slaDays, i.overdueDays, i.upvoteCount,
      i.verificationCount, i.disputeCount, i.anonymous, i.gps.lat, i.gps.lng,
      i.genesisHash, i.latestHash, i.beforePhoto ? i.beforePhoto.photoHash : ''
    ].map(escapeCsv).join(','));
    const csv = [headers.join(','), ...rows].join('\n');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="gramsatya-village-audit.csv"',
      'Cache-Control': 'no-store'
    });
    return res.end(csv);
  }

  // Create new complaint
  if (method === 'POST' && pathname === '/api/issues') {
    const body = await readJsonBody(req);
    const title = String(body.title || '').trim();
    const description = String(body.description || '').trim();
    const category = CATEGORY_DEPARTMENTS[body.category] ? body.category : 'road';
    if (!title || title.length < 4) {
      return sendJson(res, 400, { error: 'Please enter a clear issue title (at least 4 characters).' });
    }
    if (!description || description.length < 8) {
      return sendJson(res, 400, { error: 'Please describe the problem briefly (or use voice input).' });
    }

    let photo = null;
    if (body.photoDataUrl) {
      photo = saveDataUrlEvidence(body.photoDataUrl);
    }

    const blocks = readLedger();
    const issueId = nextIssueId(blocks);
    const actorToken = String(body.actorToken || 'anon-device');
    const actorId = sha256(actorToken);
    const viaVolunteer = Boolean(body.viaVolunteer);
    const anonymous = Boolean(body.anonymous);

    const block = appendBlock({
      type: 'REPORT',
      issueId,
      actorRole: viaVolunteer ? 'volunteer' : 'villager',
      actorId,
      payload: {
        title: title.slice(0, 140),
        description: description.slice(0, 1200),
        category,
        village: String(body.village || 'Rampur').trim().slice(0, 60),
        mandal: String(body.mandal || 'Atmakur').trim().slice(0, 60),
        district: String(body.district || 'Suryapet').trim().slice(0, 60),
        state: String(body.state || 'Telangana').trim().slice(0, 60),
        gps: {
          lat: Number(body.gps?.lat ?? 17.1415),
          lng: Number(body.gps?.lng ?? 79.6235),
          accuracyM: Math.round(Number(body.gps?.accuracyM ?? 10)),
          mapX: Math.max(6, Math.min(94, Number(body.gps?.mapX ?? 50))),
          mapY: Math.max(8, Math.min(92, Number(body.gps?.mapY ?? 50)))
        },
        language: String(body.language || 'en'),
        anonymous,
        reporterLabel: anonymous ? 'Anonymous Villager' : String(body.reporterLabel || 'Villager').trim().slice(0, 60),
        viaVolunteer,
        volunteerLabel: viaVolunteer ? String(body.volunteerLabel || 'Village Sahayak Volunteer').trim().slice(0, 60) : null,
        clientOfflineId: body.clientOfflineId || null,
        photo
      }
    });

    return sendJson(res, 201, { issueId, block });
  }

  // Issue sub-routes
  const issueMatch = pathname.match(/^\/api\/issues\/(GS-\d+)(?:\/([a-z-]+))?$/);
  if (issueMatch) {
    const issueId = issueMatch[1];
    const action = issueMatch[2] || '';
    const blocks = readLedger();
    const { issues } = projectState(blocks);
    const issue = issues.find(i => i.id === issueId);
    if (!issue) return sendJson(res, 404, { error: `Issue ${issueId} not found.` });

    if (method === 'GET' && action === 'rti') {
      const integrity = verifyLedgerIntegrity();
      return sendJson(res, 200, { issueId, text: generateRtiText(issue, integrity), integrity });
    }

    if (method === 'POST' && action === 'upvote') {
      const body = await readJsonBody(req);
      const actorId = sha256(String(body.actorToken || 'anon-device'));
      if (issue.upvoterIds.includes(actorId)) {
        return sendJson(res, 409, { error: 'You already confirmed facing this issue.' });
      }
      const block = appendBlock({
        type: 'UPVOTE',
        issueId,
        actorRole: 'villager',
        actorId,
        payload: { note: String(body.note || 'I am also affected by this problem.').slice(0, 240) }
      });
      return sendJson(res, 201, { block });
    }

    if (method === 'POST' && action === 'official-update') {
      const body = await readJsonBody(req);
      const status = String(body.status || 'IN_PROGRESS').toUpperCase();
      if (status === 'VERIFIED_CLOSED' || status === 'CLOSED') {
        return sendJson(res, 403, {
          error: 'Officials cannot close complaints directly. Submit PENDING_VERIFICATION with proof photo; 3 villagers must verify.'
        });
      }
      const allowed = ['ACKNOWLEDGED', 'IN_PROGRESS', 'PENDING_VERIFICATION'];
      const normalized = allowed.includes(status) ? status : 'IN_PROGRESS';
      const note = String(body.note || '').trim();
      if (!note) {
        return sendJson(res, 400, { error: 'Official update note is required for public transparency.' });
      }
      let photo = null;
      if (body.photoDataUrl) {
        photo = saveDataUrlEvidence(body.photoDataUrl);
      } else if (normalized === 'PENDING_VERIFICATION') {
        return sendJson(res, 400, { error: 'An "After" proof photo is required before requesting village verification.' });
      }
      const block = appendBlock({
        type: 'OFFICIAL_UPDATE',
        issueId,
        actorRole: 'official',
        actorId: String(body.officialId || 'off-portal-demo'),
        payload: {
          officialName: String(body.officialName || `${issue.department} Officer`).slice(0, 80),
          status: normalized,
          note: note.slice(0, 500),
          photo
        }
      });
      return sendJson(res, 201, { block });
    }

    if (method === 'POST' && action === 'verify') {
      const body = await readJsonBody(req);
      if (body.actorRole === 'official') {
        return sendJson(res, 403, { error: 'Officials cannot verify their own fix. Independent villagers must verify.' });
      }
      if (issue.status !== 'PENDING_VERIFICATION' && issue.status !== 'DISPUTED') {
        return sendJson(res, 400, { error: 'This issue is not currently awaiting fix verification.' });
      }
      const actorId = sha256(String(body.actorToken || 'anon-device'));
      if (issue.verifierIds.includes(actorId)) {
        return sendJson(res, 409, { error: 'This identity already verified the current fix attempt.' });
      }
      const block = appendBlock({
        type: 'VERIFY_FIX',
        issueId,
        actorRole: 'villager',
        actorId,
        payload: { note: String(body.note || 'Confirmed fix on ground in the village.').slice(0, 300) }
      });
      return sendJson(res, 201, { block });
    }

    if (method === 'POST' && action === 'dispute') {
      const body = await readJsonBody(req);
      const reason = String(body.reason || '').trim();
      if (!reason || reason.length < 5) {
        return sendJson(res, 400, { error: 'Please explain why the closure or work is incomplete.' });
      }
      let photo = null;
      if (body.photoDataUrl) photo = saveDataUrlEvidence(body.photoDataUrl);
      const actorId = sha256(String(body.actorToken || 'anon-device'));
      const block = appendBlock({
        type: 'DISPUTE',
        issueId,
        actorRole: body.actorRole === 'volunteer' ? 'volunteer' : 'villager',
        actorId,
        payload: { reason: reason.slice(0, 400), photo }
      });
      return sendJson(res, 201, { block });
    }

    if (method === 'POST' && action === 'escalate') {
      const body = await readJsonBody(req);
      const nextLevel = Math.min(ESCALATION_LEVELS.length - 1, issue.escalationLevel + 1);
      const block = appendBlock({
        type: 'ESCALATE',
        issueId,
        actorRole: body.actorRole || 'villager',
        actorId: sha256(String(body.actorToken || 'anon-device')),
        payload: {
          level: nextLevel,
          targetOffice: ESCALATION_LEVELS[nextLevel],
          reason: String(body.reason || 'Escalated due to delay / unresolved public grievance.').slice(0, 300)
        }
      });
      return sendJson(res, 201, { block });
    }
  }

  // Auditor Demo: Simulate a rogue official editing the database directly on disk
  if (method === 'POST' && pathname === '/api/demo/tamper') {
    if (!fs.existsSync(BACKUP_FILE)) {
      fs.copyFileSync(LEDGER_FILE, BACKUP_FILE);
    }
    const blocks = readLedger();
    const targetIdx = blocks.findIndex(b => b.type === 'REPORT' && b.issueId === 'GS-1001') !== -1
      ? blocks.findIndex(b => b.type === 'REPORT' && b.issueId === 'GS-1001')
      : blocks.findIndex(b => b.type === 'REPORT');
    if (targetIdx === -1) return sendJson(res, 400, { error: 'No complaint block to simulate tampering on.' });

    const originalDesc = blocks[targetIdx].payload.description;
    blocks[targetIdx].payload.description = '[SECRETLY EDITED BY ROGUE OFFICIAL] Minor cosmetic crack only — low priority, no urgent funds needed.';
    blocks[targetIdx].payload.title = blocks[targetIdx].payload.title.replace(/washed out/i, 'minor crack');
    fs.writeFileSync(LEDGER_FILE, blocks.map(b => JSON.stringify(b)).join('\n') + '\n', 'utf8');

    const integrity = verifyLedgerIntegrity();
    return sendJson(res, 200, {
      tamperedBlockIndex: targetIdx,
      tamperedIssueId: blocks[targetIdx].issueId,
      originalDesc,
      integrity
    });
  }

  if (method === 'POST' && pathname === '/api/demo/restore') {
    if (!fs.existsSync(BACKUP_FILE)) {
      return sendJson(res, 400, { error: 'No backup snapshot to restore.' });
    }
    fs.copyFileSync(BACKUP_FILE, LEDGER_FILE);
    fs.unlinkSync(BACKUP_FILE);
    return sendJson(res, 200, { restored: true, integrity: verifyLedgerIntegrity() });
  }

  if (method === 'POST' && pathname === '/api/demo/reset') {
    if (fs.existsSync(LEDGER_FILE)) fs.unlinkSync(LEDGER_FILE);
    if (fs.existsSync(BACKUP_FILE)) fs.unlinkSync(BACKUP_FILE);
    if (fs.existsSync(ANCHORS_FILE)) fs.unlinkSync(ANCHORS_FILE);
    seedLedgerIfEmpty();
    createAnchor('Initial village genesis snapshot', 'Public Village Notice Board');
    return sendJson(res, 200, { reset: true, integrity: verifyLedgerIntegrity() });
  }

  return sendJson(res, 404, { error: 'API route not found.' });
}

function serveFile(res, filePath) {
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=3600'
    });
    res.end(content);
  });
}

ensureDirs();
seedLedgerIfEmpty();
if (!fs.existsSync(ANCHORS_FILE)) {
  createAnchor('Initial village genesis snapshot', 'Public Village Notice Board');
}

async function requestHandler(req, res) {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (urlObj.pathname.startsWith('/api/')) {
      return await handleApi(req, res, urlObj);
    }

    if (urlObj.pathname.startsWith('/uploads/')) {
      const safeName = path.basename(decodeURIComponent(urlObj.pathname.replace('/uploads/', '')));
      const filePath = path.join(UPLOADS_DIR, safeName);
      if (!filePath.startsWith(UPLOADS_DIR)) {
        res.writeHead(403);
        return res.end('Forbidden');
      }
      return serveFile(res, filePath);
    }

    const reqPath = urlObj.pathname === '/' ? '/index.html' : decodeURIComponent(urlObj.pathname);
    const normalized = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
    const staticPath = path.join(PUBLIC_DIR, normalized);
    if (!staticPath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    if (fs.existsSync(staticPath) && fs.statSync(staticPath).isFile()) {
      return serveFile(res, staticPath);
    }
    return serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
  } catch (err) {
    console.error('[GramSatya Error]', err);
    return sendJson(res, 500, { error: err.message || 'Internal server error' });
  }
}

const server = http.createServer(requestHandler);

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`GramSatya running at http://${HOST}:${PORT}`);
    console.log(`Ledger file: ${LEDGER_FILE}`);
  });
}

module.exports = requestHandler;
