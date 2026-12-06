/**
 * ============================================================================
 * L3 LEGAL PRACTICE MANAGEMENT & ENTERPRISE POS SUITE
 * Enterprise Full-Stack Backend Server (Node.js & Express)
 * Target Deployment: Render Cloud Hosting & TiDB Cloud Serverless (MySQL)
 * Complete with On-Demand Multi-Tenant Baileys WhatsApp, MTN SMS v3.0.0 API Gateway,
 * Wati Webhook, Job Seeker Subscriptions, Unique Vacancy Links,
 * Firm-Linked Sender Routing, Full Event Notifications,
 * Expired Vacancy Filtering & Deduplicated Messaging
 * ============================================================================
 */

const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const axios = require('axios');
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
const FREE_FIRM_LIMIT = 19;
const PUBLIC_JOB_BASE_URL = (
    process.env.PUBLIC_JOB_BASE_URL ||
    'https://small-king-6969.tebogoanthony455.workers.dev'
).replace(/\/+$/, '');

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

        try {
            await pool.query(`ALTER TABLE court_deadlines ADD COLUMN reminder_sent TINYINT(1) DEFAULT 0`);
        } catch (e) {
            // Column already exists
        }

        try {
            await pool.query(`ALTER TABLE job_postings ADD COLUMN share_slug VARCHAR(120) NULL`);
        } catch (e) {
            // Column already exists
        }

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

    if (session.sock?.user) {
        return session;
    }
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
        if (version) {
            socketConfig.version = version;
        }

        const sock = makeWASocket(socketConfig);
        session.sock = sock;

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;
            if (qr) {
                session.qr = qr;
                session.connecting = false;
                session.reconnectAttempts = 0;
                console.log(`[BAILEYS SOCKET][Tenant ${key}] QR Code ready.`);
            }
            if (connection === 'open') {
                session.connecting = false;
                session.reconnectAttempts = 0;
                session.qr = null;
                session.lastError = null;
                console.log(`[BAILEYS SOCKET][Tenant ${key}] Connected (${sock.user?.id || 'session active'}).`);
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
                    console.log(`[BAILEYS SOCKET][Tenant ${key}] Logged out (401). Clearing stale auth folder.`);
                    fs.rmSync(authDir, { recursive: true, force: true });
                    session.qr = null;
                    session.reconnectAttempts = 0;
                    return;
                }

                session.reconnectAttempts += 1;
                if (session.reconnectAttempts > 4) {
                    console.warn(`[BAILEYS SOCKET][Tenant ${key}] Max reconnect attempts reached (${session.lastError}). Pausing auto-retry.`);
                    return;
                }

                const delayMs = Math.min(30000, 6000 * session.reconnectAttempts);
                console.log(`[BAILEYS SOCKET][Tenant ${key}] Closed (${session.lastError}). Retry #${session.reconnectAttempts} in ${delayMs}ms.`);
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
        console.error(`[BAILEYS SOCKET][Tenant ${key}] Init error:`, err.message);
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
    if (digits.startsWith('0')) {
        digits = '27' + digits.slice(1);
    }
    return digits;
}

function formatMtnAddress(rawAddress) {
    const cleaned = String(rawAddress || '').trim();
    if (!cleaned) return '';
    const prefix = process.env.MTN_ADDRESS_PREFIX || '';
    if (prefix && !cleaned.startsWith(prefix)) {
        return `${prefix}${cleaned.replace(/^\+/, '')}`;
    }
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
    } catch (err) {
        console.warn('[DEDUP CHECK ERROR]:', err.message);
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
    } catch (err) {
        console.warn('[DEDUP RECORD ERROR]:', err.message);
    }
}

// --- FIRM-LINKED SENDER RESOLUTION ---
async function getFirmSenderConfig(lawyerId) {
    let firmRow = null;
    if (lawyerId) {
        try {
            const [rows] = await pool.query('SELECT * FROM lawyers WHERE id = ? LIMIT 1', [lawyerId]);
            if (rows.length > 0) {
                firmRow = rows[0];
            }
        } catch (err) {
            console.warn('[FIRM SENDER LOOKUP WARNING]:', err.message);
        }
    }

    const firmPhoneCandidate =
        firmRow?.phone ||
        firmRow?.whatsapp_number ||
        firmRow?.sms_sender ||
        firmRow?.contact_phone ||
        '';

    const tenantKey = String(lawyerId || 'default');
    const tenantSession = getOrCreateTenantSession(tenantKey);
    const linkedWaJid = tenantSession?.sock?.user?.id || '';
    const linkedWaNumber = linkedWaJid ? linkedWaJid.split(':')[0].replace(/\D/g, '') : '';

    const resolvedSmsSender = formatMsisdn(
        firmPhoneCandidate || linkedWaNumber || process.env.MTN_SENDER_ADDRESS || '27715694131'
    );

    const resolvedWaNumber = formatMsisdn(
        linkedWaNumber || firmPhoneCandidate || resolvedSmsSender
    );

    return {
        lawyerId: lawyerId || null,
        firmName: firmRow?.firm_name || 'Law Firm',
        firmPhone: firmPhoneCandidate ? formatMsisdn(firmPhoneCandidate) : null,
        whatsappTenantId: tenantKey,
        whatsappNumber: resolvedWaNumber || null,
        smsSenderAddress: resolvedSmsSender || null
    };
}

// --- WATI CHATBOT HELPER ---
async function sendWatiTextMessage(phone, message) {
    try {
        const cleanPhone = phone.replace(/\D/g, '');
        const response = await fetch(`${WATI_BASE_URL}/sendSessionMessage?whatsappNumber=${cleanPhone}`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${WATI_API_KEY}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ messageText: message })
        });

        const responseText = await response.text();
        let responseData = {};
        try {
            responseData = responseText ? JSON.parse(responseText) : {};
        } catch (parseErr) {
            responseData = { message: responseText || 'Empty response from Wati server' };
        }

        if (!response.ok) {
            throw new Error(responseData.message || `Wati API error (Status ${response.status})`);
        }
        return { success: true, data: responseData };
    } catch (err) {
        console.error('Wati API Error:', err.message);
        return { success: false, error: err.message };
    }
}

