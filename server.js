/**
 * ============================================================================
 * L3 LEGAL PRACTICE MANAGEMENT & ENTERPRISE POS SUITE
 * Enterprise Full-Stack Backend Server (Node.js & Express)
 * Target Deployment: Render Cloud Hosting & TiDB Cloud Serverless (MySQL)
 * Preserves 100% of server_4.js features + SARS/LPC Tax Invoice Engine,
 * Custom Invoice Image Embedding, Inline PDF View, PDF Download & Mailgun API
 * ============================================================================
 */

const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const axios = require('axios');
const FormData = require('form-data');
const pino = require('pino');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const baileys = require('@whiskeysockets/baileys');

let PDFDocument = null;
try {
    PDFDocument = require('pdfkit');
} catch (_) {
    console.warn('[PDF] pdfkit not found; using built-in PDF-1.4 fallback generator.');
}

const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    DisconnectReason
} = baileys;
const fetchLatestWaWebVersion = baileys.fetchLatestWaWebVersion || null;

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(cors());

// --- ENVIRONMENT-DRIVEN CONFIGURATION (NO HARDCODED SECRETS) ---
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const SMS_API_KEY = process.env.SMS_API_KEY || '';
const SMS_API_SECRET = process.env.SMS_API_SECRET || '';
const FREE_FIRM_LIMIT = parseInt(process.env.FREE_FIRM_LIMIT || '19', 10);
const PUBLIC_JOB_BASE_URL = (process.env.PUBLIC_JOB_BASE_URL || '').replace(/\/+$/, '');
const PAYFAST_MERCHANT_ID = process.env.PAYFAST_MERCHANT_ID || '';
const PAYFAST_MERCHANT_KEY = process.env.PAYFAST_MERCHANT_KEY || '';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').toLowerCase();
const ADMIN_BOOTSTRAP_PASSWORD = process.env.ADMIN_BOOTSTRAP_PASSWORD || '';

// Wati Configuration
const WATI_BASE_URL = (process.env.WATI_BASE_URL || 'https://wati.io').replace(/\/+$/, '');
const WATI_API_KEY = process.env.WATI_API_KEY || '';

// Mailgun Configuration
const MAILGUN_API_KEY = process.env.MAILGUN_API_KEY || '';
const MAILGUN_DOMAIN = process.env.MAILGUN_DOMAIN || '';
const MAILGUN_BASE_URL = (process.env.MAILGUN_BASE_URL || 'https://api.mailgun.net/v3').replace(/\/+$/, '');
const MAILGUN_FROM = process.env.MAILGUN_FROM || '';

// Database Connection Pool (TiDB Cloud Serverless / MySQL)
const pool = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'legal_saas',
    port: process.env.DB_PORT ? parseInt(process.env.DB_PORT, 10) : 4000,
    waitForConnections: true,
    connectionLimit: 20,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0,
    ssl: { rejectUnauthorized: false }
});

