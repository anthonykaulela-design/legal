/**
 * ============================================================================
 * L3 LEGAL PRACTICE MANAGEMENT & ENTERPRISE POS SUITE
 * Enterprise Full-Stack Backend Server (Node.js & Express)
 * Target Deployment: Render Cloud Hosting & TiDB Cloud Serverless (MySQL)
 * ============================================================================
 */

const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const axios = require('axios');
const FormData = require('form-data');
const PDFDocument = require('pdfkit');
const pino = require('pino');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const baileys = require('@whiskeysockets/baileys');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    DisconnectReason
} = baileys;
const fetchLatestWaWebVersion = baileys.fetchLatestWaWebVersion || null;

// --- APPLICATION INITIALIZATION & CONFIGURATION ---
const app = express();

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(cors());

const JWT_SECRET = process.env.JWT_SECRET || 'rsa_legal_practice_management_jwt_secret_key_2026';
const SMS_API_KEY = process.env.SMS_API_KEY || 'JY34UmRwc3zyz1fba4XDKOLJGoiUaHTp';
const SMS_API_SECRET = process.env.SMS_API_SECRET || '1w5OYKGoCAFTg3lK';
const FREE_FIRM_LIMIT = Number(process.env.FREE_FIRM_LIMIT || 19);
const PUBLIC_JOB_BASE_URL = (
    process.env.PUBLIC_JOB_BASE_URL ||
    'https://small-king-6969.tebogoanthony455.workers.dev'
).replace(/\/+$/, '');

// Mailgun Configuration
const MAILGUN_API_KEY = process.env.MAILGUN_API_KEY || 'c0d265f3f8bbfe425a5b6d28e7f5b282-bbc9d576-fd52a184';
const MAILGUN_DOMAIN = process.env.MAILGUN_DOMAIN || 'sandbox6ec9edcb6b6e4624ae2b52f3a8ec1660.mailgun.org';
const MAILGUN_BASE_URL = (process.env.MAILGUN_BASE_URL || 'https://api.mailgun.net/v3').replace(/\/+$/, '');
const MAILGUN_FROM = process.env.MAILGUN_FROM || `L3 Legal Suite <postmaster@${MAILGUN_DOMAIN}>`;

// Wati Configuration for Inbound Chatbot Webhook
const WATI_BASE_URL = process.env.WATI_BASE_URL || 'https://wati.io';
const WATI_API_KEY = process.env.WATI_API_KEY || 'wati_6e5fbaa1-dcf7-4cbb-a32e-258dd3846187.fGeOwsHeqgiy8g66i0LTJkHn--7ws722hRPBgOkZumDSJrWMIGPHy45UGKlwJ22G6Dtca1LY8dHyewJZHpGlzg850F6xuSueacPwH10GZpzqfx19oAAXOxUQTiPbt584';

/**
 * Connection Pool configuration targeting TiDB Serverless & MySQL DB instance (`legal_saas`).
 */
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
    ssl: {
        rejectUnauthorized: false
    }
});

// --- SLUG, EXPIRY & JOB LINK HELPERS ---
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
    return `${PUBLIC_JOB_BASE_URL}/jobs.html?job=${encodeURIComponent(token)}`;
}

function isVacancyExpired(closingDate) {
    if (!closingDate) return false;
    const raw = String(closingDate).slice(0, 10);
    const parts = raw.split('-').map(Number);
    if (parts.length !== 3 || parts.some(isNaN)) return false;

    const closingEndOfDay = new Date(parts[0], parts[1] - 1, parts[2], 23, 59, 59, 999);
    return Date.now() > closingEndOfDay.getTime();
}