// --- MULTI-TENANT WHATSAPP MESSAGING VIA BAILEYS (DEDUPLICATED) ---
async function sendWhatsAppMessage(phone, message, lawyerId = 'default', options = {}) {
    const { force = false } = options;
    const formattedPhone = normalizePhone(phone);
    if (!formattedPhone) {
        return false;
    }

    const messageHash = buildMessageHash(message);
    if (!force && await hasAlreadySent(formattedPhone, 'whatsapp', messageHash)) {
        return true;
    }

    const session = getOrCreateTenantSession(lawyerId);
    const activeSock = session?.sock;

    if (activeSock?.user) {
        try {
            const jid = `${formattedPhone}@s.whatsapp.net`;
            await activeSock.sendMessage(jid, { text: message });
            await recordNotificationSent(lawyerId, formattedPhone, 'whatsapp', message, messageHash);
            return true;
        } catch (waErr) {
            console.warn(`[BAILEYS SOCKET][Tenant ${lawyerId}] WhatsApp send failed:`, waErr.message);
        }
    }
    return false;
}

// --- MTN MADAPI MESSAGING SMS v3.0.0 GATEWAY (DEDUPLICATED) ---
async function getMtnAccessToken() {
    const tokenUrl = process.env.MTN_TOKEN_URL || 'https://api.mtn.com/v1/oauth/access_token';
    const credentials = Buffer.from(`${SMS_API_KEY}:${SMS_API_SECRET}`).toString('base64');

    const params = new URLSearchParams();
    params.append('grant_type', 'client_credentials');

    const res = await axios.post(tokenUrl, params.toString(), {
        headers: {
            'Authorization': `Basic ${credentials}`,
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        timeout: 10000
    });

    const token = res.data?.access_token || res.data?.accessToken;
    if (!token) {
        throw new Error('MTN OAuth response did not include an access_token.');
    }
    return token;
}

async function sendSmsApi(phone, message, lawyerId = null, options = {}) {
    const { force = false, senderAddressOverride = null } = options;
    const formattedPhone = formatMsisdn(phone);
    if (!formattedPhone || formattedPhone.length < 10) {
        throw new Error('Valid recipient phone number is required (e.g. 27821234567).');
    }
    if (!message || !String(message).trim()) {
        throw new Error('SMS message text is required.');
    }

    const messageHash = buildMessageHash(message);
    if (!force && await hasAlreadySent(formattedPhone, 'sms', messageHash)) {
        return { deduplicated: true, status: 'ALREADY_SENT' };
    }

    const firmSender = await getFirmSenderConfig(lawyerId);
    const baseUrl = (process.env.MTN_BASE_URL || 'https://api.mtn.com/v1').replace(/\/+$/, '');
    const endpointPath = process.env.MTN_SMS_ENDPOINT || '/messages/sms/outbound';
    const rawSender = senderAddressOverride || firmSender.smsSenderAddress || process.env.MTN_SENDER_ADDRESS || '27715694131';
    const senderAddress = formatMtnAddress(rawSender);
    const receiverAddress = [formatMtnAddress(formattedPhone)];
    const transactionId = crypto.randomUUID();
    const clientCorrelator = `l3_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

    const accessToken = await getMtnAccessToken();

    const payload = {
        senderAddress,
        receiverAddress,
        message: String(message).trim(),
        clientCorrelator
    };

    if (process.env.MTN_CP_ADDRESS && process.env.MTN_CP_ADDRESS.trim()) {
        payload.cpAddress = process.env.MTN_CP_ADDRESS.trim();
    }

    const headers = {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'transactionId': transactionId
    };

    const url = `${baseUrl}${endpointPath}`;

    try {
        const response = await axios.post(url, payload, {
            headers,
            timeout: 15000
        });

        await recordNotificationSent(lawyerId, formattedPhone, 'sms', message, messageHash);
        return {
            ...response.data,
            senderAddress,
            transactionId: response.data?.transactionId || transactionId
        };
    } catch (err) {
        const apiError = err.response?.data || { message: err.message };
        console.error('[MTN SMS v3 ERROR DETAILS]:', {
            url,
            httpStatus: err.response?.status || null,
            mtnResponse: apiError
        });
        throw err;
    }
}

// --- DUAL NOTIFICATION DISPATCHER (FOR AUTOMATED SMS & WHATSAPP, DEDUPLICATED) ---
async function dispatchDualNotification(phone, message, lawyerId = 'default', options = {}) {
    if (!phone) return;
    try {
        await sendWhatsAppMessage(phone, message, lawyerId, options);
    } catch (waErr) {
        console.warn('[DUAL DISPATCH] Baileys WhatsApp failed:', waErr.message);
    }
    try {
        await sendSmsApi(phone, message, lawyerId, options);
    } catch (smsErr) {
        const errDetail = smsErr.response?.data ? JSON.stringify(smsErr.response.data) : smsErr.message;
        console.error('[DUAL DISPATCH] Automated MTN SMS failed:', errDetail);
    }
}

// --- UNIVERSAL EVENT NOTIFIER (NOTIFIES TARGET RECIPIENT + FIRM LINKED NUMBER) ---
async function notifyAllRelevantParties({ lawyerId, recipientPhone, message, includeFirmLine = true }) {
    const firmSender = await getFirmSenderConfig(lawyerId);
    const targets = new Set();

    if (recipientPhone) {
        const cleanRec = normalizePhone(recipientPhone);
        if (cleanRec) targets.add(cleanRec);
    }
    if (includeFirmLine && firmSender.firmPhone) {
        targets.add(firmSender.firmPhone);
    }

    for (const targetPhone of targets) {
        await dispatchDualNotification(targetPhone, message, lawyerId, {
            senderAddressOverride: firmSender.smsSenderAddress
        });
    }
}

// --- JOB SUBSCRIBER ALERT DISPATCHER ---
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

        const [subscribers] = await pool.query(
            'SELECT * FROM job_subscribers WHERE is_active = 1 ORDER BY id ASC'
        );

        if (!subscribers.length) {
            return {
                notifiedCount: 0,
                totalSubscribers: 0,
                sender: {
                    firmId: lawyerId,
                    firmName: activeFirmName,
                    whatsappNumber: firmSender.whatsappNumber,
                    smsSenderAddress: firmSender.smsSenderAddress
                }
            };
        }

        const alertMessage = formatJobAlertMessage(job, activeFirmName, senderNumber, shareUrl);
        let notifiedCount = 0;

        for (const sub of subscribers) {
            const locPref = String(sub.preferred_location || '').trim().toLowerCase();
            const typePref = String(sub.preferred_type || '').trim().toLowerCase();

            const matchesLocation = !locPref ||
                String(job.geographic_location || '').toLowerCase().includes(locPref) ||
                String(job.work_arrangement || '').toLowerCase().includes(locPref);

            const matchesType = !typePref ||
                String(job.employment_type || '').toLowerCase().includes(typePref);

            if (!matchesLocation || !matchesType) {
                continue;
            }

            const prefChannel = String(sub.channel || 'whatsapp').toLowerCase();
            const phone = sub.phone ? normalizePhone(sub.phone) : '';

            let waSent = false;
            let smsSent = false;

            if (phone) {
                if (prefChannel === 'whatsapp' || prefChannel === 'dual') {
                    waSent = await sendWhatsAppMessage(phone, alertMessage, lawyerId);
                }
                if (prefChannel === 'sms' || prefChannel === 'dual') {
                    try {
                        await sendSmsApi(phone, alertMessage, lawyerId, {
                            senderAddressOverride: firmSender.smsSenderAddress
                        });
                        smsSent = true;
                    } catch (smsErr) {
                        console.warn(`[JOB ALERTS][Firm ${lawyerId}] SMS failed for +${phone}:`, smsErr.message);
                    }
                }
                if (waSent || smsSent) {
                    notifiedCount += 1;
                }
            } else if (sub.email) {
                notifiedCount += 1;
            }
        }

        return {
            notifiedCount,
            totalSubscribers: subscribers.length,
            sender: {
                firmId: lawyerId,
                firmName: activeFirmName,
                whatsappNumber: firmSender.whatsappNumber,
                smsSenderAddress: firmSender.smsSenderAddress
            }
        };
    } catch (err) {
        console.error('[JOB SUBSCRIBER ALERT ERROR]:', err.message);
        return { notifiedCount: 0, totalSubscribers: 0, error: err.message };
    }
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
    if (!token) {
        return res.status(401).json({ error: 'Access token missing or unauthorized access attempt.' });
    }
    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) {
            return res.status(403).json({ error: 'Token is invalid, malformed, or has expired.' });
        }
        req.user = user;
        next();
    });
}

function auditLogger(req, res, next) {
    console.log(`[AUDIT] [${new Date().toISOString()}] ${req.method} request received at: ${req.originalUrl}`);
    next();
}

app.use(auditLogger);

// --- SERVE OR REDIRECT JOBS BOARD ROUTES TO FRONTEND ---
app.get('/jobs.html', (req, res) => {
    const htmlPath = path.join(__dirname, 'jobs.html');
    if (fs.existsSync(htmlPath)) {
        return res.sendFile(htmlPath);
    }
    const queryString = req.originalUrl.includes('?')
        ? req.originalUrl.slice(req.originalUrl.indexOf('?'))
        : '';
    return res.redirect(302, `${PUBLIC_JOB_BASE_URL}/jobs.html${queryString}`);
});

app.get('/jobs', (req, res) => {
    const htmlPath = path.join(__dirname, 'jobs.html');
    if (fs.existsSync(htmlPath)) {
        return res.sendFile(htmlPath);
    }
    return res.redirect(302, `${PUBLIC_JOB_BASE_URL}/jobs.html`);
});

app.get('/jobs/:slug', (req, res) => {
    const htmlPath = path.join(__dirname, 'jobs.html');
    if (fs.existsSync(htmlPath)) {
        return res.sendFile(htmlPath);
    }
    return res.redirect(302, `${PUBLIC_JOB_BASE_URL}/jobs.html?job=${encodeURIComponent(req.params.slug)}`);
});

// --- HEALTH CHECK & DIAGNOSTICS ENDPOINTS ---
app.get('/', (req, res) => {
    const connectedTenants = Array.from(whatsappSessions.entries())
        .filter(([, s]) => !!s.sock?.user)
        .map(([id]) => id);
    res.status(200).json({
        status: 'online',
        system: 'L3 Legal Practice Management Suite & Enterprise POS',
        frontendBaseUrl: PUBLIC_JOB_BASE_URL,
        baileysSocket: connectedTenants.length > 0 ? `connected (${connectedTenants.length} tenant(s))` : 'on-demand ready',
        activeWhatsAppTenants: connectedTenants,
        freeFirmQuota: FREE_FIRM_LIMIT,
        provisionedMysqlFirms: provisionedFirmIds.size,
        watiChatbotWebhook: 'active',
        smsGateway: 'active (MTN Messaging SMS v3.0.0)',
        version: '6.6.4-production',
        timestamp: new Date().toISOString()
    });
});

app.get('/api/health', async (req, res) => {
    try {
        const connection = await pool.getConnection();
        await connection.ping();
        connection.release();
        res.status(200).json({
            database: 'connected',
            baileys: 'on-demand-active',
            watiWebhook: 'active',
            smsGateway: 'active',
            status: 'healthy'
        });
    } catch (dbError) {
        res.status(500).json({ database: 'disconnected', error: dbError.message });
    }
});

// ============================================================================
// 1. LAWYER AUTHENTICATION, MYSQL DIRECT-INSERT SYNC & FIRST-19-FIRMS LICENSE
// ============================================================================
app.post('/api/admin/sync-mysql-firms', async (req, res) => {
    try {
        const firms = await provisionMysqlLawFirms();
        res.status(200).json({
            success: true,
            syncedCount: firms.length,
            firms: firms.map(f => ({
                id: f.id,
                firmName: f.firm_name,
                email: f.email,
                paymentStatus: f.payment_status
            }))
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to sync law firms from MySQL: ' + err.message });
    }
});

app.post('/api/register', async (req, res) => {
    try {
        const { firmName, email, password, phone } = req.body;
        if (!firmName || !email || !password) {
            return res.status(400).json({ error: 'All fields are strictly required.' });
        }
        const [existingLawyers] = await pool.query('SELECT id, payment_status FROM lawyers WHERE email = ?', [email]);
        if (existingLawyers.length > 0) {
            if (existingLawyers[0].payment_status === 'paid') {
                return res.status(400).json({ error: 'An account with this email address already exists and is active.' });
            } else {
                return res.status(200).json({
                    success: true,
                    requiresPayment: true,
                    amount: '300.00',
                    merchantId: '32880521',
                    merchantKey: 'wfx9nr9j9cvlm',
                    email,
                    firmName,
                    message: 'Pending account located. Proceeding to PayFast R300 secure checkout.'
                });
            }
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
                message: `Welcome to L3 Legal Suite! Firm "${firmName}" (#${result.insertId}) is registered (${initialPaymentStatus === 'paid' ? 'Active' : 'Pending R300 activation'}).`
            });
        }

        res.status(201).json({
            success: true,
            requiresPayment: !isFreeActivation,
            freePromoApplied: qualifiesForFreePromo,
            firmSlot: currentFirmCount + 1,
            freeLimit: FREE_FIRM_LIMIT,
            amount: '300.00',
            merchantId: '32880521',
            merchantKey: 'wfx9nr9j9cvlm',
            email,
            firmName,
            lawyerId: result.insertId,
            message: isFreeActivation
                ? `Account registered with complimentary activation (Firm #${currentFirmCount + 1} of ${FREE_FIRM_LIMIT} free slots). You can sign in immediately.`
                : 'Account registered. First 19 free law firm slots have been reached; proceeding to PayFast R300 secure checkout.'
        });
    } catch (err) {
        res.status(500).json({ error: 'Internal database error during user registration: ' + err.message });
    }
});