// --- UTILITY & FORMATTING HELPERS ---
function toMoney(val) {
    const n = Number(val);
    return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function formatZar(val) {
    const n = toMoney(val);
    return `R ${n.toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function slugifyText(input) {
    return String(input || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);
}

function generateUniqueJobSlug(jobTitle, referenceNumber) {
    const base = slugifyText(`${jobTitle || 'legal-role'}-${referenceNumber || ''}`) || 'legal-vacancy';
    const suffix = crypto.randomBytes(3).toString('hex');
    return `${base}-${suffix}`;
}

function buildJobShareUrl(shareSlug, jobId) {
    const token = shareSlug || jobId;
    return PUBLIC_JOB_BASE_URL ? `${PUBLIC_JOB_BASE_URL}/jobs.html?job=${encodeURIComponent(token)}` : `/jobs.html?job=${encodeURIComponent(token)}`;
}

function isVacancyExpired(closingDate) {
    if (!closingDate) return false;
    const raw = String(closingDate).slice(0, 10);
    const parts = raw.split('-').map(Number);
    if (parts.length !== 3 || parts.some(isNaN)) return false;
    const closingEndOfDay = new Date(parts[0], parts[1] - 1, parts[2], 23, 59, 59, 999);
    return Date.now() > closingEndOfDay.getTime();
}

function parseDataUrlOrBase64(input) {
    if (!input || typeof input !== 'string') return null;
    const trimmed = input.trim();
    const match = trimmed.match(/^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/i);
    const raw = match ? match[2] : trimmed;
    try {
        const buf = Buffer.from(raw, 'base64');
        return buf.length > 0 ? buf : null;
    } catch (_) {
        return null;
    }
}

function escapePdfText(str) {
    return String(str || '')
        .replace(/\\/g, '\\\\')
        .replace(/\(/g, '\\(')
        .replace(/\)/g, '\\)')
        .replace(/[^\x20-\x7E]/g, ' ');
}

function buildMinimalPdfBuffer(lines) {
    const ops = ['BT', '/F1 9 Tf', '38 800 Td', '13 TL'];
    (lines || []).slice(0, 54).forEach((line) => {
        ops.push(`(${escapePdfText(line)}) Tj T*`);
    });
    ops.push('ET');
    const stream = ops.join('\n');
    const objects = [
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
        '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
        `5 0 obj << /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj`
    ];
    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (const obj of objects) {
        offsets.push(Buffer.byteLength(pdf, 'utf8'));
        pdf += `${obj}\n`;
    }
    const xrefStart = Buffer.byteLength(pdf, 'utf8');
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objects.length; i += 1) {
        pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
    return Buffer.from(pdf, 'utf8');
}

// --- DATABASE INITIALIZATION (ALL SERVER_4.JS TABLES + TAX INVOICES) ---
async function initializeDatabaseTables() {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS appointments (
                id INT AUTO_INCREMENT PRIMARY KEY,
                lawyer_id INT NOT NULL,
                client_id INT NOT NULL,
                matter_id INT NULL,
                date_time DATETIME NOT NULL,
                reason TEXT NOT NULL,
                fee DECIMAL(10,2) DEFAULT 0.00,
                status VARCHAR(50) DEFAULT 'Scheduled',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS court_deadlines (
                id INT AUTO_INCREMENT PRIMARY KEY,
                lawyer_id INT NOT NULL,
                matter_id INT NOT NULL,
                title VARCHAR(255) NOT NULL,
                court_rule VARCHAR(100) NULL,
                service_date DATE NOT NULL,
                days_count INT NOT NULL,
                due_date DATE NOT NULL,
                reminder_sent TINYINT(1) DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS job_postings (
                id INT AUTO_INCREMENT PRIMARY KEY,
                lawyer_id INT NOT NULL,
                share_slug VARCHAR(120) NULL,
                job_title VARCHAR(255) NOT NULL,
                company_intro TEXT NOT NULL,
                department VARCHAR(150) NOT NULL,
                reference_number VARCHAR(100) NOT NULL,
                key_responsibilities TEXT NOT NULL,
                requirements TEXT NOT NULL,
                employment_type VARCHAR(100) NOT NULL,
                geographic_location VARCHAR(150) NOT NULL,
                work_arrangement VARCHAR(100) NOT NULL,
                perks TEXT NULL,
                salary_range VARCHAR(150) NOT NULL,
                benefits TEXT NULL,
                how_to_apply TEXT NOT NULL,
                required_documentation VARCHAR(255) NOT NULL,
                closing_date DATE NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS job_subscribers (
                id INT AUTO_INCREMENT PRIMARY KEY,
                full_name VARCHAR(255) NULL,
                email VARCHAR(255) NULL,
                phone VARCHAR(50) NULL,
                channel VARCHAR(20) DEFAULT 'dual',
                preferred_location VARCHAR(150) NULL,
                preferred_type VARCHAR(100) NULL,
                is_active TINYINT(1) DEFAULT 1,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE KEY uniq_sub_email (email),
                UNIQUE KEY uniq_sub_phone (phone)
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS hr_employees (
                id INT AUTO_INCREMENT PRIMARY KEY,
                lawyer_id INT NOT NULL,
                full_name VARCHAR(255) NOT NULL,
                id_number VARCHAR(50) NOT NULL,
                email VARCHAR(255) NOT NULL,
                phone VARCHAR(50) NOT NULL,
                position VARCHAR(150) NOT NULL,
                department VARCHAR(150) NOT NULL,
                employment_type VARCHAR(50) DEFAULT 'Permanent',
                monthly_salary DECIMAL(10,2) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS hr_leave (
                id INT AUTO_INCREMENT PRIMARY KEY,
                lawyer_id INT NOT NULL,
                employee_id INT NOT NULL,
                leave_type VARCHAR(100) NOT NULL,
                start_date DATE NOT NULL,
                end_date DATE NOT NULL,
                status VARCHAR(50) DEFAULT 'Approved',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS hr_ir_logs (
                id INT AUTO_INCREMENT PRIMARY KEY,
                lawyer_id INT NOT NULL,
                employee_id INT NOT NULL,
                incident_type VARCHAR(100) NOT NULL,
                description TEXT NOT NULL,
                action_taken TEXT NOT NULL,
                status VARCHAR(50) DEFAULT 'Open',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS notification_logs (
                id INT AUTO_INCREMENT PRIMARY KEY,
                lawyer_id INT NULL,
                recipient_phone VARCHAR(50) NOT NULL,
                channel VARCHAR(20) NOT NULL,
                message_hash VARCHAR(64) NOT NULL,
                message_preview VARCHAR(255) NULL,
                sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE KEY uniq_phone_channel_hash (recipient_phone, channel, message_hash)
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS legal_invoices (
                id INT AUTO_INCREMENT PRIMARY KEY,
                lawyer_id INT NOT NULL,
                invoice_number VARCHAR(64) NOT NULL UNIQUE,
                document_title VARCHAR(100) NOT NULL DEFAULT 'Tax Invoice',
                issue_date DATE NOT NULL,
                due_date DATE NOT NULL,
                payment_terms VARCHAR(120) DEFAULT 'Net 30 days',
                billing_period_start DATE NULL,
                billing_period_end DATE NULL,
                matter_id INT NULL,
                matter_reference VARCHAR(100) NULL,
                matter_title VARCHAR(255) NULL,
                responsible_attorney VARCHAR(255) NULL,
                client_po_number VARCHAR(120) NULL,
                client_id INT NULL,
                client_name VARCHAR(255) NOT NULL,
                client_attention VARCHAR(255) NULL,
                client_address TEXT NULL,
                client_email VARCHAR(255) NULL,
                client_phone VARCHAR(60) NULL,
                client_vat_number VARCHAR(50) NULL,
                firm_header_json LONGTEXT NOT NULL,
                timekeepers_json LONGTEXT NULL,
                fees_json LONGTEXT NOT NULL,
                disbursements_json LONGTEXT NOT NULL,
                totals_json LONGTEXT NOT NULL,
                payment_details_json LONGTEXT NOT NULL,
                custom_image_base64 LONGTEXT NULL,
                status VARCHAR(40) DEFAULT 'Issued',
                last_emailed_to VARCHAR(255) NULL,
                last_emailed_at DATETIME NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        try { await pool.query(`ALTER TABLE court_deadlines ADD COLUMN reminder_sent TINYINT(1) DEFAULT 0`); } catch (_) {}
        try { await pool.query(`ALTER TABLE job_postings ADD COLUMN share_slug VARCHAR(120) NULL`); } catch (_) {}

        const [missingSlugs] = await pool.query(
            `SELECT id, job_title, reference_number FROM job_postings WHERE share_slug IS NULL OR share_slug = ''`
        );
        for (const row of missingSlugs) {
            const slug = generateUniqueJobSlug(row.job_title, row.reference_number);
            await pool.query(`UPDATE job_postings SET share_slug = ? WHERE id = ?`, [slug, row.id]);
        }
        console.log('[DATABASE] Tables and schemas verified.');
    } catch (err) {
        console.error('[DATABASE INIT ERROR]:', err.message);
    }
}

// --- MULTI-TENANT BAILEYS WHATSAPP SOCKET MANAGER ---
const whatsappSessions = new Map();
const BASE_AUTH_DIR = path.join(__dirname, 'auth_session_store');
const MAX_CONCURRENT_SOCKETS = 10;

function getOrCreateTenantSession(lawyerId) {
    const key = String(lawyerId || 'default');
    if (!whatsappSessions.has(key)) {
        whatsappSessions.set(key, {
            sock: null, qr: null, connecting: false,
            reconnectTimer: null, reconnectAttempts: 0, lastError: null
        });
    }
    return whatsappSessions.get(key);
}

function getActiveOrConnectingCount() {
    let count = 0;
    for (const s of whatsappSessions.values()) {
        if (s.connecting || s.sock) count += 1;
    }
    return count;
}

async function resolveWhatsAppVersion(tenantKey) {
    if (typeof fetchLatestWaWebVersion === 'function') {
        try {
            const live = await fetchLatestWaWebVersion({});
            if (Array.isArray(live?.version) && live.version.length === 3) return live.version;
        } catch (_) {}
    }
    try {
        const repo = await fetchLatestBaileysVersion();
        if (Array.isArray(repo?.version) && repo.version.length === 3) return repo.version;
    } catch (_) {}
    return undefined;
}

async function resetTenantAuthSession(lawyerId) {
    const key = String(lawyerId || 'default');
    const session = getOrCreateTenantSession(key);
    if (session.reconnectTimer) { clearTimeout(session.reconnectTimer); session.reconnectTimer = null; }
    session.connecting = false; session.reconnectAttempts = 0; session.qr = null; session.lastError = null;
    if (session.sock) {
        try { session.sock.ev.removeAllListeners(); session.sock.end(undefined); } catch (_) {}
        session.sock = null;
    }
    const authDir = path.join(BASE_AUTH_DIR, `lawyer_${key}`);
    if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
}

async function connectMessagingSocket(lawyerId = 'default', options = {}) {
    const { waitForQrMs = 15000 } = options;
    const key = String(lawyerId || 'default');
    const session = getOrCreateTenantSession(key);
    if (session.sock?.user) return session;
    if (session.connecting) {
        if (waitForQrMs > 0 && !session.qr) {
            await new Promise((resolve) => {
                const start = Date.now();
                const iv = setInterval(() => {
                    if (session.qr || session.sock?.user || !session.connecting || Date.now() - start >= waitForQrMs) {
                        clearInterval(iv); resolve();
                    }
                }, 200);
            });
        }
        return session;
    }
    if (getActiveOrConnectingCount() >= MAX_CONCURRENT_SOCKETS) {
        session.lastError = 'Too many active WhatsApp sockets; try again shortly.';
        return session;
    }
    session.connecting = true;
    session.lastError = null;
    try {
        const authDir = path.join(BASE_AUTH_DIR, `lawyer_${key}`);
        fs.mkdirSync(authDir, { recursive: true });
        const { state, saveCreds } = await useMultiFileAuthState(authDir);
        const version = await resolveWhatsAppVersion(key);
        const socketConfig = {
            auth: state,
            printQRInTerminal: false,
            browser: ['L3 Legal Suite', 'Chrome', '145.0.0'],
            logger: pino({ level: 'silent' })
        };
        if (version) socketConfig.version = version;
        const sock = makeWASocket(socketConfig);
        session.sock = sock;
        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;
            if (qr) { session.qr = qr; session.connecting = false; session.reconnectAttempts = 0; }
            if (connection === 'open') { session.connecting = false; session.reconnectAttempts = 0; session.qr = null; session.lastError = null; }
            else if (connection === 'close') {
                session.connecting = false;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                session.lastError = `${statusCode || 'ERR'}: ${lastDisconnect?.error?.message || 'Closed'}`;
                try { sock.ev.removeAllListeners(); sock.end(undefined); } catch (_) {}
                session.sock = null;
                if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                    fs.rmSync(authDir, { recursive: true, force: true });
                    session.qr = null; session.reconnectAttempts = 0; return;
                }
                session.reconnectAttempts += 1;
                if (session.reconnectAttempts <= 4 && !session.reconnectTimer) {
                    session.reconnectTimer = setTimeout(() => {
                        session.reconnectTimer = null;
                        connectMessagingSocket(key, { waitForQrMs: 0 });
                    }, Math.min(30000, 6000 * session.reconnectAttempts));
                }
            }
        });
        sock.ev.on('creds.update', saveCreds);
        if (waitForQrMs > 0) {
            await new Promise((resolve) => {
                const start = Date.now();
                const iv = setInterval(() => {
                    if (session.qr || session.sock?.user || session.lastError || (!session.connecting && !session.sock) || Date.now() - start >= waitForQrMs) {
                        clearInterval(iv); resolve();
                    }
                }, 200);
            });
        }
    } catch (err) {
        session.connecting = false;
        session.lastError = err.message;
    }
    return session;
}

const provisionedFirmIds = new Set();
async function provisionMysqlLawFirms() {
    try {
        const [firms] = await pool.query('SELECT id, firm_name, email, password_hash, payment_status FROM lawyers ORDER BY id ASC');
        firms.forEach((firm) => provisionedFirmIds.add(firm.id));
        return firms;
    } catch (err) {
        return [];
    }
}

async function restoreAllExistingTenantSessions() {
    await initializeDatabaseTables();
    await provisionMysqlLawFirms();
}
restoreAllExistingTenantSessions();

function formatMsisdn(phone) {
    let digits = phone ? String(phone).replace(/\D/g, '') : '';
    if (digits.startsWith('0')) digits = '27' + digits.slice(1);
    return digits;
}

function formatMtnAddress(rawAddress) {
    const cleaned = String(rawAddress || '').trim();
    if (!cleaned) return '';
    const prefix = process.env.MTN_ADDRESS_PREFIX || '';
    if (prefix && !cleaned.startsWith(prefix)) return `${prefix}${cleaned.replace(/^\+/, '')}`;
    return cleaned;
}

function normalizePhone(phone) { return formatMsisdn(phone); }
function buildMessageHash(message) { return crypto.createHash('sha256').update(String(message || '').trim()).digest('hex'); }

async function hasAlreadySent(formattedPhone, channel, messageHash) {
    if (!formattedPhone || !messageHash) return false;
    try {
        const [rows] = await pool.query(
            'SELECT id FROM notification_logs WHERE recipient_phone = ? AND channel = ? AND message_hash = ? LIMIT 1',
            [formattedPhone, channel, messageHash]
        );
        return rows.length > 0;
    } catch (_) { return false; }
}

async function recordNotificationSent(lawyerId, formattedPhone, channel, message, messageHash) {
    if (!formattedPhone || !messageHash) return;
    try {
        await pool.query(
            `INSERT IGNORE INTO notification_logs (lawyer_id, recipient_phone, channel, message_hash, message_preview) VALUES (?, ?, ?, ?, ?)`,
            [lawyerId || null, formattedPhone, channel, messageHash, String(message || '').substring(0, 250)]
        );
    } catch (_) {}
}

async function getFirmSenderConfig(lawyerId) {
    let firmRow = null;
    if (lawyerId) {
        try {
            const [rows] = await pool.query('SELECT * FROM lawyers WHERE id = ? LIMIT 1', [lawyerId]);
            if (rows.length > 0) firmRow = rows[0];
        } catch (_) {}
    }
    const firmPhoneCandidate = firmRow?.phone || firmRow?.whatsapp_number || firmRow?.sms_sender || firmRow?.contact_phone || '';
    const tenantKey = String(lawyerId || 'default');
    const tenantSession = getOrCreateTenantSession(tenantKey);
    const linkedWaJid = tenantSession?.sock?.user?.id || '';
    const linkedWaNumber = linkedWaJid ? linkedWaJid.split(':')[0].replace(/\D/g, '') : '';
    const resolvedSmsSender = formatMsisdn(firmPhoneCandidate || linkedWaNumber || process.env.MTN_SENDER_ADDRESS || '');
    const resolvedWaNumber = formatMsisdn(linkedWaNumber || firmPhoneCandidate || resolvedSmsSender);
    return {
        lawyerId: lawyerId || null,
        firmName: firmRow?.firm_name || 'Law Firm',
        firmPhone: firmPhoneCandidate ? formatMsisdn(firmPhoneCandidate) : null,
        whatsappTenantId: tenantKey,
        whatsappNumber: resolvedWaNumber || null,
        smsSenderAddress: resolvedSmsSender || null
    };
}

async function sendWatiTextMessage(phone, message) {
    if (!WATI_API_KEY) return { success: false, error: 'WATI_API_KEY not configured in .env' };
    try {
        const cleanPhone = String(phone).replace(/\D/g, '');
        const response = await axios.post(
            `${WATI_BASE_URL}/sendSessionMessage?whatsappNumber=${cleanPhone}`,
            { messageText: message },
            { headers: { Authorization: `Bearer ${WATI_API_KEY}`, 'Content-Type': 'application/json' }, timeout: 15000 }
        );
        return { success: true, data: response.data };
    } catch (err) {
        return { success: false, error: err.message };
    }
}

async function sendWhatsAppMessage(phone, message, lawyerId = 'default', options = {}) {
    const { force = false } = options;
    const formattedPhone = normalizePhone(phone);
    if (!formattedPhone) return false;
    const messageHash = buildMessageHash(message);
    if (!force && await hasAlreadySent(formattedPhone, 'whatsapp', messageHash)) return true;
    const session = getOrCreateTenantSession(lawyerId);
    if (session?.sock?.user) {
        try {
            await session.sock.sendMessage(`${formattedPhone}@s.whatsapp.net`, { text: message });
            await recordNotificationSent(lawyerId, formattedPhone, 'whatsapp', message, messageHash);
            return true;
        } catch (_) {}
    }
    return false;
}

async function getMtnAccessToken() {
    if (!SMS_API_KEY || !SMS_API_SECRET) throw new Error('MTN SMS_API_KEY / SMS_API_SECRET not configured in .env');
    const tokenUrl = process.env.MTN_TOKEN_URL || 'https://api.mtn.com/v1/oauth/access_token';
    const credentials = Buffer.from(`${SMS_API_KEY}:${SMS_API_SECRET}`).toString('base64');
    const params = new URLSearchParams();
    params.append('grant_type', 'client_credentials');
    const res = await axios.post(tokenUrl, params.toString(), {
        headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 10000
    });
    const token = res.data?.access_token || res.data?.accessToken;
    if (!token) throw new Error('MTN OAuth response did not include access_token.');
    return token;
}

async function sendSmsApi(phone, message, lawyerId = null, options = {}) {
    const { force = false, senderAddressOverride = null } = options;
    const formattedPhone = formatMsisdn(phone);
    if (!formattedPhone || formattedPhone.length < 10) throw new Error('Valid recipient phone number is required.');
    const messageHash = buildMessageHash(message);
    if (!force && await hasAlreadySent(formattedPhone, 'sms', messageHash)) return { deduplicated: true, status: 'ALREADY_SENT' };
    const firmSender = await getFirmSenderConfig(lawyerId);
    const baseUrl = (process.env.MTN_BASE_URL || 'https://api.mtn.com/v1').replace(/\/+$/, '');
    const endpointPath = process.env.MTN_SMS_ENDPOINT || '/messages/sms/outbound';
    const senderAddress = formatMtnAddress(senderAddressOverride || firmSender.smsSenderAddress || process.env.MTN_SENDER_ADDRESS || '');
    const transactionId = crypto.randomUUID();
    const accessToken = await getMtnAccessToken();
    const payload = {
        senderAddress,
        receiverAddress: [formatMtnAddress(formattedPhone)],
        message: String(message).trim(),
        clientCorrelator: `l3_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`
    };
    if (process.env.MTN_CP_ADDRESS && process.env.MTN_CP_ADDRESS.trim()) payload.cpAddress = process.env.MTN_CP_ADDRESS.trim();
    const res = await axios.post(`${baseUrl}${endpointPath}`, payload, {
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', transactionId },
        timeout: 15000
    });
    await recordNotificationSent(lawyerId, formattedPhone, 'sms', message, messageHash);
    return { ...res.data, senderAddress, transactionId: res.data?.transactionId || transactionId };
}

async function dispatchDualNotification(phone, message, lawyerId = 'default', options = {}) {
    if (!phone) return;
    try { await sendWhatsAppMessage(phone, message, lawyerId, options); } catch (_) {}
    try { await sendSmsApi(phone, message, lawyerId, options); } catch (_) {}
}

async function notifyAllRelevantParties({ lawyerId, recipientPhone, message, includeFirmLine = true }) {
    const firmSender = await getFirmSenderConfig(lawyerId);
    const targets = new Set();
    if (recipientPhone) { const c = normalizePhone(recipientPhone); if (c) targets.add(c); }
    if (includeFirmLine && firmSender.firmPhone) targets.add(firmSender.firmPhone);
    for (const targetPhone of targets) {
        await dispatchDualNotification(targetPhone, message, lawyerId, { senderAddressOverride: firmSender.smsSenderAddress });
    }
}

// --- SARS / LPC TAX INVOICE ENGINE ---
function computeInvoicePayload(body, lawyer) {
    const firmHeader = {
        firmName: body.firmHeader?.firmName || lawyer?.firmName || lawyer?.firm_name || 'Law Firm',
        tradingStyle: body.firmHeader?.tradingStyle || '',
        designation: body.firmHeader?.designation || 'Attorneys, Notaries & Conveyancers',
        logoBase64: body.firmHeader?.logoBase64 || null,
        streetAddress: body.firmHeader?.streetAddress || '',
        postalAddress: body.firmHeader?.postalAddress || '',
        phone: body.firmHeader?.phone || '',
        email: body.firmHeader?.email || lawyer?.email || '',
        website: body.firmHeader?.website || '',
        practiceNumber: body.firmHeader?.practiceNumber || '',
        cipcNumber: body.firmHeader?.cipcNumber || '',
        vatNumber: body.firmHeader?.vatNumber || ''
    };

    const timekeepers = Array.isArray(body.timekeepers) ? body.timekeepers.map((tk) => {
        const hours = toMoney(tk.hours);
        const rate = toMoney(tk.rate);
        return {
            name: tk.name || '',
            initials: tk.initials || '',
            role: tk.role || 'Attorney',
            rate,
            hours,
            totalFee: toMoney(hours * rate)
        };
    }) : [];

    const fees = Array.isArray(body.fees) ? body.fees.map((f) => {
        const qty = toMoney(f.quantity ?? 1);
        const unitRate = toMoney(f.unitRate ?? f.unit_rate ?? 0);
        const discount = toMoney(f.discount ?? 0);
        return {
            date: f.date || '',
            initials: f.initials || '',
            taskCode: f.taskCode || f.task_code || '',
            description: f.description || '',
            quantity: qty,
            unitRate,
            discount,
            subtotal: Math.max(0, toMoney(qty * unitRate - discount))
        };
    }) : [];

    const disbursements = Array.isArray(body.disbursements) ? body.disbursements.map((d) => {
        const qty = toMoney(d.quantity ?? 1);
        const unitCost = toMoney(d.unitCost ?? d.unit_cost ?? 0);
        const vatable = Boolean(d.vatable ?? d.vat_applicable ?? false);
        return {
            date: d.date || '',
            description: d.description || '',
            voucherRef: d.voucherRef || d.voucher_ref || '',
            quantity: qty,
            unitCost,
            vatable,
            lineTotal: toMoney(qty * unitCost)
        };
    }) : [];

    const totalProfessionalFees = toMoney(fees.reduce((s, x) => s + x.subtotal, 0));
    const totalTaxableDisbursements = toMoney(disbursements.filter((d) => d.vatable).reduce((s, d) => s + d.lineTotal, 0));
    const totalExemptDisbursements = toMoney(disbursements.filter((d) => !d.vatable).reduce((s, d) => s + d.lineTotal, 0));
    const subtotalExclVat = toMoney(totalProfessionalFees + totalTaxableDisbursements + totalExemptDisbursements);
    const vatRate = body.vatRate !== undefined ? toMoney(body.vatRate) : 15;
    const vatAmount = toMoney((totalProfessionalFees + totalTaxableDisbursements) * (vatRate / 100));
    const currentInvoiceTotalInclVat = toMoney(subtotalExclVat + vatAmount);
    const previousBalance = toMoney(body.previousBalance ?? 0);
    const interimPayments = toMoney(body.interimPayments ?? 0);
    const trustOpeningBalance = toMoney(body.trust?.openingBalance ?? 0);
    const trustTransferAmount = toMoney(body.trust?.transferAmount ?? 0);
    const trustRemainingBalance = toMoney(Math.max(0, trustOpeningBalance - trustTransferAmount));
    const netBalanceDue = toMoney(currentInvoiceTotalInclVat + previousBalance - interimPayments - trustTransferAmount);

    const invoiceNumber = body.invoiceNumber || `INV-${new Date().getFullYear()}-${crypto.randomInt(1000, 9999)}`;

    return {
        documentTitle: body.documentTitle || 'Tax Invoice',
        invoiceNumber,
        issueDate: body.issueDate || new Date().toISOString().slice(0, 10),
        dueDate: body.dueDate || new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
        paymentTerms: body.paymentTerms || 'Net 30 days',
        billingPeriodStart: body.billingPeriodStart || null,
        billingPeriodEnd: body.billingPeriodEnd || null,
        matterId: body.matterId || null,
        matterReference: body.matterReference || '',
        matterTitle: body.matterTitle || '',
        responsibleAttorney: body.responsibleAttorney || '',
        clientPoNumber: body.clientPoNumber || '',
        clientId: body.clientId || null,
        clientName: body.clientName || 'Client',
        clientAttention: body.clientAttention || '',
        clientAddress: body.clientAddress || '',
        clientEmail: body.clientEmail || '',
        clientPhone: body.clientPhone || '',
        clientVatNumber: body.clientVatNumber || '',
        firmHeader,
        timekeepers,
        fees,
        disbursements,
        totals: {
            totalProfessionalFees,
            totalTaxableDisbursements,
            totalExemptDisbursements,
            subtotalExclVat,
            vatRate,
            vatAmount,
            currentInvoiceTotalInclVat,
            previousBalance,
            interimPayments,
            trustOpeningBalance,
            trustTransferAmount,
            trustRemainingBalance,
            netBalanceDue
        },
        paymentDetails: {
            accountHolder: body.paymentDetails?.accountHolder || firmHeader.firmName,
            bankName: body.paymentDetails?.bankName || '',
            branchCode: body.paymentDetails?.branchCode || '',
            accountNumber: body.paymentDetails?.accountNumber || '',
            accountType: body.paymentDetails?.accountType || 'Business Account (Not Trust)',
            swiftCode: body.paymentDetails?.swiftCode || '',
            paymentReference: body.paymentDetails?.paymentReference || invoiceNumber,
            acceptedMethods: body.paymentDetails?.acceptedMethods || 'EFT, Card Link, Debit Order',
            interestPolicy: body.paymentDetails?.interestPolicy || 'Mora interest accrues on overdue balances per agreement/law.',
            feeDisputeNotice: body.paymentDetails?.feeDisputeNotice || 'You have the statutory right to query this account, request taxation by the Taxing Master, or apply for a fee assessment via the Legal Practice Council.'
        },
        customImageBase64: body.customImageBase64 || null,
        status: body.status || 'Issued'
    };
}

function hydrateInvoiceRow(row) {
    const parseJson = (v, fb) => {
        if (!v) return fb;
        if (typeof v === 'object') return v;
        try { return JSON.parse(v); } catch (_) { return fb; }
    };
    return {
        ...row,
        firm_header: parseJson(row.firm_header_json, {}),
        timekeepers: parseJson(row.timekeepers_json, []),
        fees: parseJson(row.fees_json, []),
        disbursements: parseJson(row.disbursements_json, []),
        totals: parseJson(row.totals_json, {}),
        payment_details: parseJson(row.payment_details_json, {})
    };
}

async function generateInvoicePdfBuffer(inv) {
    const firm = inv.firm_header || {};
    const totals = inv.totals || {};
    const pay = inv.payment_details || {};

    if (!PDFDocument) {
        return buildMinimalPdfBuffer([
            `${inv.document_title || 'Tax Invoice'} - ${inv.invoice_number}`,
            `Firm: ${firm.firmName || ''} | VAT: ${firm.vatNumber || ''} | LPC: ${firm.practiceNumber || ''}`,
            `Client: ${inv.client_name} | Email: ${inv.client_email || '-'} | VAT: ${inv.client_vat_number || '-'}`,
            `Issue: ${inv.issue_date} | Due: ${inv.due_date} | Terms: ${inv.payment_terms || ''}`,
            `Matter: ${inv.matter_title || '-'} [${inv.matter_reference || '-'}] | PO: ${inv.client_po_number || '-'}`,
            `Fees (Excl VAT): ${formatZar(totals.totalProfessionalFees)}`,
            `Taxable Disbursements: ${formatZar(totals.totalTaxableDisbursements)} | Exempt: ${formatZar(totals.totalExemptDisbursements)}`,
            `Subtotal (Excl VAT): ${formatZar(totals.subtotalExclVat)} | VAT (${totals.vatRate ?? 15}%): ${formatZar(totals.vatAmount)}`,
            `Trust Opening: ${formatZar(totals.trustOpeningBalance)} | Transfer: ${formatZar(totals.trustTransferAmount)} | Remaining: ${formatZar(totals.trustRemainingBalance)}`,
            `NET BALANCE DUE: ${formatZar(totals.netBalanceDue)}`,
            `Bank: ${pay.bankName || ''} | Acc: ${pay.accountNumber || ''} | Ref: ${pay.paymentReference || inv.invoice_number}`,
            `Notice: ${pay.feeDisputeNotice || ''}`
        ]);
    }

    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ size: 'A4', margin: 36 });
        const chunks = [];
        doc.on('data', (c) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);

        const logoBuf = parseDataUrlOrBase64(firm.logoBase64);
        if (logoBuf) {
            try { doc.image(logoBuf, 36, 36, { fit: [64, 48] }); } catch (_) {}
        }
        const leftX = logoBuf ? 110 : 36;
        doc.font('Helvetica-Bold').fontSize(13).text(firm.firmName || 'Law Firm', leftX, 36, { width: 280 });
        doc.font('Helvetica').fontSize(8.5).text(
            [firm.tradingStyle ? `T/A ${firm.tradingStyle}` : '', firm.designation || '', firm.vatNumber ? `VAT: ${firm.vatNumber}` : '', firm.practiceNumber ? `LPC: ${firm.practiceNumber}` : '', firm.cipcNumber ? `CIPC: ${firm.cipcNumber}` : ''].filter(Boolean).join(' | '),
            leftX, 52, { width: 280 }
        );
        doc.font('Helvetica-Bold').fontSize(16).text(inv.document_title || 'Tax Invoice', 360, 36, { align: 'right' });
        doc.font('Helvetica').fontSize(8.5).text(`No: ${inv.invoice_number}\nIssue: ${inv.issue_date}\nDue: ${inv.due_date}`, 360, 56, { align: 'right' });

        let y = 104;
        doc.font('Helvetica-Bold').fontSize(9.5).text('Bill To (Client)', 36, y);
        doc.font('Helvetica-Bold').fontSize(9.5).text('Matter & Billing Metadata', 310, y);
        y += 13;
        doc.font('Helvetica').fontSize(8.5).text(
            `${inv.client_name}\nAttn: ${inv.client_attention || '-'}\n${inv.client_address || '-'}\nEmail: ${inv.client_email || '-'} | Tel: ${inv.client_phone || '-'}\nVAT: ${inv.client_vat_number || '-'}`,
            36, y, { width: 260 }
        );
        doc.font('Helvetica').fontSize(8.5).text(
            `Matter: ${inv.matter_title || '-'}\nRef: ${inv.matter_reference || '-'} | PO: ${inv.client_po_number || '-'}\nAttorney: ${inv.responsibleAttorney || inv.responsible_attorney || '-'}\nPeriod: ${inv.billing_period_start || '-'} to ${inv.billing_period_end || '-'}\nTerms: ${inv.payment_terms || '-'}`,
            310, y, { width: 248 }
        );

        y += 72;
        const imgBuf = parseDataUrlOrBase64(inv.custom_image_base64);
        if (imgBuf) {
            try { doc.image(imgBuf, 36, y, { fit: [260, 120] }); y += 132; } catch (_) {}
        }

        const addSection = (title, rows) => {
            if (!rows || !rows.length) return;
            if (y > 720) { doc.addPage(); y = 40; }
            doc.font('Helvetica-Bold').fontSize(9.5).text(title, 36, y); y += 13;
            doc.font('Helvetica').fontSize(8);
            for (const r of rows) {
                if (y > 760) { doc.addPage(); y = 40; }
                doc.text(r, 36, y, { width: 523 }); y += 12;
            }
            y += 6;
        };

        addSection('Timekeeper Summary', (inv.timekeepers || []).map((t) => `${t.name} (${t.initials}) - ${t.role}: ${t.hours}h @ ${formatZar(t.rate)} = ${formatZar(t.totalFee)}`));
        addSection('Itemized Professional Fees', (inv.fees || []).map((f) => `${f.date || ''} [${f.taskCode || f.initials || ''}] ${f.description} | Qty ${f.quantity} @ ${formatZar(f.unitRate)} | Disc ${formatZar(f.discount)} | ${formatZar(f.subtotal)}`));
        addSection('Disbursements & Recoverable Expenses', (inv.disbursements || []).map((d) => `${d.date || ''} ${d.description} (${d.vatable ? 'VATABLE 15%' : 'EXEMPT'}) | Ref ${d.voucherRef || '-'} | ${formatZar(d.lineTotal)}`));

        if (y > 650) { doc.addPage(); y = 40; }
        doc.font('Helvetica-Bold').fontSize(9.5).text('Financial Summary, VAT & Trust Accounting', 36, y); y += 14;
        doc.font('Helvetica').fontSize(8.5);
        const summaryLines = [
            `Total Professional Fees (Excl. VAT): ${formatZar(totals.totalProfessionalFees)}`,
            `Taxable Disbursements (Excl. VAT): ${formatZar(totals.totalTaxableDisbursements)} | Exempt: ${formatZar(totals.totalExemptDisbursements)}`,
            `Subtotal (Excl. VAT): ${formatZar(totals.subtotalExclVat)} | VAT (${totals.vatRate ?? 15}%): ${formatZar(totals.vatAmount)}`,
            `Current Invoice Total (Incl. VAT): ${formatZar(totals.currentInvoiceTotalInclVat)}`,
            `Previous Balance: ${formatZar(totals.previousBalance)} | Interim Payments: ${formatZar(totals.interimPayments)}`,
            `Trust Account: Opening ${formatZar(totals.trustOpeningBalance)} | Transfer ${formatZar(totals.trustTransferAmount)} | Remaining ${formatZar(totals.trustRemainingBalance)}`
        ];
        for (const line of summaryLines) { doc.text(line, 36, y); y += 12; }
        doc.font('Helvetica-Bold').fontSize(10.5).text(`NET BALANCE DUE: ${formatZar(totals.netBalanceDue)}`, 36, y + 2); y += 22;

        doc.font('Helvetica-Bold').fontSize(9).text('Payment Instructions & Statutory Notices', 36, y); y += 12;
        doc.font('Helvetica').fontSize(8).text(
            `Business Account: ${pay.accountHolder || ''} | ${pay.bankName || ''} | Branch ${pay.branchCode || ''} | Acc ${pay.accountNumber || ''} (${pay.accountType || 'Business Account'}) | SWIFT ${pay.swiftCode || ''}\nReference: ${pay.paymentReference || inv.invoice_number} | Methods: ${pay.acceptedMethods || ''}\nInterest Policy: ${pay.interestPolicy || ''}\nFee Dispute Notice: ${pay.feeDisputeNotice || ''}`,
            36, y, { width: 523 }
        );
        doc.end();
    });
}

async function sendInvoiceEmailViaMailgun({ toEmail, invoice, pdfBuffer }) {
    if (!MAILGUN_API_KEY || !MAILGUN_DOMAIN) {
        throw new Error('Mailgun API credentials (MAILGUN_API_KEY, MAILGUN_DOMAIN) are not configured in .env.');
    }
    const form = new FormData();
    const fromAddr = MAILGUN_FROM || `L3 Legal Suite <postmaster@${MAILGUN_DOMAIN}>`;
    form.append('from', fromAddr);
    form.append('to', String(toEmail).trim());
    form.append('subject', `${invoice.document_title || 'Tax Invoice'} ${invoice.invoice_number} - ${invoice.firm_header?.firmName || 'Law Firm'}`);
    form.append('text', [
        `Dear ${invoice.client_attention || invoice.client_name},`,
        '',
        `Please find attached ${invoice.document_title || 'Tax Invoice'} ${invoice.invoice_number}.`,
        `Matter: ${invoice.matter_title || '-'} (${invoice.matter_reference || '-'})`,
        `Issue Date: ${invoice.issue_date} | Due Date: ${invoice.due_date}`,
        `Net Balance Due: ${formatZar(invoice.totals?.netBalanceDue)}`,
        `Payment Reference: ${invoice.payment_details?.paymentReference || invoice.invoice_number}`,
        '',
        invoice.payment_details?.feeDisputeNotice || ''
    ].join('\n'));
    form.append('attachment', pdfBuffer, { filename: `${invoice.invoice_number}.pdf`, contentType: 'application/pdf' });

    const authHeader = 'Basic ' + Buffer.from(`api:${MAILGUN_API_KEY}`).toString('base64');
    const res = await axios.post(`${MAILGUN_BASE_URL}/${MAILGUN_DOMAIN}/messages`, form, {
        headers: { ...form.getHeaders(), Authorization: authHeader },
        timeout: 25000
    });
    return res.data;
}

// --- AUTOMATED BACKGROUND CRON SCHEDULER ---
setInterval(async () => {
    try {
        const [pendingClients] = await pool.query(`
            SELECT clients.*, lawyers.firm_name FROM clients
            JOIN lawyers ON clients.lawyer_id = lawyers.id
            WHERE clients.created_at <= DATE_SUB(NOW(), INTERVAL 2 HOUR)
        `);
        for (const client of pendingClients) {
            const msg = `Dear ${client.full_name}, your information has been captured into the system by ${client.firm_name || 'our firm'}. Thank you for choosing our practice.`;
            await notifyAllRelevantParties({ lawyerId: client.lawyer_id, recipientPhone: client.phone, message: msg });
        }
        const [upcomingDeadlines] = await pool.query(`
            SELECT court_deadlines.*, clients.phone as client_phone, clients.full_name as client_name, lawyers.firm_name
            FROM court_deadlines
            JOIN matters ON court_deadlines.matter_id = matters.id
            JOIN clients ON matters.client_id = clients.id
            JOIN lawyers ON court_deadlines.lawyer_id = lawyers.id
            WHERE court_deadlines.reminder_sent = 0 AND court_deadlines.due_date = DATE_ADD(CURDATE(), INTERVAL 2 DAY)
        `);
        for (const dl of upcomingDeadlines) {
            if (dl.client_phone) {
                const msg = `Reminder: Dear ${dl.client_name}, you have a scheduled court appearance or appointment ("${dl.title}") hosted by ${dl.firm_name} in 2 days on ${dl.due_date}.`;
                await notifyAllRelevantParties({ lawyerId: dl.lawyer_id, recipientPhone: dl.client_phone, message: msg });
                await pool.query('UPDATE court_deadlines SET reminder_sent = 1 WHERE id = ?', [dl.id]);
            }
        }
    } catch (cronErr) {
        console.error('[SCHEDULER ERROR]:', cronErr.message);
    }
}, 10 * 60 * 1000);

// --- SECURITY & AUDIT MIDDLEWARE ---
function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Access token missing or unauthorized access attempt.' });
    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) return res.status(403).json({ error: 'Token is invalid, malformed, or has expired.' });
        req.user = user;
        next();
    });
}

function auditLogger(req, res, next) {
    console.log(`[AUDIT] [${new Date().toISOString()}] ${req.method} ${req.originalUrl}`);
    next();
}
app.use(auditLogger);

// --- JOBS BOARD ROUTES ---
app.get('/jobs.html', (req, res) => {
    const htmlPath = path.join(__dirname, 'jobs.html');
    if (fs.existsSync(htmlPath)) return res.sendFile(htmlPath);
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    return res.redirect(302, `${PUBLIC_JOB_BASE_URL || ''}/jobs.html${qs}`);
});
app.get('/jobs', (req, res) => res.redirect(302, '/jobs.html'));
app.get('/jobs/:slug', (req, res) => res.redirect(302, `/jobs.html?job=${encodeURIComponent(req.params.slug)}`));

// --- HEALTH CHECKS ---
app.get('/', (req, res) => {
    const connectedTenants = Array.from(whatsappSessions.entries()).filter(([, s]) => !!s.sock?.user).map(([id]) => id);
    res.status(200).json({
        status: 'online',
        system: 'L3 Legal Practice Management Suite & Enterprise POS',
        mailgunConfigured: Boolean(MAILGUN_API_KEY && MAILGUN_DOMAIN),
        pdfEngine: PDFDocument ? 'pdfkit' : 'fallback',
        activeWhatsAppTenants: connectedTenants,
        freeFirmQuota: FREE_FIRM_LIMIT,
        version: '6.7.1-env-secured',
        timestamp: new Date().toISOString()
    });
});

app.get('/api/health', async (req, res) => {
    try {
        const conn = await pool.getConnection();
        await conn.ping();
        conn.release();
        res.status(200).json({ database: 'connected', status: 'healthy' });
    } catch (e) {
        res.status(500).json({ database: 'disconnected', error: e.message });
    }
});

// --- 1. AUTH & FIRMS ---
app.post('/api/admin/sync-mysql-firms', async (req, res) => {
    try {
        const firms = await provisionMysqlLawFirms();
        res.status(200).json({ success: true, syncedCount: firms.length, firms });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/register', async (req, res) => {
    try {
        const { firmName, email, password, phone } = req.body;
        if (!firmName || !email || !password) return res.status(400).json({ error: 'All fields are strictly required.' });
        const [existing] = await pool.query('SELECT id, payment_status FROM lawyers WHERE email = ?', [email]);
        if (existing.length > 0) {
            if (existing[0].payment_status === 'paid') return res.status(400).json({ error: 'Account already exists and is active.' });
            return res.status(200).json({ success: true, requiresPayment: true, amount: '300.00', merchantId: PAYFAST_MERCHANT_ID, merchantKey: PAYFAST_MERCHANT_KEY, email, firmName });
        }
        const [countRows] = await pool.query('SELECT COUNT(*) AS totalFirms FROM lawyers');
        const currentFirmCount = Number(countRows[0]?.totalFirms || 0);
        const qualifiesForFreePromo = currentFirmCount < FREE_FIRM_LIMIT;
        const isAdminAccount = ADMIN_EMAIL && email.toLowerCase() === ADMIN_EMAIL;
        const isFreeActivation = qualifiesForFreePromo || isAdminAccount;
        const hashedPassword = await bcrypt.hash(password, 12);
        const initialPaymentStatus = isFreeActivation ? 'paid' : 'pending';
        const [result] = await pool.query(
            'INSERT INTO lawyers (firm_name, email, password_hash, payment_status) VALUES (?, ?, ?, ?)',
            [firmName, email, hashedPassword, initialPaymentStatus]
        );
        provisionedFirmIds.add(result.insertId);
        if (phone) await notifyAllRelevantParties({ lawyerId: result.insertId, recipientPhone: phone, message: `Welcome to L3 Legal Suite! Firm "${firmName}" registered.` });
        res.status(201).json({ success: true, requiresPayment: !isFreeActivation, firmSlot: currentFirmCount + 1, freeLimit: FREE_FIRM_LIMIT, amount: '300.00', merchantId: PAYFAST_MERCHANT_ID, merchantKey: PAYFAST_MERCHANT_KEY, email, firmName, lawyerId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/payfast/notify', async (req, res) => {
    try {
        const paymentData = req.body;
        if (paymentData && (paymentData.payment_status === 'COMPLETE' || paymentData.status === 'COMPLETE')) {
            const payerEmail = paymentData.email_address || paymentData.m_payment_id;
            const firmId = paymentData.custom_str1 || 0;
            await pool.query("UPDATE lawyers SET payment_status = 'paid' WHERE email = ? OR id = ?", [payerEmail, firmId]);
        }
        res.status(200).send('OK');
    } catch (err) {
        res.status(500).send(err.message);
    }
});

app.post('/api/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        const [rows] = await pool.query('SELECT * FROM lawyers WHERE email = ?', [email]);
        if (!rows.length) return res.status(400).json({ error: 'Invalid credentials.' });
        const lawyer = rows[0];
        const isAdmin = ADMIN_EMAIL && email.toLowerCase() === ADMIN_EMAIL;
        if (lawyer.payment_status !== 'paid' && !isAdmin) return res.status(403).json({ error: 'Account license fee unpaid.' });
        const storedHash = lawyer.password_hash || lawyer.password || '';
        let valid = storedHash.startsWith('$2') ? await bcrypt.compare(password, storedHash) : password === storedHash;
        if (!valid && isAdmin && ADMIN_BOOTSTRAP_PASSWORD && password === ADMIN_BOOTSTRAP_PASSWORD) {
            const newHash = await bcrypt.hash(password, 12);
            await pool.query('UPDATE lawyers SET password_hash = ?, payment_status = ? WHERE email = ?', [newHash, 'paid', email]);
            valid = true;
        }
        if (!valid) return res.status(400).json({ error: 'Invalid credentials.' });
        const token = jwt.sign({ id: lawyer.id, email: lawyer.email, firmName: lawyer.firm_name }, JWT_SECRET, { expiresIn: '24h' });
        res.status(200).json({ success: true, token, firmName: lawyer.firm_name });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- 2. STATS, CLIENTS, MATTERS, APPOINTMENTS, DOCUMENTS, JOBS, HR, ACCOUNTING, CALENDAR, AI, MESSAGING ---
app.get('/api/legal/stats', authenticateToken, async (req, res) => {
    const lawyerId = req.user.id;
    const [mattersCount] = await pool.query('SELECT COUNT(*) as count FROM matters WHERE lawyer_id = ?', [lawyerId]);
    const [clientsCount] = await pool.query('SELECT COUNT(*) as count FROM clients WHERE lawyer_id = ?', [lawyerId]);
    const [wipRows] = await pool.query('SELECT COALESCE(SUM(billable_hours * rate_per_hour), 0.00) as total FROM billable_time WHERE lawyer_id = ?', [lawyerId]);
    const [trustRows] = await pool.query(`SELECT COALESCE(SUM(CASE WHEN transaction_type = 'deposit' THEN amount ELSE -amount END), 0.00) as balance FROM trust_ledgers WHERE lawyer_id = ?`, [lawyerId]);
    res.json({ activeMatters: mattersCount[0]?.count || 0, totalClients: clientsCount[0]?.count || 0, unbilledWip: parseFloat(wipRows[0]?.total || 0), trustBalance: parseFloat(trustRows[0]?.balance || 0) });
});

app.get('/api/legal/clients', authenticateToken, async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM clients WHERE lawyer_id = ? ORDER BY id DESC', [req.user.id]);
    res.json(rows);
});

app.post('/api/legal/clients', authenticateToken, async (req, res) => {
    const { fullName, email, phone, idNumber } = req.body;
    if (!fullName || !email) return res.status(400).json({ error: 'Client full name and email are mandatory.' });
    const [conflict] = await pool.query('SELECT id FROM clients WHERE lawyer_id = ? AND (email = ? OR id_number = ?)', [req.user.id, email, idNumber || '']);
    if (conflict.length > 0) return res.status(409).json({ error: 'Conflict of interest detected.' });
    const [result] = await pool.query('INSERT INTO clients (lawyer_id, full_name, email, phone, id_number) VALUES (?, ?, ?, ?, ?)', [req.user.id, fullName, email, phone, idNumber]);
    await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone: phone, message: `Dear ${fullName}, your client profile (#${result.insertId}) has been captured by ${req.user.firmName}.` });
    res.status(201).json({ success: true, clientId: result.insertId });
});

app.get('/api/legal/matters', authenticateToken, async (req, res) => {
    const [rows] = await pool.query('SELECT matters.*, clients.full_name as client_name FROM matters JOIN clients ON matters.client_id = clients.id WHERE matters.lawyer_id = ? ORDER BY matters.id DESC', [req.user.id]);
    res.json(rows);
});

app.post('/api/legal/matters', authenticateToken, async (req, res) => {
    const { clientId, caseNumber, title, court } = req.body;
    const [result] = await pool.query('INSERT INTO matters (lawyer_id, client_id, case_number, title, court) VALUES (?, ?, ?, ?, ?)', [req.user.id, clientId, caseNumber || 'UNASSIGNED', title, court || 'High Court of South Africa']);
    const [clientRows] = await pool.query('SELECT full_name, phone FROM clients WHERE id = ?', [clientId]);
    await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone: clientRows[0]?.phone, message: `Matter Update from ${req.user.firmName}: New matter #${result.insertId} ("${title}") opened.` });
    res.status(201).json({ success: true, matterId: result.insertId });
});