function toMoney(val) {
    const n = Number(val || 0);
    return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function formatZar(val) {
    return `R ${toMoney(val).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function parseDataUrlOrBase64(input) {
    if (!input || typeof input !== 'string') return null;
    const trimmed = input.trim();
    const match = trimmed.match(/^data:image\/(png|jpe?g|webp);base64,(.+)$/i);
    const rawBase64 = match ? match[2] : trimmed;
    try {
        const buf = Buffer.from(rawBase64, 'base64');
        return buf.length > 0 ? buf : null;
    } catch (_) {
        return null;
    }
}

// --- AUTOMATIC DATABASE TABLE BOOTSTRAP & SCHEMA CORRECTIONS ---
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
            CREATE TABLE IF NOT EXISTS invoices (
                id INT AUTO_INCREMENT PRIMARY KEY,
                lawyer_id INT NOT NULL,
                invoice_number VARCHAR(64) NOT NULL UNIQUE,
                document_title VARCHAR(100) DEFAULT 'Tax Invoice',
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
                status VARCHAR(40) DEFAULT 'Draft',
                last_emailed_to VARCHAR(255) NULL,
                last_emailed_at DATETIME NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        try {
            await pool.query(`ALTER TABLE court_deadlines ADD COLUMN reminder_sent TINYINT(1) DEFAULT 0`);
        } catch (_) {}

        try {
            await pool.query(`ALTER TABLE job_postings ADD COLUMN share_slug VARCHAR(120) NULL`);
        } catch (_) {}

        const [missingSlugs] = await pool.query(
            `SELECT id, job_title, reference_number FROM job_postings WHERE share_slug IS NULL OR share_slug = ''`
        );
        for (const row of missingSlugs) {
            const slug = generateUniqueJobSlug(row.job_title, row.reference_number);
            await pool.query(`UPDATE job_postings SET share_slug = ? WHERE id = ?`, [slug, row.id]);
        }

        console.log('[DATABASE] All database tables and schemas verified/created successfully.');
    } catch (err) {
        console.error('[DATABASE INIT ERROR]:', err.message);
    }
}

// --- MULTI-TENANT BAILEYS MESSAGING SOCKET MANAGER (ON-DEMAND & VERSION-RESOLVED) ---
const whatsappSessions = new Map();
const BASE_AUTH_DIR = path.join(__dirname, 'auth_session_store');
const MAX_CONCURRENT_SOCKETS = 10;

function getOrCreateTenantSession(lawyerId) {
    const key = String(lawyerId || 'default');
    if (!whatsappSessions.has(key)) {
        whatsappSessions.set(key, {
            sock: null,
            qr: null,
            connecting: false,
            reconnectTimer: null,
            reconnectAttempts: 0,
            lastError: null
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
            if (Array.isArray(live?.version) && live.version.length === 3) {
                console.log(`[BAILEYS SOCKET][Tenant ${tenantKey}] Resolved live WA Web version ${live.version.join('.')}`);
                return live.version;
            }
        } catch (err) {
            console.warn(`[BAILEYS SOCKET][Tenant ${tenantKey}] fetchLatestWaWebVersion failed:`, err.message);
        }
    }

    try {
        const repo = await fetchLatestBaileysVersion();
        if (Array.isArray(repo?.version) && repo.version.length === 3) {
            console.log(`[BAILEYS SOCKET][Tenant ${tenantKey}] Using Baileys version ${repo.version.join('.')} (isLatest=${!!repo.isLatest})`);
            return repo.version;
        }
    } catch (err) {
        console.warn(`[BAILEYS SOCKET][Tenant ${tenantKey}] fetchLatestBaileysVersion failed:`, err.message);
    }

    return undefined;
}

async function resetTenantAuthSession(lawyerId) {
    const key = String(lawyerId || 'default');
    const session = getOrCreateTenantSession(key);
    if (session.reconnectTimer) {
        clearTimeout(session.reconnectTimer);
        session.reconnectTimer = null;
    }
    session.connecting = false;
    session.reconnectAttempts = 0;
    session.qr = null;
    session.lastError = null;

    if (session.sock) {
        try {
            session.sock.ev.removeAllListeners();
            session.sock.end(undefined);
        } catch (_) {}
        session.sock = null;
    }

    const authDir = path.join(BASE_AUTH_DIR, `lawyer_${key}`);
    if (fs.existsSync(authDir)) {
        fs.rmSync(authDir, { recursive: true, force: true });
    }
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
                        clearInterval(iv);
                        resolve();
                    }
                }, 200);
            });
        }
        return session;
    }

    if (getActiveOrConnectingCount() >= MAX_CONCURRENT_SOCKETS) {
        session.lastError = 'Too many active WhatsApp sockets; try again in a few seconds.';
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
            if (qr) {
                session.qr = qr;
                session.connecting = false;
                session.reconnectAttempts = 0;
            }
            if (connection === 'open') {
                session.connecting = false;
                session.reconnectAttempts = 0;
                session.qr = null;
                session.lastError = null;
            } else if (connection === 'close') {
                session.connecting = false;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const reasonMsg = lastDisconnect?.error?.message || 'Unknown disconnect';
                session.lastError = `${statusCode || 'ERR'}: ${reasonMsg}`;

                try {
                    sock.ev.removeAllListeners();
                    sock.end(undefined);
                } catch (_) {}
                session.sock = null;

                if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                    fs.rmSync(authDir, { recursive: true, force: true });
                    session.qr = null;
                    session.reconnectAttempts = 0;
                    return;
                }

                session.reconnectAttempts += 1;
                if (session.reconnectAttempts > 4) return;

                const delayMs = Math.min(30000, 6000 * session.reconnectAttempts);
                if (!session.reconnectTimer) {
                    session.reconnectTimer = setTimeout(() => {
                        session.reconnectTimer = null;
                        connectMessagingSocket(key, { waitForQrMs: 0 });
                    }, delayMs);
                }
            }
        });

        sock.ev.on('creds.update', saveCreds);

        if (waitForQrMs > 0) {
            await new Promise((resolve) => {
                const start = Date.now();
                const iv = setInterval(() => {
                    if (session.qr || session.sock?.user || session.lastError || (!session.connecting && !session.sock) || Date.now() - start >= waitForQrMs) {
                        clearInterval(iv);
                        resolve();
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

// --- MYSQL FIRM REGISTRY HELPER ---
const provisionedFirmIds = new Set();

async function provisionMysqlLawFirms() {
    try {
        const [firms] = await pool.query(
            'SELECT id, firm_name, email, password_hash, payment_status FROM lawyers ORDER BY id ASC'
        );
        firms.forEach((firm) => provisionedFirmIds.add(firm.id));
        return firms;
    } catch (err) {
        console.warn('[MYSQL FIRM SYNC WARNING]:', err.message);
        return [];
    }
}

async function restoreAllExistingTenantSessions() {
    try {
        await initializeDatabaseTables();
        await provisionMysqlLawFirms();
        console.log('[BAILEYS MULTI-TENANT] Initialized on-demand socket manager.');
    } catch (err) {
        console.warn('[BAILEYS MULTI-TENANT] Init warning:', err.message);
    }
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

function normalizePhone(phone) {
    return formatMsisdn(phone);
}

function buildMessageHash(message) {
    return crypto.createHash('sha256').update(String(message || '').trim()).digest('hex');
}

async function hasAlreadySent(formattedPhone, channel, messageHash) {
    if (!formattedPhone || !messageHash) return false;
    try {
        const [rows] = await pool.query(
            'SELECT id FROM notification_logs WHERE recipient_phone = ? AND channel = ? AND message_hash = ? LIMIT 1',
            [formattedPhone, channel, messageHash]
        );
        return rows.length > 0;
    } catch (_) {
        return false;
    }
}

async function recordNotificationSent(lawyerId, formattedPhone, channel, message, messageHash) {
    if (!formattedPhone || !messageHash) return;
    try {
        await pool.query(
            `INSERT IGNORE INTO notification_logs (lawyer_id, recipient_phone, channel, message_hash, message_preview)
             VALUES (?, ?, ?, ?, ?)`,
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
    const resolvedSmsSender = formatMsisdn(firmPhoneCandidate || linkedWaNumber || process.env.MTN_SENDER_ADDRESS || '27715694131');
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
    try {
        const cleanPhone = phone.replace(/\D/g, '');
        const response = await fetch(`${WATI_BASE_URL}/sendSessionMessage?whatsappNumber=${cleanPhone}`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${WATI_API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ messageText: message })
        });
        const responseText = await response.text();
        let responseData = {};
        try { responseData = responseText ? JSON.parse(responseText) : {}; } catch (_) { responseData = { message: responseText }; }
        if (!response.ok) throw new Error(responseData.message || `Wati API error (${response.status})`);
        return { success: true, data: responseData };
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
    const tokenUrl = process.env.MTN_TOKEN_URL || 'https://api.mtn.com/v1/oauth/access_token';
    const credentials = Buffer.from(`${SMS_API_KEY}:${SMS_API_SECRET}`).toString('base64');
    const params = new URLSearchParams();
    params.append('grant_type', 'client_credentials');
    const res = await axios.post(tokenUrl, params.toString(), {
        headers: { 'Authorization': `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 10000
    });
    const token = res.data?.access_token || res.data?.accessToken;
    if (!token) throw new Error('MTN OAuth response did not include an access_token.');
    return token;
}