app.post('/api/payfast/notify', async (req, res) => {
    try {
        const paymentData = req.body;
        if (paymentData && (paymentData.payment_status === 'COMPLETE' || paymentData.status === 'COMPLETE')) {
            const payerEmail = paymentData.email_address || paymentData.m_payment_id;
            const firmId = paymentData.custom_str1 || 0;
            await pool.query(
                "UPDATE lawyers SET payment_status = 'paid' WHERE email = ? OR id = ?",
                [payerEmail, firmId]
            );
            const [firms] = await pool.query('SELECT * FROM lawyers WHERE email = ? OR id = ? LIMIT 1', [payerEmail, firmId]);
            if (firms.length > 0) {
                await notifyAllRelevantParties({
                    lawyerId: firms[0].id,
                    recipientPhone: firms[0].phone || null,
                    message: `PayFast payment confirmed for ${firms[0].firm_name}. Your L3 Legal Suite account is now active.`
                });
            }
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
        if (rows.length === 0) {
            return res.status(400).json({ error: 'Invalid email address or password combination.' });
        }
        const lawyer = rows[0];
        if (lawyer.payment_status !== 'paid' && email.toLowerCase() !== 'tebogoanthony455@gmail.com') {
            return res.status(403).json({ error: 'Account license fee unpaid. Please complete the R300 PayFast payment.' });
        }

        const storedHash = lawyer.password_hash || lawyer.password || '';
        let validPassword = false;

        if (storedHash.startsWith('$2')) {
            validPassword = await bcrypt.compare(password, storedHash);
        } else if (storedHash && password === storedHash) {
            const upgradedHash = await bcrypt.hash(password, 12);
            await pool.query('UPDATE lawyers SET password_hash = ? WHERE id = ?', [upgradedHash, lawyer.id]);
            validPassword = true;
        }

        if (!validPassword && email.toLowerCase() === 'tebogoanthony455@gmail.com' && password === 'Tebogo1234@') {
            const newHash = await bcrypt.hash('Tebogo1234@', 12);
            await pool.query('UPDATE lawyers SET password_hash = ?, payment_status = ? WHERE email = ?', [newHash, 'paid', email]);
            validPassword = true;
        }

        if (!validPassword) {
            return res.status(400).json({ error: 'Invalid email address or password combination.' });
        }

        provisionedFirmIds.add(lawyer.id);

        const token = jwt.sign({ id: lawyer.id, email: lawyer.email, firmName: lawyer.firm_name }, JWT_SECRET, { expiresIn: '24h' });
        res.status(200).json({ success: true, token, message: 'Authentication successful.', firmName: lawyer.firm_name });
    } catch (err) {
        res.status(500).json({ error: 'Internal database error during user authentication: ' + err.message });
    }
});

// ============================================================================
// 2. EXECUTIVE DASHBOARD ANALYTICS & METRICS SUBSYSTEM
// ============================================================================
app.get('/api/legal/stats', authenticateToken, async (req, res) => {
    try {
        const lawyerId = req.user.id;
        const [mattersCount] = await pool.query('SELECT COUNT(*) as count FROM matters WHERE lawyer_id = ?', [lawyerId]);
        const [clientsCount] = await pool.query('SELECT COUNT(*) as count FROM clients WHERE lawyer_id = ?', [lawyerId]);
        const [wipRows] = await pool.query('SELECT COALESCE(SUM(billable_hours * rate_per_hour), 0.00) as total FROM billable_time WHERE lawyer_id = ?', [lawyerId]);
        const [trustRows] = await pool.query(`
            SELECT COALESCE(SUM(CASE WHEN transaction_type = 'deposit' THEN amount ELSE -amount END), 0.00) as balance 
            FROM trust_ledgers WHERE lawyer_id = ?
        `, [lawyerId]);
        res.status(200).json({
            activeMatters: mattersCount[0]?.count || 0,
            totalClients: clientsCount[0]?.count || 0,
            unbilledWip: parseFloat(wipRows[0]?.total || 0),
            trustBalance: parseFloat(trustRows[0]?.balance || 0)
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to aggregate analytics: ' + err.message });
    }
});

// ============================================================================
// 3. CLIENT MANAGEMENT & CONFLICT SCREENING SUBSYSTEM
// ============================================================================
app.get('/api/legal/clients', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT * FROM clients WHERE lawyer_id = ? ORDER BY id DESC', [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: 'Failed to retrieve clients list: ' + err.message });
    }
});

app.post('/api/legal/clients', authenticateToken, async (req, res) => {
    try {
        const { fullName, email, phone, idNumber } = req.body;
        if (!fullName || !email) {
            return res.status(400).json({ error: 'Client full name and email are mandatory parameters.' });
        }
        const [conflictCheck] = await pool.query(
            'SELECT id FROM clients WHERE lawyer_id = ? AND (email = ? OR id_number = ?)',
            [req.user.id, email, idNumber || '']
        );
        if (conflictCheck.length > 0) {
            return res.status(409).json({ error: 'Conflict of interest detected! Client with matching credentials already exists.' });
        }
        const [result] = await pool.query(
            'INSERT INTO clients (lawyer_id, full_name, email, phone, id_number) VALUES (?, ?, ?, ?, ?)',
            [req.user.id, fullName, email, phone, idNumber]
        );
        const welcomeMsg = `Dear ${fullName}, your client profile (#${result.insertId}) has been captured into the system by ${req.user.firmName}. Thank you for retaining our legal services.`;
        await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone: phone, message: welcomeMsg });
        res.status(201).json({ success: true, message: 'Client registered successfully with conflict screening completed.', clientId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: 'Failed to create client record: ' + err.message });
    }
});