app.get('/api/legal/appointments', authenticateToken, async (req, res) => {
    const [rows] = await pool.query('SELECT appointments.*, clients.full_name as client_name, clients.phone as client_phone, matters.title as matter_title FROM appointments JOIN clients ON appointments.client_id = clients.id LEFT JOIN matters ON appointments.matter_id = matters.id WHERE appointments.lawyer_id = ? ORDER BY appointments.date_time ASC', [req.user.id]);
    res.json(rows);
});

app.post('/api/legal/appointments', authenticateToken, async (req, res) => {
    const { clientId, matterId, dateTime, reason, fee } = req.body;
    const [result] = await pool.query('INSERT INTO appointments (lawyer_id, client_id, matter_id, date_time, reason, fee) VALUES (?, ?, ?, ?, ?, ?)', [req.user.id, clientId, matterId || null, dateTime, reason, fee || 0.00]);
    const [clientRows] = await pool.query('SELECT full_name, phone FROM clients WHERE id = ?', [clientId]);
    await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone: clientRows[0]?.phone, message: `Appointment #${result.insertId} scheduled at ${req.user.firmName} for "${reason}".` });
    res.status(201).json({ success: true, appointmentId: result.insertId });
});

app.get('/api/legal/documents', authenticateToken, async (req, res) => {
    const [rows] = await pool.query('SELECT documents.id, documents.file_name, documents.file_type, documents.file_size, matters.title as matter_title FROM documents JOIN matters ON documents.matter_id = matters.id WHERE documents.lawyer_id = ? ORDER BY documents.id DESC', [req.user.id]);
    res.json(rows);
});