async function sendSmsApi(phone, message, lawyerId = null, options = {}) {
    const { force = false, senderAddressOverride = null } = options;
    const formattedPhone = formatMsisdn(phone);
    if (!formattedPhone || formattedPhone.length < 10) throw new Error('Valid recipient phone number is required.');
    if (!message || !String(message).trim()) throw new Error('SMS message text is required.');

    const messageHash = buildMessageHash(message);
    if (!force && await hasAlreadySent(formattedPhone, 'sms', messageHash)) {
        return { deduplicated: true, status: 'ALREADY_SENT' };
    }

    const firmSender = await getFirmSenderConfig(lawyerId);
    const baseUrl = (process.env.MTN_BASE_URL || 'https://api.mtn.com/v1').replace(/\/+$/, '');
    const endpointPath = process.env.MTN_SMS_ENDPOINT || '/messages/sms/outbound';
    const senderAddress = formatMtnAddress(senderAddressOverride || firmSender.smsSenderAddress || process.env.MTN_SENDER_ADDRESS || '27715694131');
    const transactionId = crypto.randomUUID();
    const accessToken = await getMtnAccessToken();

    const payload = {
        senderAddress,
        receiverAddress: [formatMtnAddress(formattedPhone)],
        message: String(message).trim(),
        clientCorrelator: `l3_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`
    };
    if (process.env.MTN_CP_ADDRESS?.trim()) payload.cpAddress = process.env.MTN_CP_ADDRESS.trim();

    const response = await axios.post(`${baseUrl}${endpointPath}`, payload, {
        headers: { 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/json', 'transactionId': transactionId },
        timeout: 15000
    });
    await recordNotificationSent(lawyerId, formattedPhone, 'sms', message, messageHash);
    return { ...response.data, senderAddress, transactionId: response.data?.transactionId || transactionId };
}

async function dispatchDualNotification(phone, message, lawyerId = 'default', options = {}) {
    if (!phone) return;
    try { await sendWhatsAppMessage(phone, message, lawyerId, options); } catch (_) {}
    try { await sendSmsApi(phone, message, lawyerId, options); } catch (_) {}
}

async function notifyAllRelevantParties({ lawyerId, recipientPhone, message, includeFirmLine = true }) {
    const firmSender = await getFirmSenderConfig(lawyerId);
    const targets = new Set();
    if (recipientPhone) {
        const cleanRec = normalizePhone(recipientPhone);
        if (cleanRec) targets.add(cleanRec);
    }
    if (includeFirmLine && firmSender.firmPhone) targets.add(firmSender.firmPhone);
    for (const targetPhone of targets) {
        await dispatchDualNotification(targetPhone, message, lawyerId, { senderAddressOverride: firmSender.smsSenderAddress });
    }
}

function formatJobAlertMessage(job, firmName, senderNumber, shareUrl) {
    return [
        `NEW LEGAL VACANCY: ${job.job_title}`,
        `Firm: ${firmName || 'Law Firm'} | From: ${senderNumber ? `+${senderNumber}` : 'Firm Line'}`,
        `Dept: ${job.department} | Ref: ${job.reference_number}`,
        `Location: ${job.geographic_location} (${job.work_arrangement}) | Type: ${job.employment_type}`,
        `Salary: ${job.salary_range} | Closing: ${job.closing_date}`,
        `Job Description: ${job.company_intro}`,
        `Responsibilities: ${job.key_responsibilities}`,
        `Requirements: ${job.requirements}`,
        job.perks ? `Perks: ${job.perks}` : null,
        job.benefits ? `Benefits: ${job.benefits}` : null,
        `Documents Needed: ${job.required_documentation}`,
        `How to Apply: ${job.how_to_apply}`,
        `Unique Vacancy Link: ${shareUrl}`
    ].filter(Boolean).join('\n');
}

async function notifyJobSubscribers(job, firmName, shareUrl, lawyerId) {
    try {
        const firmSender = await getFirmSenderConfig(lawyerId);
        const activeFirmName = firmName || firmSender.firmName;
        const senderNumber = firmSender.whatsappNumber || firmSender.smsSenderAddress || null;
        const [subscribers] = await pool.query('SELECT * FROM job_subscribers WHERE is_active = 1 ORDER BY id ASC');
        if (!subscribers.length) return { notifiedCount: 0, totalSubscribers: 0 };

        const alertMessage = formatJobAlertMessage(job, activeFirmName, senderNumber, shareUrl);
        let notifiedCount = 0;

        for (const sub of subscribers) {
            const locPref = String(sub.preferred_location || '').trim().toLowerCase();
            const typePref = String(sub.preferred_type || '').trim().toLowerCase();
            const matchesLocation = !locPref || String(job.geographic_location || '').toLowerCase().includes(locPref) || String(job.work_arrangement || '').toLowerCase().includes(locPref);
            const matchesType = !typePref || String(job.employment_type || '').toLowerCase().includes(typePref);
            if (!matchesLocation || !matchesType) continue;

            const prefChannel = String(sub.channel || 'whatsapp').toLowerCase();
            const phone = sub.phone ? normalizePhone(sub.phone) : '';
            let waSent = false;
            let smsSent = false;
            if (phone) {
                if (prefChannel === 'whatsapp' || prefChannel === 'dual') waSent = await sendWhatsAppMessage(phone, alertMessage, lawyerId);
                if (prefChannel === 'sms' || prefChannel === 'dual') {
                    try { await sendSmsApi(phone, alertMessage, lawyerId, { senderAddressOverride: firmSender.smsSenderAddress }); smsSent = true; } catch (_) {}
                }
                if (waSent || smsSent) notifiedCount += 1;
            } else if (sub.email) {
                notifiedCount += 1;
            }
        }
        return { notifiedCount, totalSubscribers: subscribers.length };
    } catch (err) {
        return { notifiedCount: 0, totalSubscribers: 0, error: err.message };
    }
}

// --- INVOICE CALCULATION, PDF BUILDER & MAILGUN DISPATCHER ---
function computeInvoicePayload(body, lawyer) {
    const firmHeader = {
        firmName: body.firmHeader?.firmName || lawyer?.firm_name || 'L3 Legal Chambers',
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
            role: tk.role || '',
            rate,
            hours,
            totalFee: toMoney(hours * rate)
        };
    }) : [];

    const fees = Array.isArray(body.fees) ? body.fees.map((f) => {
        const qty = toMoney(f.quantity ?? 1);
        const unitRate = toMoney(f.unitRate ?? f.unit_rate ?? 0);
        const discount = toMoney(f.discount ?? 0);
        const subtotal = Math.max(0, toMoney(qty * unitRate - discount));
        return {
            date: f.date || '',
            initials: f.initials || '',
            taskCode: f.taskCode || f.task_code || '',
            description: f.description || '',
            quantity: qty,
            unitRate,
            discount,
            subtotal
        };
    }) : [];

    const disbursements = Array.isArray(body.disbursements) ? body.disbursements.map((d) => {
        const qty = toMoney(d.quantity ?? 1);
        const unitCost = toMoney(d.unitCost ?? d.unit_cost ?? 0);
        const vatable = Boolean(d.vatable ?? d.vat_applicable ?? false);
        const lineTotal = toMoney(qty * unitCost);
        return {
            date: d.date || '',
            description: d.description || '',
            voucherRef: d.voucherRef || d.voucher_ref || '',
            quantity: qty,
            unitCost,
            vatable,
            lineTotal
        };
    }) : [];

    const totalProfessionalFees = toMoney(fees.reduce((sum, item) => sum + item.subtotal, 0));
    const totalTaxableDisbursements = toMoney(disbursements.filter((d) => d.vatable).reduce((sum, d) => sum + d.lineTotal, 0));
    const totalExemptDisbursements = toMoney(disbursements.filter((d) => !d.vatable).reduce((sum, d) => sum + d.lineTotal, 0));

    const subtotalExclVat = toMoney(totalProfessionalFees + totalTaxableDisbursements + totalExemptDisbursements);
    const vatRate = body.vatRate !== undefined ? toMoney(body.vatRate) : 15;
    const vatAmount = toMoney((totalProfessionalFees + totalTaxableDisbursements) * (vatRate / 100));
    const currentInvoiceTotalInclVat = toMoney(subtotalExclVat + vatAmount);

    const previousBalance = toMoney(body.previousBalance ?? 0);
    const interimPayments = toMoney(body.interimPayments ?? 0);

    const trustOpeningBalance = toMoney(body.trust?.openingBalance ?? 0);
    const trustTransferAmount = toMoney(body.trust?.transferAmount ?? 0);
    const trustRemainingBalance = toMoney(
        body.trust?.remainingBalance !== undefined
            ? body.trust.remainingBalance
            : Math.max(0, trustOpeningBalance - trustTransferAmount)
    );

    const netBalanceDue = toMoney(
        currentInvoiceTotalInclVat + previousBalance - interimPayments - trustTransferAmount
    );

    const paymentDetails = {
        accountHolder: body.paymentDetails?.accountHolder || firmHeader.firmName,
        bankName: body.paymentDetails?.bankName || '',
        branchCode: body.paymentDetails?.branchCode || '',
        accountNumber: body.paymentDetails?.accountNumber || '',
        accountType: body.paymentDetails?.accountType || 'Business Account',
        swiftCode: body.paymentDetails?.swiftCode || '',
        paymentReference: body.paymentDetails?.paymentReference || body.invoiceNumber || '',
        acceptedMethods: body.paymentDetails?.acceptedMethods || 'EFT, Card Link, Debit Order',
        interestPolicy: body.paymentDetails?.interestPolicy || 'Mora interest accrues on overdue balances in accordance with South African law.',
        feeDisputeNotice: body.paymentDetails?.feeDisputeNotice || 'You have the statutory right to query this account, request taxation by the Taxing Master, or apply for a fee assessment through the relevant Provincial Council of the Legal Practice Council.'
    };

    return {
        documentTitle: body.documentTitle || 'Tax Invoice',
        invoiceNumber: body.invoiceNumber || `INV-${new Date().getFullYear()}-${crypto.randomInt(1000, 9999)}`,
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
        paymentDetails,
        customImageBase64: body.customImageBase64 || null,
        status: body.status || 'Issued'
    };
}