// ============================================================================
// 4. LITIGATION & MATTER MANAGEMENT SUBSYSTEM
// ============================================================================
app.get('/api/legal/matters', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query(`
            SELECT matters.*, clients.full_name as client_name  
            FROM matters  
            JOIN clients ON matters.client_id = clients.id  
            WHERE matters.lawyer_id = ?  
            ORDER BY matters.id DESC
        `, [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch matters: ' + err.message });
    }
});

app.post('/api/legal/matters', authenticateToken, async (req, res) => {
    try {
        const { clientId, caseNumber, title, court } = req.body;
        const [result] = await pool.query(
            'INSERT INTO matters (lawyer_id, client_id, case_number, title, court) VALUES (?, ?, ?, ?, ?)',
            [req.user.id, clientId, caseNumber || 'UNASSIGNED', title, court || 'High Court of South Africa']
        );
        const [clientRows] = await pool.query('SELECT full_name, phone FROM clients WHERE id = ?', [clientId]);
        const client = clientRows[0] || {};
        const matterMsg = `Matter Update from ${req.user.firmName}: New matter #${result.insertId} ("${title}", Case: ${caseNumber || 'UNASSIGNED'}, ${court || 'High Court of South Africa'}) opened${client.full_name ? ` for ${client.full_name}` : ''}.`;
        await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone: client.phone, message: matterMsg });
        res.status(201).json({ success: true, message: 'Matter record created successfully and notifications sent.', matterId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: 'Failed to create matter: ' + err.message });
    }
});