app.post('/api/legal/documents', authenticateToken, async (req, res) => {
    const { matterId, fileName, fileType, fileSize, contentBase64 } = req.body;
    const [result] = await pool.query('INSERT INTO documents (lawyer_id, matter_id, file_name, file_type, file_size, content_base64) VALUES (?, ?, ?, ?, ?, ?)', [req.user.id, matterId, fileName, fileType || 'application/pdf', fileSize || '1.0 MB', contentBase64]);
    res.status(201).json({ success: true, documentId: result.insertId });
});

app.get('/api/legal/documents/:id/download', authenticateToken, async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM documents WHERE id = ? AND lawyer_id = ?', [req.params.id, req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Document not found.' });
    res.json(rows[0]);
});

app.post('/api/legal/documents/send', authenticateToken, async (req, res) => {
    const { documentId, recipientPhone, channel } = req.body;
    const [rows] = await pool.query('SELECT * FROM documents WHERE id = ? AND lawyer_id = ?', [documentId, req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Document not found.' });
    const msg = `Notice from ${req.user.firmName}: Document "${rows[0].file_name}" has been shared with you.`;
    if (channel === 'sms') await sendSmsApi(recipientPhone, msg, req.user.id);
    else if (channel === 'whatsapp') await sendWhatsAppMessage(recipientPhone, msg, req.user.id);
    else await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone, message: msg });
    res.json({ success: true });
});

