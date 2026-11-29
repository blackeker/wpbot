import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { dataPath } from '../config.js';

const dbPath = path.join(dataPath || './data', 'whitelist.db');
const dbDir = path.dirname(dbPath);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const db = new Database(dbPath);

// Initialize table
db.exec(`
  CREATE TABLE IF NOT EXISTS whitelist (
    phone TEXT PRIMARY KEY,
    addedAt TEXT,
    addedBy TEXT,
    note TEXT
  );
`);

/**
 * Clean phone number to canonical digits only (e.g. "905351029544")
 */
export function normalizePhoneNumber(phone) {
  if (!phone) return '';
  let cleaned = String(phone).replace(/[^0-9]/g, '');
  // If starts with 0 and 11 digits (e.g. 05351029544) -> convert to 905351029544
  if (cleaned.startsWith('0') && cleaned.length === 11) {
    cleaned = '9' + cleaned;
  }
  // If 10 digits without country code (e.g. 5351029544) -> 905351029544
  if (cleaned.length === 10 && cleaned.startsWith('5')) {
    cleaned = '90' + cleaned;
  }
  return cleaned;
}

/**
 * Add phone number to whitelist
 */
export function addToWhitelist(phone, addedBy = 'system', note = '') {
  const normalized = normalizePhoneNumber(phone);
  if (!normalized || normalized.length < 7) {
    return { success: false, message: 'Geçersiz telefon numarası.' };
  }
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO whitelist (phone, addedAt, addedBy, note)
    VALUES (?, ?, ?, ?)
  `);
  stmt.run(normalized, new Date().toISOString(), addedBy, note);
  return { success: true, phone: normalized };
}

/**
 * Remove phone number from whitelist
 */
export function removeFromWhitelist(phone) {
  const normalized = normalizePhoneNumber(phone);
  if (!normalized) return { success: false };
  const stmt = db.prepare('DELETE FROM whitelist WHERE phone = ?');
  const info = stmt.run(normalized);
  return { success: info.changes > 0, phone: normalized };
}

/**
 * Check if a phone number or sender JID/LID is whitelisted
 */
export function isWhitelisted(phoneOrJid) {
  if (!phoneOrJid) return false;
  const normalized = normalizePhoneNumber(phoneOrJid);
  if (!normalized) return false;
  
  // Direct match
  const row = db.prepare('SELECT phone FROM whitelist WHERE phone = ?').get(normalized);
  if (row) return true;

  // Last 10 digits match (e.g. 5351029544)
  if (normalized.length >= 10) {
    const last10 = normalized.slice(-10);
    const all = db.prepare('SELECT phone FROM whitelist').all();
    return all.some(item => item.phone.slice(-10) === last10);
  }

  return false;
}

/**
 * Get all whitelisted numbers
 */
export function getWhitelist() {
  return db.prepare('SELECT * FROM whitelist ORDER BY addedAt DESC').all();
}