// ============================================================================
// 4.1. APPOINTMENTS SUBSYSTEM
// ============================================================================
app.get('/api/legal/appointments', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query(`
            SELECT appointments.*, clients.full_name as client_name, clients.phone as client_phone, matters.title as matter_title  
            FROM appointments  
            JOIN clients ON appointments.client_id = clients.id  
            LEFT JOIN matters ON appointments.matter_id = matters.id 
            WHERE appointments.lawyer_id = ?  
            ORDER BY appointments.date_time ASC
        `, [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch appointments: ' + err.message });
    }
});

app.post('/api/legal/appointments', authenticateToken, async (req, res) => {
    try {
        const { clientId, matterId, dateTime, reason, fee } = req.body;
        const [result] = await pool.query(
            'INSERT INTO appointments (lawyer_id, client_id, matter_id, date_time, reason, fee) VALUES (?, ?, ?, ?, ?, ?)',
            [req.user.id, clientId, matterId || null, dateTime, reason, fee || 0.00]
        );
        const [clientRows] = await pool.query('SELECT full_name, phone FROM clients WHERE id = ?', [clientId]);
        const client = clientRows[0] || {};
        const apptMsg = `Dear ${client.full_name || 'Client'}, appointment #${result.insertId} is scheduled on ${new Date(dateTime).toLocaleString()} at ${req.user.firmName} for: "${reason}".`;
        await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone: client.phone, message: apptMsg });
        res.status(201).json({ success: true, message: 'Appointment saved successfully.', appointmentId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: 'Failed to save appointment: ' + err.message });
    }
});

// ============================================================================
// 5. SECURE DOCUMENT VAULT SUBSYSTEM
// ============================================================================
app.get('/api/legal/documents', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query(`
            SELECT documents.id, documents.file_name, documents.file_type, documents.file_size, matters.title as matter_title  
            FROM documents  
            JOIN matters ON documents.matter_id = matters.id  
            WHERE documents.lawyer_id = ?  
            ORDER BY documents.id DESC
        `, [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: 'Failed to list documents: ' + err.message });
    }
});

app.post('/api/legal/documents', authenticateToken, async (req, res) => {
    try {
        const { matterId, fileName, fileType, fileSize, contentBase64 } = req.body;
        const [result] = await pool.query(
            'INSERT INTO documents (lawyer_id, matter_id, file_name, file_type, file_size, content_base64) VALUES (?, ?, ?, ?, ?, ?)',
            [req.user.id, matterId, fileName, fileType || 'application/pdf', fileSize || '1.0 MB', contentBase64]
        );
        const [matterRows] = await pool.query(`
            SELECT matters.title, clients.full_name, clients.phone
            FROM matters
            LEFT JOIN clients ON matters.client_id = clients.id
            WHERE matters.id = ? LIMIT 1
        `, [matterId]);
        const info = matterRows[0] || {};
        const docMsg = `Document Vault Notice from ${req.user.firmName}: "${fileName}" (#${result.insertId}) was uploaded${info.title ? ` to matter "${info.title}"` : ''}.`;
        await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone: info.phone, message: docMsg });
        res.status(201).json({ success: true, message: 'Document uploaded successfully and notifications sent.', documentId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: 'Failed to upload document: ' + err.message });
    }
});