app.get('/api/jobs', async (req, res) => {
    const [rows] = await pool.query('SELECT job_postings.*, lawyers.firm_name FROM job_postings LEFT JOIN lawyers ON job_postings.lawyer_id = lawyers.id WHERE closing_date >= CURDATE() ORDER BY job_postings.id DESC');
    res.json(rows.filter((r) => !isVacancyExpired(r.closing_date)).map((r) => ({ ...r, share_url: buildJobShareUrl(r.share_slug, r.id) })));
});

app.post('/api/jobs/subscribe', async (req, res) => {
    const { fullName, email, phone, channel, preferredLocation, preferredType } = req.body;
    const cleanPhone = phone ? normalizePhone(phone) : null;
    await pool.query('INSERT INTO job_subscribers (full_name, email, phone, channel, preferred_location, preferred_type, is_active) VALUES (?, ?, ?, ?, ?, ?, 1) ON DUPLICATE KEY UPDATE is_active = 1', [fullName || null, email || null, cleanPhone, channel || 'whatsapp', preferredLocation || null, preferredType || null]);
    res.status(201).json({ success: true });
});

app.get('/api/legal/jobs', authenticateToken, async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM job_postings WHERE lawyer_id = ? ORDER BY id DESC', [req.user.id]);
    res.json(rows.map((r) => ({ ...r, share_url: buildJobShareUrl(r.share_slug, r.id) })));
});