function generateInvoicePdfBuffer(inv) {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ size: 'A4', margin: 40 });
        const chunks = [];
        doc.on('data', (c) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);

        const firm = inv.firmHeader || {};
        const totals = inv.totals || {};
        const pay = inv.paymentDetails || {};

        // Header + Firm Logo
        let y = 40;
        const logoBuf = parseDataUrlOrBase64(firm.logoBase64);
        if (logoBuf) {
            try { doc.image(logoBuf, 40, y, { fit: [70, 50] }); } catch (_) {}
        }

        const headerX = logoBuf ? 120 : 40;
        doc.font('Helvetica-Bold').fontSize(15).fillColor('#0f172a').text(firm.firmName || 'Law Firm', headerX, y);
        if (firm.tradingStyle) doc.font('Helvetica').fontSize(9).fillColor('#475569').text(`Trading as: ${firm.tradingStyle}`, headerX, y + 17);
        if (firm.designation) doc.font('Helvetica').fontSize(9).fillColor('#475569').text(firm.designation, headerX, y + 29);

        doc.font('Helvetica-Bold').fontSize(18).fillColor('#1d4ed8').text(inv.documentTitle || 'Tax Invoice', 350, y, { align: 'right' });
        doc.font('Helvetica').fontSize(9).fillColor('#334155')
            .text(`Invoice #: ${inv.invoiceNumber}`, 350, y + 22, { align: 'right' })
            .text(`Issue Date: ${inv.issueDate}`, 350, y + 34, { align: 'right' })
            .text(`Due Date: ${inv.dueDate} (${inv.paymentTerms || ''})`, 350, y + 46, { align: 'right' });

        y = 105;
        doc.font('Helvetica').fontSize(8.5).fillColor('#475569').text(
            [
                firm.streetAddress ? `Street: ${firm.streetAddress}` : null,
                firm.postalAddress ? `Postal: ${firm.postalAddress}` : null,
                `Tel: ${firm.phone || '-'} | Email: ${firm.email || '-'} | Web: ${firm.website || '-'}`,
                `LPC Practice #: ${firm.practiceNumber || '-'} | CIPC #: ${firm.cipcNumber || '-'} | VAT #: ${firm.vatNumber || '-'}`
            ].filter(Boolean).join('\n'),
            40, y
        );

        y += 48;
        doc.moveTo(40, y).lineTo(555, y).stroke('#cbd5e1');
        y += 10;

        // Bill To & Matter Metadata
        doc.font('Helvetica-Bold').fontSize(10).fillColor('#0f172a').text('BILL TO (CLIENT)', 40, y);
        doc.font('Helvetica-Bold').fontSize(10).fillColor('#0f172a').text('MATTER & BILLING METADATA', 300, y);
        y += 14;

        doc.font('Helvetica').fontSize(8.5).fillColor('#334155').text(
            [
                `Client: ${inv.clientName}`,
                inv.clientAttention ? `Attn: ${inv.clientAttention}` : null,
                inv.clientAddress ? `Address: ${inv.clientAddress}` : null,
                `Email: ${inv.clientEmail || '-'} | Tel: ${inv.clientPhone || '-'}`,
                `Client VAT #: ${inv.clientVatNumber || 'N/A'}`
            ].filter(Boolean).join('\n'),
            40, y, { width: 245 }
        );

        doc.font('Helvetica').fontSize(8.5).fillColor('#334155').text(
            [
                `Period: ${inv.billingPeriodStart || '-'} to ${inv.billingPeriodEnd || '-'}`,
                `Matter Ref: ${inv.matterReference || '-'}`,
                `Matter: ${inv.matterTitle || '-'}`,
                `Partner: ${inv.responsibleAttorney || '-'}`,
                `PO / Claim #: ${inv.clientPoNumber || '-'}`
            ].join('\n'),
            300, y, { width: 255 }
        );

        y += 72;

        // Optional User-Attached Invoice Image
        const customImgBuf = parseDataUrlOrBase64(inv.customImageBase64);
        if (customImgBuf) {
            try {
                doc.font('Helvetica-Bold').fontSize(9).fillColor('#0f172a').text('ATTACHED EXHIBIT / EVIDENCE IMAGE', 40, y);
                y += 12;
                doc.image(customImgBuf, 40, y, { fit: [240, 120] });
                y += 130;
            } catch (_) {}
        }

        // Timekeepers Summary
        if (inv.timekeepers?.length) {
            doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#0f172a').text('TIMEKEEPER SUMMARY', 40, y);
            y += 14;
            inv.timekeepers.forEach((tk) => {
                doc.font('Helvetica').fontSize(8.5).text(
                    `${tk.name} (${tk.initials || '-'}) – ${tk.role || '-'} | Rate: ${formatZar(tk.rate)} | Hrs: ${tk.hours} | Total: ${formatZar(tk.totalFee)}`,
                    40, y
                );
                y += 13;
            });
            y += 6;
        }

        // Itemized Fees
        doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#0f172a').text('ITEMIZED PROFESSIONAL FEES', 40, y);
        y += 14;
        (inv.fees || []).forEach((f) => {
            doc.font('Helvetica').fontSize(8.5).text(
                `${f.date || '-'} [${f.initials || '-'}] ${f.taskCode ? `(${f.taskCode}) ` : ''}${f.description} — Qty ${f.quantity} @ ${formatZar(f.unitRate)} (Disc: ${formatZar(f.discount)}) = ${formatZar(f.subtotal)}`,
                40, y, { width: 515 }
            );
            y += 15;
        });

        // Disbursements
        y += 6;
        doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#0f172a').text('DISBURSEMENTS & RECOVERABLE EXPENSES', 40, y);
        y += 14;
        (inv.disbursements || []).forEach((d) => {
            doc.font('Helvetica').fontSize(8.5).text(
                `${d.date || '-'} ${d.description} [Ref: ${d.voucherRef || '-'}] — ${d.quantity} x ${formatZar(d.unitCost)} (${d.vatable ? 'VAT 15%' : 'Exempt'}) = ${formatZar(d.lineTotal)}`,
                40, y, { width: 515 }
            );
            y += 15;
        });

        // Totals & Trust
        y += 10;
        doc.moveTo(40, y).lineTo(555, y).stroke('#cbd5e1');
        y += 10;
        const summaryLines = [
            `Total Professional Fees (Excl. VAT): ${formatZar(totals.totalProfessionalFees)}`,
            `Taxable Disbursements (Excl. VAT): ${formatZar(totals.totalTaxableDisbursements)}`,
            `Non-Taxable / Exempt Disbursements: ${formatZar(totals.totalExemptDisbursements)}`,
            `Subtotal (Excl. VAT): ${formatZar(totals.subtotalExclVat)}`,
            `VAT (${totals.vatRate ?? 15}%): ${formatZar(totals.vatAmount)}`,
            `Current Invoice Total (Incl. VAT): ${formatZar(totals.currentInvoiceTotalInclVat)}`,
            `Previous Balance: ${formatZar(totals.previousBalance)} | Interim Payments: -${formatZar(totals.interimPayments)}`,
            `Trust Account (Opening: ${formatZar(totals.trustOpeningBalance)} | Transfer: -${formatZar(totals.trustTransferAmount)} | Remaining: ${formatZar(totals.trustRemainingBalance)})`,
            `NET BALANCE DUE: ${formatZar(totals.netBalanceDue)}`
        ];
        summaryLines.forEach((line, idx) => {
            const isLast = idx === summaryLines.length - 1;
            doc.font(isLast ? 'Helvetica-Bold' : 'Helvetica').fontSize(isLast ? 11 : 8.5).fillColor(isLast ? '#0f172a' : '#334155').text(line, 40, y);
            y += isLast ? 18 : 13;
        });

        // Payment & Legal Notices
        y += 8;
        doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#0f172a').text('PAYMENT INSTRUCTIONS (BUSINESS ACCOUNT) & STATUTORY NOTICES', 40, y);
        y += 13;
        doc.font('Helvetica').fontSize(8).fillColor('#475569').text(
            [
                `Holder: ${pay.accountHolder || '-'} | Bank: ${pay.bankName || '-'} | Branch: ${pay.branchCode || '-'} | Acc #: ${pay.accountNumber || '-'} (${pay.accountType || 'Business Account'}) | SWIFT: ${pay.swiftCode || '-'}`,
                `Mandatory Reference: ${pay.paymentReference || inv.invoiceNumber} | Methods: ${pay.acceptedMethods || '-'}`,
                `Interest Policy: ${pay.interestPolicy || '-'}`,
                `Fee Dispute / Assessment Notice: ${pay.feeDisputeNotice || '-'}`
            ].join('\n'),
            40, y, { width: 515 }
        );

        doc.end();
    });
}