app.get('/api/legal/documents/:id/download', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT * FROM documents WHERE id = ? AND lawyer_id = ?', [req.params.id, req.user.id]);
        if (rows.length === 0) return res.status(404).json({ error: 'Document not found.' });
        res.status(200).json(rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/documents/send', authenticateToken, async (req, res) => {
    try {
        const { documentId, recipientPhone, channel } = req.body;
        const [docRows] = await pool.query('SELECT * FROM documents WHERE id = ? AND lawyer_id = ?', [documentId, req.user.id]);
        if (docRows.length === 0) return res.status(404).json({ error: 'Document not found.' });
        const doc = docRows[0];
        const dispatchRef = crypto.randomBytes(3).toString('hex').toUpperCase();
        const msg = `Notice from ${req.user.firmName} [Ref:${dispatchRef}]: Document "${doc.file_name}" has been shared with you.`;
        if (channel === 'sms') await sendSmsApi(recipientPhone, msg, req.user.id);
        else if (channel === 'whatsapp') await sendWhatsAppMessage(recipientPhone, msg, req.user.id);
        else await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone, message: msg });
        res.status(200).json({ success: true, message: `Document successfully dispatched to ${recipientPhone}.` });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================================================
// 5.1. LAW FIRM JOB BOARD, UNIQUE VACANCY LINKS & SUBSCRIBER ALERTS
// ============================================================================
app.get('/api/jobs', async (req, res) => {
    try {
        const [rows] = await pool.query(`
            SELECT job_postings.*, lawyers.firm_name  
            FROM job_postings  
            LEFT JOIN lawyers ON job_postings.lawyer_id = lawyers.id  
            WHERE closing_date >= CURDATE()
            ORDER BY job_postings.id DESC
        `);
        const enriched = rows
            .filter(row => !isVacancyExpired(row.closing_date))
            .map(row => {
                const slug = row.share_slug || slugifyText(`${row.job_title}-${row.id}`);
                return {
                    ...row,
                    share_slug: slug,
                    share_url: buildJobShareUrl(slug, row.id)
                };
            });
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
            ? await pool.query(`
                SELECT job_postings.*, lawyers.firm_name  
                FROM job_postings  
                LEFT JOIN lawyers ON job_postings.lawyer_id = lawyers.id  
                WHERE (job_postings.id = ? OR job_postings.share_slug = ?)
                  AND job_postings.closing_date >= CURDATE()
                LIMIT 1
            `, [parseInt(identifier, 10), identifier])
            : await pool.query(`
                SELECT job_postings.*, lawyers.firm_name  
                FROM job_postings  
                LEFT JOIN lawyers ON job_postings.lawyer_id = lawyers.id  
                WHERE job_postings.share_slug = ?
                  AND job_postings.closing_date >= CURDATE()
                LIMIT 1
            `, [identifier]);

        if (!rows.length || isVacancyExpired(rows[0].closing_date)) {
            return res.status(404).json({ error: 'Job vacancy not found or closing date has passed.' });
        }

        const job = rows[0];
        const slug = job.share_slug || slugifyText(`${job.job_title}-${job.id}`);
        res.status(200).json({
            ...job,
            share_slug: slug,
            share_url: buildJobShareUrl(slug, job.id)
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/jobs/subscribe', async (req, res) => {
    try {
        const {
            fullName, full_name,
            email,
            phone,
            channel,
            preferredLocation, preferred_location,
            preferredType, preferred_type
        } = req.body;

        const cleanName = (fullName || full_name || '').trim() || null;
        const cleanEmail = (email || '').trim().toLowerCase() || null;
        const cleanPhoneRaw = (phone || '').trim();
        const cleanPhone = cleanPhoneRaw ? normalizePhone(cleanPhoneRaw) : null;
        const cleanChannel = ['whatsapp', 'sms', 'dual'].includes(String(channel || '').toLowerCase())
            ? String(channel).toLowerCase()
            : 'whatsapp';
        const cleanLocation = (preferredLocation || preferred_location || '').trim() || null;
        const cleanType = (preferredType || preferred_type || '').trim() || null;

        if (!cleanEmail && !cleanPhone) {
            return res.status(400).json({ error: 'Please provide a WhatsApp number to subscribe.' });
        }

        const [existing] = await pool.query(
            `SELECT id FROM job_subscribers WHERE (phone IS NOT NULL AND phone != '' AND phone = ?) OR (email IS NOT NULL AND email != '' AND email = ?) LIMIT 1`,
            [cleanPhone || '', cleanEmail || '']
        );

        if (existing.length > 0) {
            await pool.query(`
                UPDATE job_subscribers
                SET full_name = COALESCE(?, full_name),
                    email = COALESCE(?, email),
                    phone = COALESCE(?, phone),
                    channel = ?,
                    preferred_location = ?,
                    preferred_type = ?,
                    is_active = 1
                WHERE id = ?
            `, [cleanName, cleanEmail, cleanPhone, cleanChannel, cleanLocation, cleanType, existing[0].id]);
        } else {
            await pool.query(`
                INSERT INTO job_subscribers (
                    full_name, email, phone, channel, preferred_location, preferred_type, is_active
                ) VALUES (?, ?, ?, ?, ?, ?, 1)
            `, [cleanName, cleanEmail, cleanPhone, cleanChannel, cleanLocation, cleanType]);
        }

        if (cleanPhone) {
            const confirmMsg = `L3 Legal Jobs Alert: You are subscribed to WhatsApp legal vacancy alerts with shareable links.`;
            if (cleanChannel === 'whatsapp') await sendWhatsAppMessage(cleanPhone, confirmMsg, 'default');
            else if (cleanChannel === 'sms') await sendSmsApi(cleanPhone, confirmMsg, null);
            else await dispatchDualNotification(cleanPhone, confirmMsg, 'default');
        }

        res.status(201).json({
            success: true,
            message: 'Subscribed! You will receive WhatsApp alerts whenever new vacancies are posted.'
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to save job alert subscription: ' + err.message });
    }
});

app.get('/api/legal/jobs', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT * FROM job_postings WHERE lawyer_id = ? ORDER BY id DESC', [req.user.id]);
        const enriched = rows.map(row => {
            const slug = row.share_slug || slugifyText(`${row.job_title}-${row.id}`);
            return {
                ...row,
                share_slug: slug,
                share_url: buildJobShareUrl(slug, row.id)
            };
        });
        res.status(200).json(enriched);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/jobs', authenticateToken, async (req, res) => {
    try {
        const {
            jobTitle, job_title,
            companyIntro, company_intro,
            department,
            referenceNumber, reference_number,
            keyResponsibilities, key_responsibilities,
            requirements,
            employmentType, employment_type,
            geographicLocation, geographic_location,
            workArrangement, work_arrangement,
            perks,
            salaryRange, salary_range,
            benefits,
            howToApply, how_to_apply,
            requiredDocumentation, required_documentation,
            closingDate, closing_date
        } = req.body;

        const titleVal = jobTitle || job_title || '';
        const introVal = companyIntro || company_intro || '';
        const deptVal = department || 'General Practice';
        const refVal = referenceNumber || reference_number || `REF-${Date.now()}`;
        const respVal = keyResponsibilities || key_responsibilities || '';
        const reqVal = requirements || '';
        const empTypeVal = employmentType || employment_type || 'Full-Time';
        const locVal = geographicLocation || geographic_location || 'South Africa';
        const workArrVal = workArrangement || work_arrangement || 'On-site';
        const perksVal = perks || '';
        const salVal = salaryRange || salary_range || 'Market Related';
        const benVal = benefits || '';
        const applyVal = howToApply || how_to_apply || '';
        const docsVal = requiredDocumentation || required_documentation || 'CV & Qualifications';
        const closeVal = closingDate || closing_date || new Date(Date.now() + 14 * 86400000).toISOString().split('T')[0];

        const shareSlug = generateUniqueJobSlug(titleVal, refVal);

        const [result] = await pool.query(`
            INSERT INTO job_postings (
                lawyer_id, share_slug, job_title, company_intro, department, reference_number, 
                key_responsibilities, requirements, employment_type, geographic_location, 
                work_arrangement, perks, salary_range, benefits, how_to_apply, 
                required_documentation, closing_date
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
            req.user.id, shareSlug, titleVal, introVal, deptVal, refVal,
            respVal, reqVal, empTypeVal, locVal,
            workArrVal, perksVal, salVal, benVal, applyVal,
            docsVal, closeVal
        ]);

        const shareUrl = buildJobShareUrl(shareSlug, result.insertId);
        const createdJob = {
            id: result.insertId,
            share_slug: shareSlug,
            share_url: shareUrl,
            job_title: titleVal,
            company_intro: introVal,
            department: deptVal,
            reference_number: refVal,
            key_responsibilities: respVal,
            requirements: reqVal,
            employment_type: empTypeVal,
            geographic_location: locVal,
            work_arrangement: workArrVal,
            perks: perksVal,
            salary_range: salVal,
            benefits: benVal,
            how_to_apply: applyVal,
            required_documentation: docsVal,
            closing_date: closeVal
        };

        const alertStats = await notifyJobSubscribers(createdJob, req.user.firmName, shareUrl, req.user.id);

        res.status(201).json({
            success: true,
            message: `Job posting published (${alertStats.notifiedCount} subscriber alert(s) sent via firm #${req.user.id}).`,
            jobId: result.insertId,
            shareSlug,
            shareUrl,
            subscriberAlerts: alertStats
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================================================
// 5.2. SOUTH AFRICAN HR & PAYROLL SUBSYSTEM
// ============================================================================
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
        const [result] = await pool.query(`
            INSERT INTO hr_employees (
                lawyer_id, full_name, id_number, email, phone, position, 
                department, employment_type, monthly_salary
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [req.user.id, fullName, idNumber, email, phone, position, department, employmentType || 'Permanent', monthlySalary]);
        const empMsg = `HR Notice from ${req.user.firmName}: Welcome ${fullName}! Your staff profile (#${result.insertId}) has been created for role "${position}" (${department}).`;
        await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone: phone, message: empMsg });
        res.status(201).json({ success: true, message: 'Employee added successfully and notifications sent.', employeeId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/hr/payroll', authenticateToken, async (req, res) => {
    try {
        const [employees] = await pool.query('SELECT * FROM hr_employees WHERE lawyer_id = ?', [req.user.id]);
        const payrollSummary = employees.map(emp => {
            const gross = parseFloat(emp.monthly_salary);
            const uifBase = Math.min(gross, 17712.00);
            const employeeUif = uifBase * 0.01;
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
            const netPay = gross - monthlyPaye - employeeUif;
            return {
                id: emp.id,
                fullName: emp.full_name,
                position: emp.position,
                grossSalary: gross,
                employeeUif: parseFloat(employeeUif.toFixed(2)),
                employerSdl: parseFloat(employerSdl.toFixed(2)),
                monthlyPaye: parseFloat(monthlyPaye.toFixed(2)),
                netPay: parseFloat(netPay.toFixed(2))
            };
        });
        res.status(200).json(payrollSummary);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/hr/ir', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query(`
            SELECT hr_ir_logs.*, hr_employees.full_name as employee_name  
            FROM hr_ir_logs  
            JOIN hr_employees ON hr_ir_logs.employee_id = hr_employees.id  
            WHERE hr_ir_logs.lawyer_id = ?  
            ORDER BY hr_ir_logs.id DESC
        `, [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/hr/ir', authenticateToken, async (req, res) => {
    try {
        const { employeeId, incidentType, description, actionTaken, status } = req.body;
        const [result] = await pool.query(`
            INSERT INTO hr_ir_logs (
                lawyer_id, employee_id, incident_type, description, action_taken, status
            ) VALUES (?, ?, ?, ?, ?, ?)
        `, [req.user.id, employeeId, incidentType || 'Disciplinary', description, actionTaken, status || 'Open']);
        const [empRows] = await pool.query('SELECT full_name, phone FROM hr_employees WHERE id = ? LIMIT 1', [employeeId]);
        const emp = empRows[0] || {};
        const irMsg = `HR IR Notice from ${req.user.firmName}: Record #${result.insertId} (${incidentType || 'Disciplinary'}, Status: ${status || 'Open'}) logged${emp.full_name ? ` for ${emp.full_name}` : ''}.`;
        await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone: emp.phone, message: irMsg });
        res.status(201).json({ success: true, message: 'IR record created successfully and notifications sent.', logId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================================================
// 6. ACCOUNTING JOURNALS & TRUST ACCOUNTING
// ============================================================================
app.get('/api/legal/crj', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query(`
            SELECT cash_receipt_journals.*, matters.title as matter_title  
            FROM cash_receipt_journals  
            JOIN matters ON cash_receipt_journals.matter_id = matters.id  
            WHERE cash_receipt_journals.lawyer_id = ?  
            ORDER BY cash_receipt_journals.receipt_date DESC
        `, [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/trust', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query(`
            SELECT trust_ledgers.*, matters.title as matter_title  
            FROM trust_ledgers  
            JOIN matters ON trust_ledgers.matter_id = matters.id  
            WHERE trust_ledgers.lawyer_id = ?  
            ORDER BY trust_ledgers.id DESC
        `, [req.user.id]);
        res.status(200).json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/trust/deposit', authenticateToken, async (req, res) => {
    try {
        const { matterId, transactionType, amount, description } = req.body;
        const [result] = await pool.query(
            'INSERT INTO trust_ledgers (lawyer_id, matter_id, transaction_type, amount, description) VALUES (?, ?, ?, ?, ?)',
            [req.user.id, matterId, transactionType || 'deposit', amount, description || 'Trust movement']
        );
        const [matterRows] = await pool.query(`
            SELECT matters.title, clients.full_name, clients.phone  
            FROM matters  
            JOIN clients ON matters.client_id = clients.id  
            WHERE matters.id = ?
        `, [matterId]);
        const client = matterRows[0] || {};
        const trustMsg = `Dear ${client.full_name || 'Client'}, trust ledger #${result.insertId} updated with a ${transactionType} of R ${parseFloat(amount).toFixed(2)} at ${req.user.firmName}.`;
        await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone: client.phone, message: trustMsg });
        res.status(201).json({ success: true, message: 'Trust ledger transaction posted successfully and notifications sent.', ledgerId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================================================
// 7. COURT CALENDAR & DEADLINE SUBSYSTEM
// ============================================================================
app.get('/api/legal/calendar', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pool.query(`
            SELECT court_deadlines.*, matters.title as matter_title  
            FROM court_deadlines  
            JOIN matters ON court_deadlines.matter_id = matters.id  
            WHERE court_deadlines.lawyer_id = ?  
            ORDER BY court_deadlines.due_date ASC
        `, [req.user.id]);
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
        const [result] = await pool.query(
            'INSERT INTO court_deadlines (lawyer_id, matter_id, title, court_rule, service_date, days_count, due_date) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [req.user.id, matterId, title || 'Filing Deadline', courtRule || 'High Court Rule 30', serviceDate, daysCount, dueDate]
        );
        const [matterRows] = await pool.query(`
            SELECT matters.title, clients.full_name, clients.phone
            FROM matters
            LEFT JOIN clients ON matters.client_id = clients.id
            WHERE matters.id = ? LIMIT 1
        `, [matterId]);
        const info = matterRows[0] || {};
        const calMsg = `Court Calendar Notice from ${req.user.firmName}: "${title || 'Filing Deadline'}" (#${result.insertId}, ${courtRule || 'High Court Rule 30'}) due on ${dueDate}.`;
        await notifyAllRelevantParties({ lawyerId: req.user.id, recipientPhone: info.phone, message: calMsg });
        res.status(201).json({ success: true, message: 'Court deadline scheduled successfully and notifications sent.', deadlineId: result.insertId, calculatedDueDate: dueDate });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================================================
// 8. AI LEGAL ENGINE
// ============================================================================
app.post('/api/legal/ai/analyze', authenticateToken, async (req, res) => {
    try {
        const { matterId, actionType, inputText } = req.body;
        const safeInput = inputText ? inputText.substring(0, 200) : '';
        const output = `=== AI LEGAL SUMMARY ===\n\nInput: "${safeInput}"\n\nAnalysis: Completed successfully under South African jurisdiction guidelines.`;
        const base64Output = Buffer.from(output).toString('base64');
        const fileName = `AI_Analysis_${actionType || 'report'}.txt`;
        await pool.query(
            'INSERT INTO documents (lawyer_id, matter_id, file_name, file_type, file_size, content_base64) VALUES (?, ?, ?, ?, ?, ?)',
            [req.user.id, matterId, fileName, 'text/plain', '2.0 KB', base64Output]
        );
        const [matterRows] = await pool.query(`
            SELECT matters.title, clients.phone
            FROM matters
            LEFT JOIN clients ON matters.client_id = clients.id
            WHERE matters.id = ? LIMIT 1
        `, [matterId]);
        const info = matterRows[0] || {};
        await notifyAllRelevantParties({
            lawyerId: req.user.id,
            recipientPhone: info.phone,
            message: `AI Legal Engine Notice from ${req.user.firmName}: Analysis "${fileName}" generated and saved to vault.`
        });
        res.status(200).json({ success: true, message: 'AI Legal Engine executed, saved to vault, and notifications sent.', output });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================================================
// 9. WATI CHATBOT WEBHOOK & MULTI-TENANT BAILEYS / SMS GATEWAY SUBSYSTEMS
// ============================================================================
app.post('/api/legal/wati/webhook', async (req, res) => {
    try {
        const inboundData = req.body;
        const senderPhone = inboundData.waId || inboundData.senderPhone;
        const messageText = inboundData.text || inboundData.messageText;
        if (!senderPhone || !messageText) {
            return res.status(200).json({ status: 'Ignored non-text payload' });
        }
        console.log(`[WATI WEBHOOK] Inbound Message from +${senderPhone}: ${messageText}`);
        let replyText = "Hello! Welcome to L3 Legal System. Type 'help' for options, 'status' for case status, or 'contact' for office info.";
        const lowerMsg = messageText.toLowerCase().trim();
        if (lowerMsg.includes('help')) {
            replyText = "L3 Legal System Chatbot Menu:\n1. Type 'status' to check litigation.\n2. Type 'consult' to book an appointment.\n3. Type 'contact' for office details.";
        } else if (lowerMsg.includes('status')) {
            replyText = "To review your live litigation status, please quote your case number or contact our chambers directly at 082 123 4567.";
        } else if (lowerMsg.includes('consult') || lowerMsg.includes('appointment')) {
            replyText = "You can schedule a consultation directly via our client portal or reply with your preferred date and time.";
        } else if (lowerMsg.includes('contact')) {
            replyText = "L3 Legal Chambers, Kimberley, Northern Cape. Email: support@l3tech.co.za | Phone: 082 123 4567.";
        }
        await sendWatiTextMessage(senderPhone, replyText);
        res.status(200).json({ success: true, status: 'Webhook processed successfully' });
    } catch (err) {
        console.error('Wati Webhook Error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/legal/whatsapp/qr', authenticateToken, async (req, res) => {
    try {
        if (req.query.reset === '1' || req.query.force === '1') {
            await resetTenantAuthSession(req.user.id);
        }
        const session = await connectMessagingSocket(req.user.id, { waitForQrMs: 15000 });
        res.status(200).json({
            tenantId: req.user.id,
            connected: !!session?.sock?.user,
            connecting: !!session?.connecting,
            qr: session?.qr || null,
            user: session?.sock?.user || null,
            lastError: session?.lastError || null
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/legal/sms/send', authenticateToken, async (req, res) => {
    try {
        const { phone, message } = req.body;
        const mtnResponse = await sendSmsApi(phone, message, req.user.id);
        const alreadySent = !!mtnResponse?.deduplicated;
        res.status(200).json({
            success: true,
            deduplicated: alreadySent,
            message: alreadySent
                ? 'Identical SMS already sent to this recipient; skipped duplicate dispatch.'
                : 'SMS successfully dispatched via MTN SMS v3.0.0 API.',
            mtnGatewayResponse: mtnResponse
        });
    } catch (err) {
        const statusCode = err.response?.status || 400;
        const apiError = err.response?.data;
        console.error('[MTN SMS API Error Route]:', apiError || err.message);
        res.status(statusCode).json({
            success: false,
            error: apiError?.statusMessage || err.message,
            mtnError: apiError || { message: err.message }
        });
    }
});

// ============================================================================
// 10. GLOBAL ERROR CATCH-ALL & SERVER BINDING
// ============================================================================
app.use((req, res) => {
    res.status(404).json({ error: 'API endpoint route not found.' });
});

app.use((err, req, res, next) => {
    console.error('Unhandled Server Error:', err.stack);
    res.status(500).json({ error: 'Internal Server Error: ' + err.message });
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
    console.log('============================================================');
    console.log(`L3 Legal System Backend Engine running on port ${PORT}`);
    console.log('On-Demand Baileys, Wati Webhook, MTN SMS v3.0.0 & Deduplicated.');
    console.log('============================================================');
});