app.post('/api/legal/jobs', authenticateToken, async (req, res) => {
    const b = req.body;
    const shareSlug = generateUniqueJobSlug(b.jobTitle || b.job_title, b.referenceNumber || b.reference_number);
    const [result] = await pool.query(
        'INSERT INTO job_postings (lawyer_id, share_slug, job_title, company_intro, department, reference_number, key_responsibilities, requirements, employment_type, geographic_location, work_arrangement, perks, salary_range, benefits, how_to_apply, required_documentation, closing_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [req.user.id, shareSlug, b.jobTitle || '', b.companyIntro || '', b.department || 'General', b.referenceNumber || `REF-${Date.now()}`, b.keyResponsibilities || '', b.requirements || '', b.employmentType || 'Full-Time', b.geographicLocation || 'South Africa', b.workArrangement || 'On-site', b.perks || '', b.salaryRange || 'Market Related', b.benefits || '', b.howToApply || '', b.requiredDocumentation || 'CV', b.closingDate || new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10)]
    );
    res.status(201).json({ success: true, jobId: result.insertId, shareSlug, shareUrl: buildJobShareUrl(shareSlug, result.insertId) });
});

app.get('/api/legal/hr/employees', authenticateToken, async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM hr_employees WHERE lawyer_id = ? ORDER BY id DESC', [req.user.id]);
    res.json(rows);
});