async function sendInvoiceEmailViaMailgun({ toEmail, invoice, pdfBuffer }) {
    if (!toEmail || !String(toEmail).includes('@')) {
        throw new Error('A valid recipient client email address is required.');
    }

    const form = new FormData();
    form.append('from', MAILGUN_FROM);
    form.append('to', String(toEmail).trim());
    form.append('subject', `${invoice.document_title || 'Tax Invoice'} ${invoice.invoice_number} — ${invoice.client_name}`);
    form.append(
        'text',
        [
            `Dear ${invoice.client_attention || invoice.client_name},`,
            '',
            `Please find attached ${invoice.document_title || 'Tax Invoice'} ${invoice.invoice_number} for matter "${invoice.matter_title || invoice.matter_reference || 'Legal Matter'}".`,
            `Issue Date: ${invoice.issue_date}`,
            `Due Date: ${invoice.due_date}`,
            `Net Balance Due: ${formatZar(invoice.totals?.netBalanceDue)}`,
            '',
            `Mandatory Payment Reference: ${invoice.payment_details?.paymentReference || invoice.invoice_number}`,
            '',
            'Kind regards,',
            invoice.firm_header?.firmName || 'L3 Legal Suite'
        ].join('\n')
    );
    form.append('attachment', pdfBuffer, {
        filename: `${invoice.invoice_number}.pdf`,
        contentType: 'application/pdf'
    });

    const authHeader = 'Basic ' + Buffer.from(`api:${MAILGUN_API_KEY}`).toString('base64');
    const url = `${MAILGUN_BASE_URL}/${MAILGUN_DOMAIN}/messages`;

    const response = await axios.post(url, form, {
        headers: {
            ...form.getHeaders(),
            Authorization: authHeader
        },
        timeout: 20000
    });

    return response.data;
}