app.post('/api/legal/hr/employees', authenticateToken, async (req, res) => {
    const { fullName, idNumber, email, phone, position, department, employmentType, monthlySalary } = req.body;
    const [result] = await pool.query('INSERT INTO hr_employees (lawyer_id, full_name, id_number, email, phone, position, department, employment_type, monthly_salary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [req.user.id, fullName, idNumber, email, phone, position, department, employmentType || 'Permanent', monthlySalary]);
    res.status(201).json({ success: true, employeeId: result.insertId });
});

app.get('/api/legal/hr/payroll', authenticateToken, async (req, res) => {
    const [employees] = await pool.query('SELECT * FROM hr_employees WHERE lawyer_id = ?', [req.user.id]);
    res.json(employees.map((emp) => {
        const gross = parseFloat(emp.monthly_salary);
        const employeeUif = Math.min(gross, 17712.00) * 0.01;
        const employerSdl = gross * 0.01;
        const annualGross = gross * 12;
        let annualTax = 0;
        if (annualGross > 99000) {
            if (annualGross <= 245100) annualTax = annualGross * 0.18;
            else if (annualGross <= 383100) annualTax = 44118 + (annualGross - 245100) * 0.26;
            else if (annualGross <= 530200) annualTax = 79998 + (annualGross - 383100) * 0.31;
            else annualTax = 125599 + (annualGross - 530200) * 0.36;
            annualTax = Math.max(0, annualTax - 17820);
        }
        const monthlyPaye = annualTax / 12;
        return { id: emp.id, fullName: emp.full_name, position: emp.position, grossSalary: gross, employeeUif: toMoney(employeeUif), employerSdl: toMoney(employerSdl), monthlyPaye: toMoney(monthlyPaye), netPay: toMoney(gross - monthlyPaye - employeeUif) };
    }));
});

app.get('/api/legal/hr/ir', authenticateToken, async (req, res) => {
    const [rows] = await pool.query('SELECT hr_ir_logs.*, hr_employees.full_name as employee_name FROM hr_ir_logs JOIN hr_employees ON hr_ir_logs.employee_id = hr_employees.id WHERE hr_ir_logs.lawyer_id = ? ORDER BY hr_ir_logs.id DESC', [req.user.id]);
    res.json(rows);
});

app.post('/api/legal/hr/ir', authenticateToken, async (req, res) => {
    const { employeeId, incidentType, description, actionTaken, status } = req.body;
    const [result] = await pool.query('INSERT INTO hr_ir_logs (lawyer_id, employee_id, incident_type, description, action_taken, status) VALUES (?, ?, ?, ?, ?, ?)', [req.user.id, employeeId, incidentType || 'Disciplinary', description, actionTaken, status || 'Open']);
    res.status(201).json({ success: true, logId: result.insertId });
});

app.get('/api/legal/crj', authenticateToken, async (req, res) => {
    const [rows] = await pool.query('SELECT cash_receipt_journals.*, matters.title as matter_title FROM cash_receipt_journals JOIN matters ON cash_receipt_journals.matter_id = matters.id WHERE cash_receipt_journals.lawyer_id = ? ORDER BY cash_receipt_journals.receipt_date DESC', [req.user.id]);
    res.json(rows);
});

app.get('/api/legal/trust', authenticateToken, async (req, res) => {
    const [rows] = await pool.query('SELECT trust_ledgers.*, matters.title as matter_title FROM trust_ledgers JOIN matters ON trust_ledgers.matter_id = matters.id WHERE trust_ledgers.lawyer_id = ? ORDER BY trust_ledgers.id DESC', [req.user.id]);
    res.json(rows);
});

app.post('/api/legal/trust/deposit', authenticateToken, async (req, res) => {
    const { matterId, transactionType, amount, description } = req.body;
    const [result] = await pool.query('INSERT INTO trust_ledgers (lawyer_id, matter_id, transaction_type, amount, description) VALUES (?, ?, ?, ?, ?)', [req.user.id, matterId, transactionType || 'deposit', amount, description || 'Trust movement']);
    res.status(201).json({ success: true, ledgerId: result.insertId });
});

app.get('/api/legal/calendar', authenticateToken, async (req, res) => {
    const [rows] = await pool.query('SELECT court_deadlines.*, matters.title as matter_title FROM court_deadlines JOIN matters ON court_deadlines.matter_id = matters.id WHERE court_deadlines.lawyer_id = ? ORDER BY court_deadlines.due_date ASC', [req.user.id]);
    res.json(rows);
});

app.post('/api/legal/calendar', authenticateToken, async (req, res) => {
    const { matterId, title, courtRule, serviceDate, daysCount } = req.body;
    const d = new Date(serviceDate);
    d.setDate(d.getDate() + parseInt(daysCount, 10));
    const dueDate = d.toISOString().split('T')[0];
    const [result] = await pool.query('INSERT INTO court_deadlines (lawyer_id, matter_id, title, court_rule, service_date, days_count, due_date) VALUES (?, ?, ?, ?, ?, ?, ?)', [req.user.id, matterId, title || 'Filing Deadline', courtRule || 'High Court Rule 30', serviceDate, daysCount, dueDate]);
    res.status(201).json({ success: true, deadlineId: result.insertId, calculatedDueDate: dueDate });
});

app.post('/api/legal/ai/analyze', authenticateToken, async (req, res) => {
    const { matterId, actionType, inputText } = req.body;
    const output = `=== AI LEGAL SUMMARY ===\nInput: "${String(inputText || '').slice(0, 200)}"\nAnalysis: Completed under South African jurisdiction guidelines.`;
    await pool.query('INSERT INTO documents (lawyer_id, matter_id, file_name, file_type, file_size, content_base64) VALUES (?, ?, ?, ?, ?, ?)', [req.user.id, matterId, `AI_Analysis_${actionType || 'report'}.txt`, 'text/plain', '2.0 KB', Buffer.from(output).toString('base64')]);
    res.json({ success: true, output });
});

app.post('/api/legal/wati/webhook', async (req, res) => {
    const senderPhone = req.body?.waId || req.body?.senderPhone;
    const messageText = req.body?.text || req.body?.messageText;
    if (!senderPhone || !messageText) return res.json({ status: 'Ignored' });
    await sendWatiTextMessage(senderPhone, 'L3 Legal System: Thank you for your message. Our chambers will respond shortly.');
    res.json({ success: true });
});

app.get('/api/legal/whatsapp/qr', authenticateToken, async (req, res) => {
    if (req.query.reset === '1' || req.query.force === '1') await resetTenantAuthSession(req.user.id);
    const session = await connectMessagingSocket(req.user.id, { waitForQrMs: 15000 });
    res.json({ tenantId: req.user.id, connected: !!session?.sock?.user, connecting: !!session?.connecting, qr: session?.qr || null, lastError: session?.lastError || null });
});

app.post('/api/legal/sms/send', authenticateToken, async (req, res) => {
    try {
        const mtnResponse = await sendSmsApi(req.body.phone, req.body.message, req.user.id);
        res.json({ success: true, mtnGatewayResponse: mtnResponse });
    } catch (err) {
        res.status(err.response?.status || 400).json({ success: false, error: err.message });
    }
});

// --- 3. TAX INVOICE ENDPOINTS (CREATE, LIST, VIEW PDF, DOWNLOAD PDF, EMAIL VIA MAILGUN) ---
app.get('/api/legal/invoices', authenticateToken, async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM legal_invoices WHERE lawyer_id = ? ORDER BY id DESC', [req.user.id]);
    res.json(rows.map(hydrateInvoiceRow));
});

app.post('/api/legal/invoices', authenticateToken, async (req, res) => {
    try {
        const inv = computeInvoicePayload(req.body, req.user);
        const [result] = await pool.query(`
            INSERT INTO legal_invoices (
                lawyer_id, invoice_number, document_title, issue_date, due_date, payment_terms,
                billing_period_start, billing_period_end, matter_id, matter_reference, matter_title,
                responsible_attorney, client_po_number, client_id, client_name, client_attention,
                client_address, client_email, client_phone, client_vat_number, firm_header_json,
                timekeepers_json, fees_json, disbursements_json, totals_json, payment_details_json,
                custom_image_base64, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
            req.user.id, inv.invoiceNumber, inv.documentTitle, inv.issueDate, inv.dueDate, inv.paymentTerms,
            inv.billingPeriodStart, inv.billingPeriodEnd, inv.matterId, inv.matterReference, inv.matterTitle,
            inv.responsibleAttorney, inv.clientPoNumber, inv.clientId, inv.clientName, inv.clientAttention,
            inv.clientAddress, inv.clientEmail, inv.clientPhone, inv.clientVatNumber, JSON.stringify(inv.firmHeader),
            JSON.stringify(inv.timekeepers), JSON.stringify(inv.fees), JSON.stringify(inv.disbursements),
            JSON.stringify(inv.totals), JSON.stringify(inv.paymentDetails), inv.customImageBase64, inv.status
        ]);
        res.status(201).json({ success: true, invoiceId: result.insertId, invoiceNumber: inv.invoiceNumber, totals: inv.totals });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/invoices/:id/pdf', authenticateToken, async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM legal_invoices WHERE id = ? AND lawyer_id = ? LIMIT 1', [req.params.id, req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Invoice not found.' });
    const inv = hydrateInvoiceRow(rows[0]);
    const pdf = await generateInvoicePdfBuffer(inv);
    const disposition = req.query.mode === 'download' ? 'attachment' : 'inline';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename="${inv.invoice_number}.pdf"`);
    res.send(pdf);
});

app.post('/api/legal/invoices/:id/send-email', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT * FROM legal_invoices WHERE id = ? AND lawyer_id = ? LIMIT 1', [req.params.id, req.user.id]);
        if (!rows.length) return res.status(404).json({ error: 'Invoice not found.' });
        const inv = hydrateInvoiceRow(rows[0]);
        const toEmail = (req.body?.email || inv.client_email || '').trim();
        if (!toEmail) return res.status(400).json({ error: 'Recipient email address is required.' });
        const pdf = await generateInvoicePdfBuffer(inv);
        const mailgun = await sendInvoiceEmailViaMailgun({ toEmail, invoice: inv, pdfBuffer: pdf });
        await pool.query("UPDATE legal_invoices SET status = 'Sent', last_emailed_to = ?, last_emailed_at = NOW() WHERE id = ?", [toEmail, inv.id]);
        res.json({ success: true, mailgun });
    } catch (err) {
        res.status(err.response?.status || 500).json({ success: false, error: err.response?.data?.message || err.message });
    }
});

app.use((req, res) => res.status(404).json({ error: 'API endpoint route not found.' }));
app.use((err, req, res, next) => { console.error(err.stack); res.status(500).json({ error: err.message }); });

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`L3 Legal System running on port ${PORT}`));