function hydrateInvoiceRow(row) {
    const parseJson = (val, fallback) => {
        if (!val) return fallback;
        if (typeof val === 'object') return val;
        try { return JSON.parse(val); } catch (_) { return fallback; }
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

// --- AUTOMATED BACKGROUND CRON SCHEDULER (Every 10 minutes, Deduplicated) ---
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

app.use((req, res, next) => {
    console.log(`[AUDIT] [${new Date().toISOString()}] ${req.method} request received at: ${req.originalUrl}`);
    next();
});

// --- JOBS BOARD ROUTES ---
app.get('/jobs.html', (req, res) => {
    const htmlPath = path.join(__dirname, 'jobs.html');
    if (fs.existsSync(htmlPath)) return res.sendFile(htmlPath);
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    return res.redirect(302, `${PUBLIC_JOB_BASE_URL}/jobs.html${qs}`);
});
app.get('/jobs', (req, res) => res.redirect(302, `${PUBLIC_JOB_BASE_URL}/jobs.html`));
app.get('/jobs/:slug', (req, res) => res.redirect(302, `${PUBLIC_JOB_BASE_URL}/jobs.html?job=${encodeURIComponent(req.params.slug)}`));

// --- HEALTH CHECK ---
app.get('/', (req, res) => {
    const connectedTenants = Array.from(whatsappSessions.entries()).filter(([, s]) => !!s.sock?.user).map(([id]) => id);
    res.status(200).json({
        status: 'online',
        system: 'L3 Legal Practice Management Suite & Enterprise POS',
        frontendBaseUrl: PUBLIC_JOB_BASE_URL,
        baileysSocket: connectedTenants.length > 0 ? `connected (${connectedTenants.length} tenant(s))` : 'on-demand ready',
        mailgunDomain: MAILGUN_DOMAIN,
        invoicePdfEngine: 'pdfkit',
        version: '6.7.0-invoices-mailgun',
        timestamp: new Date().toISOString()
    });
});

app.get('/api/health', async (req, res) => {
    try {
        const connection = await pool.getConnection();
        await connection.ping();
        connection.release();
        res.status(200).json({ database: 'connected', mailgun: 'configured', status: 'healthy' });
    } catch (dbError) {
        res.status(500).json({ database: 'disconnected', error: dbError.message });
    }
});

// ============================================================================
// 1. LAWYER AUTHENTICATION & ADMIN USERS
// ============================================================================
app.post('/api/admin/sync-mysql-firms', async (req, res) => {
    try {
        const firms = await provisionMysqlLawFirms();
        res.status(200).json({ success: true, syncedCount: firms.length, firms });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/admin/users', authenticateToken, async (req, res) => {
    try {
        const typeFilter = String(req.query.type || '').trim().toLowerCase();
        const [rows] = await pool.query(`
            SELECT 'firm_account' AS user_type, id, firm_name AS display_name, email, NULL AS phone, payment_status AS detail, NULL AS created_at FROM lawyers
            UNION ALL
            SELECT 'job_subscriber' AS user_type, id, full_name AS display_name, email, phone, CONCAT('channel=', COALESCE(channel, ''), ', active=', COALESCE(is_active, 0)) AS detail, created_at FROM job_subscribers
            UNION ALL
            SELECT 'client' AS user_type, id, full_name AS display_name, email, phone, CONCAT('lawyer_id=', lawyer_id) AS detail, created_at FROM clients
            UNION ALL
            SELECT 'hr_employee' AS user_type, id, full_name AS display_name, email, phone, CONCAT('lawyer_id=', lawyer_id, ', role=', COALESCE(position, '')) AS detail, created_at FROM hr_employees
            ORDER BY user_type ASC, id DESC
        `);
        const filtered = typeFilter ? rows.filter((r) => String(r.user_type).toLowerCase() === typeFilter) : rows;
        const counts = rows.reduce((acc, r) => ({ ...acc, [r.user_type]: (acc[r.user_type] || 0) + 1 }), {});
        res.status(200).json({ total: filtered.length, countsByType: counts, users: filtered });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/register', async (req, res) => {
    try {
        const { firmName, email, password, phone } = req.body;
        if (!firmName || !email || !password) return res.status(400).json({ error: 'All fields are strictly required.' });

        const [existingLawyers] = await pool.query('SELECT id, payment_status FROM lawyers WHERE email = ?', [email]);
        if (existingLawyers.length > 0) {
            if (existingLawyers[0].payment_status === 'paid') {
                return res.status(400).json({ error: 'An account with this email address already exists and is active.' });
            }
            return res.status(200).json({
                success: true, requiresPayment: true, amount: '300.00',
                merchantId: '32880521', merchantKey: 'wfx9nr9j9cvlm', email, firmName
            });
        }

        const [countRows] = await pool.query('SELECT COUNT(*) AS totalFirms FROM lawyers');
        const currentFirmCount = Number(countRows[0]?.totalFirms || 0);
        const qualifiesForFreePromo = currentFirmCount < FREE_FIRM_LIMIT;
        const isAdminAccount = email.toLowerCase() === 'tebogoanthony455@gmail.com';
        const isFreeActivation = qualifiesForFreePromo || isAdminAccount;

        const hashedPassword = await bcrypt.hash(password, 12);
        const initialPaymentStatus = isFreeActivation ? 'paid' : 'pending';
        const [result] = await pool.query(
            'INSERT INTO lawyers (firm_name, email, password_hash, payment_status) VALUES (?, ?, ?, ?)',
            [firmName, email, hashedPassword, initialPaymentStatus]
        );
        provisionedFirmIds.add(result.insertId);

        if (phone) {
            await notifyAllRelevantParties({
                lawyerId: result.insertId,
                recipientPhone: phone,
                message: `Welcome to L3 Legal Suite! Firm "${firmName}" (#${result.insertId}) is registered.`
            });
        }

        res.status(201).json({
            success: true, requiresPayment: !isFreeActivation, freePromoApplied: qualifiesForFreePromo,
            firmSlot: currentFirmCount + 1, freeLimit: FREE_FIRM_LIMIT, amount: '300.00',
            merchantId: '32880521', merchantKey: 'wfx9nr9j9cvlm', email, firmName, lawyerId: result.insertId
        });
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
        if (rows.length === 0) return res.status(400).json({ error: 'Invalid email address or password combination.' });
        const lawyer = rows[0];
        if (lawyer.payment_status !== 'paid' && email.toLowerCase() !== 'tebogoanthony455@gmail.com') {
            return res.status(403).json({ error: 'Account license fee unpaid.' });
        }

        const storedHash = lawyer.password_hash || lawyer.password || '';
        let validPassword = storedHash.startsWith('$2') ? await bcrypt.compare(password, storedHash) : password === storedHash;
        if (!validPassword && email.toLowerCase() === 'tebogoanthony455@gmail.com' && password === 'Tebogo1234@') {
            const newHash = await bcrypt.hash('Tebogo1234@', 12);
            await pool.query('UPDATE lawyers SET password_hash = ?, payment_status = ? WHERE email = ?', [newHash, 'paid', email]);
            validPassword = true;
        }
        if (!validPassword) return res.status(400).json({ error: 'Invalid email address or password combination.' });

        provisionedFirmIds.add(lawyer.id);
        const token = jwt.sign({ id: lawyer.id, email: lawyer.email, firmName: lawyer.firm_name }, JWT_SECRET, { expiresIn: '24h' });
        res.status(200).json({ success: true, token, message: 'Authentication successful.', firmName: lawyer.firm_name });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================================================
// 2. DASHBOARD, CLIENTS, MATTERS, APPOINTMENTS, VAULT, ACCOUNTING, HR & JOBS
// ============================================================================
app.get('/api/legal/stats', authenticateToken, async (req, res) => {
    try {
        const lawyerId = req.user.id;
        const [mattersCount] = await pool.query('SELECT COUNT(*) as count FROM matters WHERE lawyer_id = ?', [lawyerId]);
        const [clientsCount] = await pool.query('SELECT COUNT(*) as count FROM clients WHERE lawyer_id = ?', [lawyerId]);
        const [wipRows] = await pool.query('SELECT COALESCE(SUM(billable_hours * rate_per_hour), 0.00) as total FROM billable_time WHERE lawyer_id = ?', [lawyerId]);
        const [trustRows] = await pool.query(`SELECT COALESCE(SUM(CASE WHEN transaction_type = 'deposit' THEN amount ELSE -amount END), 0.00) as balance FROM trust_ledgers WHERE lawyer_id = ?`, [lawyerId]);
        res.status(200).json({
            activeMatters: mattersCount[0]?.count || 0,
            totalClients: clientsCount[0]?.count || 0,
            unbilledWip: parseFloat(wipRows[0]?.total || 0),
            trustBalance: parseFloat(trustRows[0]?.balance || 0)
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/clients', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT * FROM clients WHERE lawyer_id = ? ORDER BY id DESC', [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/clients', authenticateToken, async (req, res) => {
    try {
        const { fullName, email, phone, idNumber } = req.body;
        if (!fullName || !email) return res.status(400).json({ error: 'Client full name and email are mandatory.' });
        const [conflictCheck] = await pool.query('SELECT id FROM clients WHERE lawyer_id = ? AND (email = ? OR id_number = ?)', [req.user.id, email, idNumber || '']);
        if (conflictCheck.length > 0) return res.status(409).json({ error: 'Conflict of interest detected!' });
        const [result] = await pool.query('INSERT INTO clients (lawyer_id, full_name, email, phone, id_number) VALUES (?, ?, ?, ?, ?)', [req.user.id, fullName, email, phone, idNumber]);
        await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone: phone, message: `Dear ${fullName}, your client profile (#${result.insertId}) has been captured by ${req.user.firmName}.` });
        res.status(201).json({ success: true, message: 'Client registered successfully.', clientId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/matters', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT matters.*, clients.full_name as client_name FROM matters JOIN clients ON matters.client_id = clients.id WHERE matters.lawyer_id = ? ORDER BY matters.id DESC', [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/matters', authenticateToken, async (req, res) => {
    try {
        const { clientId, caseNumber, title, court } = req.body;
        const [result] = await pool.query('INSERT INTO matters (lawyer_id, client_id, case_number, title, court) VALUES (?, ?, ?, ?, ?)', [req.user.id, clientId, caseNumber || 'UNASSIGNED', title, court || 'High Court of South Africa']);
        const [clientRows] = await pool.query('SELECT full_name, phone FROM clients WHERE id = ?', [clientId]);
        const client = clientRows[0] || {};
        await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone: client.phone, message: `Matter Update from ${req.user.firmName}: New matter #${result.insertId} ("${title}") opened.` });
        res.status(201).json({ success: true, message: 'Matter record created successfully.', matterId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/appointments', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT appointments.*, clients.full_name as client_name, matters.title as matter_title FROM appointments JOIN clients ON appointments.client_id = clients.id LEFT JOIN matters ON appointments.matter_id = matters.id WHERE appointments.lawyer_id = ? ORDER BY appointments.date_time ASC', [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/appointments', authenticateToken, async (req, res) => {
    try {
        const { clientId, matterId, dateTime, reason, fee } = req.body;
        const [result] = await pool.query('INSERT INTO appointments (lawyer_id, client_id, matter_id, date_time, reason, fee) VALUES (?, ?, ?, ?, ?, ?)', [req.user.id, clientId, matterId || null, dateTime, reason, fee || 0.00]);
        const [clientRows] = await pool.query('SELECT full_name, phone FROM clients WHERE id = ?', [clientId]);
        const client = clientRows[0] || {};
        await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone: client.phone, message: `Appointment #${result.insertId} scheduled on ${new Date(dateTime).toLocaleString()} at ${req.user.firmName}.` });
        res.status(201).json({ success: true, message: 'Appointment saved successfully.', appointmentId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/documents', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT documents.id, documents.file_name, documents.file_type, documents.file_size, matters.title as matter_title FROM documents JOIN matters ON documents.matter_id = matters.id WHERE documents.lawyer_id = ? ORDER BY documents.id DESC', [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/documents', authenticateToken, async (req, res) => {
    try {
        const { matterId, fileName, fileType, fileSize, contentBase64 } = req.body;
        const [result] = await pool.query('INSERT INTO documents (lawyer_id, matter_id, file_name, file_type, file_size, content_base64) VALUES (?, ?, ?, ?, ?, ?)', [req.user.id, matterId, fileName, fileType || 'application/pdf', fileSize || '1.0 MB', contentBase64]);
        res.status(201).json({ success: true, message: 'Document uploaded successfully.', documentId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/documents/:id/download', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT * FROM documents WHERE id = ? AND lawyer_id = ?', [req.params.id, req.user.id]);
        if (!rows.length) return res.status(404).json({ error: 'Document not found.' });
        res.status(200).json(rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/documents/send', authenticateToken, async (req, res) => {
    try {
        const { documentId, recipientPhone, channel } = req.body;
        const [docRows] = await pool.query('SELECT * FROM documents WHERE id = ? AND lawyer_id = ?', [documentId, req.user.id]);
        if (!docRows.length) return res.status(404).json({ error: 'Document not found.' });
        const msg = `Notice from ${req.user.firmName}: Document "${docRows[0].file_name}" has been shared with you.`;
        if (channel === 'sms') await sendSmsApi(recipientPhone, msg, req.user.id);
        else if (channel === 'whatsapp') await sendWhatsAppMessage(recipientPhone, msg, req.user.id);
        else await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone, message: msg });
        res.status(200).json({ success: true, message: `Document successfully dispatched to ${recipientPhone}.` });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================================================
// 2.1. LEGAL TAX INVOICING, IMAGE EMBEDDING, PDF VIEW/DOWNLOAD & MAILGUN EMAIL
// ============================================================================
app.get('/api/legal/invoices', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query(
            'SELECT * FROM invoices WHERE lawyer_id = ? ORDER BY id DESC',
            [req.user.id]
        );
        res.status(200).json(rows.map(hydrateInvoiceRow));
    } catch (err) {
        res.status(500).json({ error: 'Failed to load invoices: ' + err.message });
    }
});

app.get('/api/legal/invoices/:id', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query(
            'SELECT * FROM invoices WHERE id = ? AND lawyer_id = ? LIMIT 1',
            [req.params.id, req.user.id]
        );
        if (!rows.length) return res.status(404).json({ error: 'Invoice not found.' });
        res.status(200).json(hydrateInvoiceRow(rows[0]));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/invoices', authenticateToken, async (req, res) => {
    try {
        const inv = computeInvoicePayload(req.body, req.user);
        const [result] = await pool.query(`
            INSERT INTO invoices (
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

        const [createdRows] = await pool.query('SELECT * FROM invoices WHERE id = ? LIMIT 1', [result.insertId]);
        res.status(201).json({
            success: true,
            message: `Invoice ${inv.invoiceNumber} generated and saved.`,
            invoiceId: result.insertId,
            invoice: hydrateInvoiceRow(createdRows[0]),
            pdfViewUrl: `/api/legal/invoices/${result.insertId}/pdf?mode=inline`,
            pdfDownloadUrl: `/api/legal/invoices/${result.insertId}/pdf?mode=download`
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to generate invoice: ' + err.message });
    }
});

app.get('/api/legal/invoices/:id/pdf', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query(
            'SELECT * FROM invoices WHERE id = ? AND lawyer_id = ? LIMIT 1',
            [req.params.id, req.user.id]
        );
        if (!rows.length) return res.status(404).json({ error: 'Invoice not found.' });

        const inv = hydrateInvoiceRow(rows[0]);
        const pdfBuffer = await generateInvoicePdfBuffer(inv);
        const disposition = req.query.mode === 'download' ? 'attachment' : 'inline';

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `${disposition}; filename="${inv.invoice_number}.pdf"`);
        res.setHeader('Content-Length', pdfBuffer.length);
        res.status(200).send(pdfBuffer);
    } catch (err) {
        res.status(500).json({ error: 'Failed to render invoice PDF: ' + err.message });
    }
});

app.post('/api/legal/invoices/:id/send-email', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query(
            'SELECT * FROM invoices WHERE id = ? AND lawyer_id = ? LIMIT 1',
            [req.params.id, req.user.id]
        );
        if (!rows.length) return res.status(404).json({ error: 'Invoice not found.' });

        const inv = hydrateInvoiceRow(rows[0]);
        const recipientEmail = (req.body?.email || inv.client_email || '').trim();
        const pdfBuffer = await generateInvoicePdfBuffer(inv);
        const mailgunResult = await sendInvoiceEmailViaMailgun({
            toEmail: recipientEmail,
            invoice: inv,
            pdfBuffer
        });

        await pool.query(
            `UPDATE invoices SET status = 'Sent', last_emailed_to = ?, last_emailed_at = NOW() WHERE id = ?`,
            [recipientEmail, inv.id]
        );

        res.status(200).json({
            success: true,
            message: `Invoice ${inv.invoice_number} emailed to ${recipientEmail} via Mailgun.`,
            mailgun: mailgunResult
        });
    } catch (err) {
        const status = err.response?.status || 500;
        res.status(status).json({
            success: false,
            error: err.response?.data?.message || err.message
        });
    }
});

// ============================================================================
// 3. JOBS, SUBSCRIBERS, HR, ACCOUNTING, CALENDAR, AI & MESSAGING
// ============================================================================
app.get('/api/jobs', async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT job_postings.*, lawyers.firm_name FROM job_postings LEFT JOIN lawyers ON job_postings.lawyer_id = lawyers.id WHERE closing_date >= CURDATE() ORDER BY job_postings.id DESC');
        const enriched = rows.filter((r) => !isVacancyExpired(r.closing_date)).map((r) => ({
            ...r,
            share_slug: r.share_slug || slugifyText(`${r.job_title}-${r.id}`),
            share_url: buildJobShareUrl(r.share_slug || slugifyText(`${r.job_title}-${r.id}`), r.id)
        }));
        res.status(200).json(enriched);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/jobs/:identifier', async (req, res) => {
    try {
        const identifier = decodeURIComponent(String(req.params.identifier || '').trim());
        const isNumericId = /^\d+$/.test(identifier);
        const [rows] = isNumericId
            ? await pool.query('SELECT job_postings.*, lawyers.firm_name FROM job_postings LEFT JOIN lawyers ON job_postings.lawyer_id = lawyers.id WHERE (job_postings.id = ? OR job_postings.share_slug = ?) AND job_postings.closing_date >= CURDATE() LIMIT 1', [parseInt(identifier, 10), identifier])
            : await pool.query('SELECT job_postings.*, lawyers.firm_name FROM job_postings LEFT JOIN lawyers ON job_postings.lawyer_id = lawyers.id WHERE job_postings.share_slug = ? AND job_postings.closing_date >= CURDATE() LIMIT 1', [identifier]);
        if (!rows.length || isVacancyExpired(rows[0].closing_date)) return res.status(404).json({ error: 'Job vacancy not found or expired.' });
        const job = rows[0];
        res.status(200).json({ ...job, share_url: buildJobShareUrl(job.share_slug, job.id) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/jobs/subscribe', async (req, res) => {
    try {
        const { fullName, full_name, email, phone, channel, preferredLocation, preferred_location, preferredType, preferred_type } = req.body;
        const cleanName = (fullName || full_name || '').trim() || null;
        const cleanEmail = (email || '').trim().toLowerCase() || null;
        const cleanPhone = (phone || '').trim() ? normalizePhone(phone) : null;
        const cleanChannel = ['whatsapp', 'sms', 'dual'].includes(String(channel || '').toLowerCase()) ? String(channel).toLowerCase() : 'whatsapp';
        const cleanLocation = (preferredLocation || preferred_location || '').trim() || null;
        const cleanType = (preferredType || preferred_type || '').trim() || null;
        if (!cleanEmail && !cleanPhone) return res.status(400).json({ error: 'Please provide a WhatsApp number or email to subscribe.' });

        const [existing] = await pool.query('SELECT id FROM job_subscribers WHERE (phone IS NOT NULL AND phone != "" AND phone = ?) OR (email IS NOT NULL AND email != "" AND email = ?) LIMIT 1', [cleanPhone || '', cleanEmail || '']);
        if (existing.length > 0) {
            await pool.query('UPDATE job_subscribers SET full_name = COALESCE(?, full_name), email = COALESCE(?, email), phone = COALESCE(?, phone), channel = ?, preferred_location = ?, preferred_type = ?, is_active = 1 WHERE id = ?', [cleanName, cleanEmail, cleanPhone, cleanChannel, cleanLocation, cleanType, existing[0].id]);
        } else {
            await pool.query('INSERT INTO job_subscribers (full_name, email, phone, channel, preferred_location, preferred_type, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)', [cleanName, cleanEmail, cleanPhone, cleanChannel, cleanLocation, cleanType]);
        }
        res.status(201).json({ success: true, message: 'Subscribed to legal vacancy alerts.' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/jobs', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT * FROM job_postings WHERE lawyer_id = ? ORDER BY id DESC', [req.user.id]);
        res.status(200).json(rows.map((r) => ({ ...r, share_url: buildJobShareUrl(r.share_slug, r.id) })));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/jobs', authenticateToken, async (req, res) => {
    try {
        const b = req.body;
        const shareSlug = generateUniqueJobSlug(b.jobTitle || b.job_title, b.referenceNumber || b.reference_number);
        const [result] = await pool.query(`
            INSERT INTO job_postings (lawyer_id, share_slug, job_title, company_intro, department, reference_number, key_responsibilities, requirements, employment_type, geographic_location, work_arrangement, perks, salary_range, benefits, how_to_apply, required_documentation, closing_date)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
            req.user.id, shareSlug, b.jobTitle || b.job_title || '', b.companyIntro || b.company_intro || '', b.department || 'General Practice',
            b.referenceNumber || b.reference_number || `REF-${Date.now()}`, b.keyResponsibilities || b.key_responsibilities || '', b.requirements || '',
            b.employmentType || b.employment_type || 'Full-Time', b.geographicLocation || b.geographic_location || 'South Africa',
            b.workArrangement || b.work_arrangement || 'On-site', b.perks || '', b.salaryRange || b.salary_range || 'Market Related',
            b.benefits || '', b.howToApply || b.how_to_apply || '', b.requiredDocumentation || b.required_documentation || 'CV',
            b.closingDate || b.closing_date || new Date(Date.now() + 14 * 86400000).toISOString().split('T')[0]
        ]);
        const shareUrl = buildJobShareUrl(shareSlug, result.insertId);
        const alertStats = await notifyJobSubscribers({ ...b, job_title: b.jobTitle || b.job_title, geographic_location: b.geographicLocation || b.geographic_location, employment_type: b.employmentType || b.employment_type, closing_date: b.closingDate || b.closing_date }, req.user.firmName, shareUrl, req.user.id);
        res.status(201).json({ success: true, message: 'Job posting published.', jobId: result.insertId, shareSlug, shareUrl, subscriberAlerts: alertStats });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/hr/employees', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT * FROM hr_employees WHERE lawyer_id = ? ORDER BY id DESC', [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/hr/employees', authenticateToken, async (req, res) => {
    try {
        const { fullName, idNumber, email, phone, position, department, employmentType, monthlySalary } = req.body;
        const [result] = await pool.query('INSERT INTO hr_employees (lawyer_id, full_name, id_number, email, phone, position, department, employment_type, monthly_salary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [req.user.id, fullName, idNumber, email, phone, position, department, employmentType || 'Permanent', monthlySalary]);
        res.status(201).json({ success: true, message: 'Employee added successfully.', employeeId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/hr/payroll', authenticateToken, async (req, res) => {
    try {
        const [employees] = await pool.query('SELECT * FROM hr_employees WHERE lawyer_id = ?', [req.user.id]);
        const summary = employees.map((emp) => {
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
        });
        res.status(200).json(summary);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/hr/ir', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT hr_ir_logs.*, hr_employees.full_name as employee_name FROM hr_ir_logs JOIN hr_employees ON hr_ir_logs.employee_id = hr_employees.id WHERE hr_ir_logs.lawyer_id = ? ORDER BY hr_ir_logs.id DESC', [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/hr/ir', authenticateToken, async (req, res) => {
    try {
        const { employeeId, incidentType, description, actionTaken, status } = req.body;
        const [result] = await pool.query('INSERT INTO hr_ir_logs (lawyer_id, employee_id, incident_type, description, action_taken, status) VALUES (?, ?, ?, ?, ?, ?)', [req.user.id, employeeId, incidentType || 'Disciplinary', description, actionTaken, status || 'Open']);
        res.status(201).json({ success: true, message: 'IR record created successfully.', logId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/crj', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT cash_receipt_journals.*, matters.title as matter_title FROM cash_receipt_journals JOIN matters ON cash_receipt_journals.matter_id = matters.id WHERE cash_receipt_journals.lawyer_id = ? ORDER BY cash_receipt_journals.receipt_date DESC', [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/trust', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT trust_ledgers.*, matters.title as matter_title FROM trust_ledgers JOIN matters ON trust_ledgers.matter_id = matters.id WHERE trust_ledgers.lawyer_id = ? ORDER BY trust_ledgers.id DESC', [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/trust/deposit', authenticateToken, async (req, res) => {
    try {
        const { matterId, transactionType, amount, description } = req.body;
        const [result] = await pool.query('INSERT INTO trust_ledgers (lawyer_id, matter_id, transaction_type, amount, description) VALUES (?, ?, ?, ?, ?)', [req.user.id, matterId, transactionType || 'deposit', amount, description || 'Trust movement']);
        res.status(201).json({ success: true, message: 'Trust ledger transaction posted.', ledgerId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/calendar', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT court_deadlines.*, matters.title as matter_title FROM court_deadlines JOIN matters ON court_deadlines.matter_id = matters.id WHERE court_deadlines.lawyer_id = ? ORDER BY court_deadlines.due_date ASC', [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/calendar', authenticateToken, async (req, res) => {
    try {
        const { matterId, title, courtRule, serviceDate, daysCount } = req.body;
        const d = new Date(serviceDate);
        d.setDate(d.getDate() + parseInt(daysCount, 10));
        const dueDate = d.toISOString().split('T')[0];
        const [result] = await pool.query('INSERT INTO court_deadlines (lawyer_id, matter_id, title, court_rule, service_date, days_count, due_date) VALUES (?, ?, ?, ?, ?, ?, ?)', [req.user.id, matterId, title || 'Filing Deadline', courtRule || 'High Court Rule 30', serviceDate, daysCount, dueDate]);
        res.status(201).json({ success: true, message: 'Court deadline scheduled.', deadlineId: result.insertId, calculatedDueDate: dueDate });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/ai/analyze', authenticateToken, async (req, res) => {
    try {
        const { matterId, actionType, inputText } = req.body;
        const output = `=== AI LEGAL SUMMARY ===\n\nInput: "${String(inputText || '').substring(0, 200)}"\n\nAnalysis: Completed successfully under South African jurisdiction guidelines.`;
        const fileName = `AI_Analysis_${actionType || 'report'}.txt`;
        await pool.query('INSERT INTO documents (lawyer_id, matter_id, file_name, file_type, file_size, content_base64) VALUES (?, ?, ?, ?, ?, ?)', [req.user.id, matterId, fileName, 'text/plain', '2.0 KB', Buffer.from(output).toString('base64')]);
        res.status(200).json({ success: true, message: 'AI Legal Engine executed and saved to vault.', output });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/wati/webhook', async (req, res) => {
    try {
        const senderPhone = req.body.waId || req.body.senderPhone;
        const messageText = req.body.text || req.body.messageText;
        if (!senderPhone || !messageText) return res.status(200).json({ status: 'Ignored' });
        await sendWatiTextMessage(senderPhone, 'Hello! Welcome to L3 Legal System.');
        res.status(200).json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/whatsapp/qr', authenticateToken, async (req, res) => {
    try {
        if (req.query.reset === '1' || req.query.force === '1') await resetTenantAuthSession(req.user.id);
        const session = await connectMessagingSocket(req.user.id, { waitForQrMs: 15000 });
        res.status(200).json({ tenantId: req.user.id, connected: !!session?.sock?.user, connecting: !!session?.connecting, qr: session?.qr || null, user: session?.sock?.user || null, lastError: session?.lastError || null });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/sms/send', authenticateToken, async (req, res) => {
    try {
        const mtnResponse = await sendSmsApi(req.body.phone, req.body.message, req.user.id);
        res.status(200).json({ success: true, deduplicated: !!mtnResponse?.deduplicated, mtnGatewayResponse: mtnResponse });
    } catch (err) {
        res.status(err.response?.status || 400).json({ success: false, error: err.response?.data?.statusMessage || err.message });
    }
});

// --- GLOBAL ERROR CATCH-ALL ---
app.use((req, res) => res.status(404).json({ error: 'API endpoint route not found.' }));
app.use((err, req, res, next) => res.status(500).json({ error: 'Internal Server Error: ' + err.message }));

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
    console.log(`L3 Legal System Backend Engine running on port ${PORT}`);
});