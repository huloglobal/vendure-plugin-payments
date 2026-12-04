// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Injectable, OnModuleInit } from '@nestjs/common';
import { Logger, TransactionalConnection } from '@vendure/core';
import { adapterFor } from '@huloglobal/vendure-licence-sdk';
import { configureRuntime } from './runtime';

export const loggerCtx = 'HuloPayments';

export type TxnKind = 'authorize' | 'capture' | 'cancel' | 'refund' | 'dispute' | 'failure' | 'renewal' | 'paylink';
export type TxnStatus = 'ok' | 'failed' | 'pending' | 'open' | 'won' | 'lost';

export interface TxnInput {
    channelId?: number | null;
    provider: string;
    kind: TxnKind;
    status: TxnStatus;
    orderId?: number | null;
    orderCode?: string | null;
    paymentRef?: string | null;
    amount?: number | null;
    currency?: string | null;
    reason?: string | null;
    meta?: Record<string, any> | null;
}

export interface ChannelSettings {
    channelId: number;
    /** Provider handler codes in preferred order (first = default). */
    providerOrder: string[];
    /** After a decline, offer the next provider in `providerOrder` first (premium; see core/fallback.ts). */
    fallbackOnFailure: boolean;
    /**
     * Refunds made in the provider's own dashboard become Vendure refunds on the order's payment
     * (once each, never more than is left to refund). Off by default so an existing install's
     * refund handling does not change until the admin turns it on.
     */
    reconcileRefunds: boolean;
    /** Offer "save this card" to signed-in customers by default. */
    saveCardsDefault: boolean;
    /** Per handler code: { type: 'percent'|'fixed', value } added as a surcharge line. */
    surcharges: Record<string, { type: 'percent' | 'fixed'; value: number; label?: string }>;
    /** Where dispute / failed-renewal alerts go. */
    opsEmail: string;
    /** Days before a past-due subscription is cancelled by the scheduler. */
    dunningDays: number;
    /** Hosted checkout page branding. */
    hostedBrandName: string;
    hostedAccent: string;
    hostedLogoUrl: string;
}

export const DEFAULT_SETTINGS: Omit<ChannelSettings, 'channelId'> = {
    providerOrder: ['hulo-stripe', 'hulo-adyen', 'hulo-checkout-com', 'hulo-square', 'hulo-braintree', 'hulo-paypal', 'hulo-mollie', 'hulo-gocardless', 'hulo-coinbase', 'hulo-bank-transfer', 'hulo-pay-later'],
    fallbackOnFailure: true,
    reconcileRefunds: false,
    saveCardsDefault: true,
    surcharges: {},
    opsEmail: '',
    dunningDays: 7,
    hostedBrandName: '',
    hostedAccent: '#1d4ed8',
    hostedLogoUrl: '',
};

/**
 * The payments ledger: every authorisation, capture, refund, dispute,
 * failure, renewal and pay-link lands here regardless of provider, which
 * is what makes one dashboard (and one reconciliation) possible. Also owns
 * webhook idempotency, provider customer references and channel settings.
 *
 * @docsCategory Services
 * @category Services
 */
@Injectable()
export class LedgerService implements OnModuleInit {
    constructor(private connection: TransactionalConnection) {}
    private get db() { return adapterFor(this.connection.rawConnection); }

    async onModuleInit() {
        await this.ensureSchema();
        // Ops alerts go to the channel's own address (Settings → Operations) before the `ops.email` option.
        configureRuntime({
            channelOpsEmail: async channelId => (await this.getSettings(channelId)).opsEmail || null,
            channelBranding: channelId => this.channelBranding(channelId),
        });
        // Retention for the webhook idempotency log: 180 days is far beyond any provider's redelivery window.
        const purge = () => this.db.query(`DELETE FROM hulo_payment_event WHERE receivedAt < DATE_SUB(NOW(), INTERVAL 180 DAY)`).catch(() => undefined);
        void purge();
        const t = setInterval(purge, 12 * 3600_000);
        if (typeof t.unref === 'function') t.unref();
    }

    /**
     * E-mail branding for a channel: the hosted page's brand name (else the channel code), its accent
     * when changed from the stock blue, and its logo. Never throws.
     */
    async channelBranding(channelId: number | null): Promise<{ storeName: string; accentColor: string | null; logoUrl: string | null }> {
        try {
            const id = Number(channelId) || 1;
            const s = await this.getSettings(id);
            let storeName = String(s.hostedBrandName || '').trim();
            if (!storeName) {
                const [row] = await this.db.query(`SELECT code FROM channel WHERE id = ?`, [id]).catch(() => [] as any[]);
                const code = String(row?.code || '');
                storeName = code && code !== '__default_channel__' ? code : '';
            }
            const accent = s.hostedAccent && s.hostedAccent.toLowerCase() !== DEFAULT_SETTINGS.hostedAccent ? s.hostedAccent : null;
            return { storeName, accentColor: accent, logoUrl: s.hostedLogoUrl || null };
        } catch {
            return { storeName: '', accentColor: null, logoUrl: null };
        }
    }

    /** `ALTER TABLE … ADD COLUMN IF NOT EXISTS` is MariaDB/Postgres syntax; MySQL 8 needs the check up front. */
    private async addColumnIfMissing(table: string, column: string, ddl: string): Promise<void> {
        const scope = this.db.dialect === 'postgres' ? 'table_catalog = current_database() AND table_schema = current_schema()' : 'table_schema = DATABASE()';
        const rows: any[] = await this.db.query(
            `SELECT COUNT(*) AS n FROM information_schema.columns WHERE ${scope} AND LOWER(table_name) = LOWER(?) AND LOWER(column_name) = LOWER(?)`, [table, column],
        ).catch(() => []);
        if (Number(rows?.[0]?.n ?? rows?.[0]?.N ?? 0) > 0) return;
        try { await this.db.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`); }
        catch (e: any) { if (!/duplicate|exists/i.test(String(e?.message || ''))) throw e; }
    }

    /** A pay-by-link was issued for this order and nothing has completed it yet. */
    async hasPendingPayLink(orderCode: string): Promise<boolean> {
        const rows: any[] = await this.db.query(
            `SELECT id FROM hulo_payment_txn WHERE kind = 'paylink' AND status = 'pending' AND orderCode = ? AND provider <> 'hulo-hosted' ORDER BY id DESC LIMIT 1`, [orderCode],
        ).catch(() => []);
        return !!rows?.length;
    }

    /** Every pay link issued for an order, newest first (provider links and hosted-page links). */
    async payLinksFor(orderCode: string): Promise<Array<{ id: number; provider: string; status: string; amount: number | null; currency: string | null; ref: string | null; url: string | null; expiresAt: string | null; mode: 'hosted' | 'provider'; createdAt: any }>> {
        const rows: any[] = await this.db.query(
            `SELECT id, provider, status, amount, currency, paymentRef, meta, createdAt FROM hulo_payment_txn WHERE kind = 'paylink' AND orderCode = ? ORDER BY id DESC LIMIT 50`, [orderCode],
        ).catch(() => []);
        return rows.map(r => {
            let meta: any = {};
            try { meta = r.meta ? JSON.parse(r.meta) : {}; } catch { /* keep empty */ }
            return { id: Number(r.id), provider: r.provider, status: r.status, amount: r.amount == null ? null : Number(r.amount), currency: r.currency || null, ref: r.paymentRef || null, url: meta.url || null, expiresAt: meta.expiresAt || null, mode: r.provider === 'hulo-hosted' ? 'hosted' : 'provider', createdAt: r.createdAt };
        });
    }

    /** A hosted-page pay link was paid: its pending ledger row becomes `ok` (once). */
    async completeHostedPayLink(orderCode: string, ref: string): Promise<void> {
        await this.db.query(
            `UPDATE hulo_payment_txn SET status = 'ok' WHERE kind = 'paylink' AND provider = 'hulo-hosted' AND status = 'pending' AND orderCode = ? AND paymentRef = ?`, [orderCode, ref],
        ).catch(() => undefined);
    }

    /**
     * True when this refund id was written by the plugin's own refund flow (the handler's
     * `createRefund` records the provider's refund id before Vendure commits its refund).
     * Rows written for refunds reconciled from the provider's dashboard carry `"origin":"provider"`.
     */
    async isOwnRefund(provider: string, refundRef: string): Promise<boolean> {
        const rows: any[] = await this.db.query(
            `SELECT meta FROM hulo_payment_txn WHERE kind = 'refund' AND provider = ? AND paymentRef = ? ORDER BY id DESC LIMIT 5`, [provider, String(refundRef).slice(0, 190)],
        ).catch(() => []);
        return rows.some(r => !/"origin":"provider"/.test(String(r.meta || '')));
    }

    async ensureSchema(): Promise<void> {
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS hulo_payment_txn (
                id INT AUTO_INCREMENT PRIMARY KEY,
                channelId INT NULL,
                provider VARCHAR(32) NOT NULL,
                kind VARCHAR(16) NOT NULL,
                status VARCHAR(16) NOT NULL,
                orderId INT NULL,
                orderCode VARCHAR(32) NULL,
                paymentRef VARCHAR(190) NULL,
                amount INT NULL,
                currency VARCHAR(3) NULL,
                reason VARCHAR(500) NULL,
                meta TEXT NULL,
                createdAt DATETIME NOT NULL,
                INDEX idx_hpt_created (createdAt),
                INDEX idx_hpt_order (orderCode),
                INDEX idx_hpt_ref (paymentRef),
                INDEX idx_hpt_kind (provider, kind, status)
            )`);
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS hulo_payment_event (
                id INT AUTO_INCREMENT PRIMARY KEY,
                provider VARCHAR(32) NOT NULL,
                eventId VARCHAR(190) NOT NULL,
                type VARCHAR(64) NOT NULL,
                orderCode VARCHAR(32) NULL,
                receivedAt DATETIME NOT NULL,
                processedAt DATETIME NULL,
                error VARCHAR(500) NULL,
                UNIQUE KEY uq_hpe (provider, eventId)
            )`);
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS hulo_payment_customer (
                id INT AUTO_INCREMENT PRIMARY KEY,
                provider VARCHAR(32) NOT NULL,
                customerId INT NOT NULL,
                email VARCHAR(190) NOT NULL DEFAULT '',
                providerCustomerRef VARCHAR(190) NOT NULL,
                createdAt DATETIME NOT NULL,
                UNIQUE KEY uq_hpc (provider, customerId)
            )`);
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS hulo_payment_settings (
                channelId INT PRIMARY KEY,
                providerOrder TEXT NULL,
                fallbackOnFailure TINYINT NOT NULL DEFAULT 1,
                saveCardsDefault TINYINT NOT NULL DEFAULT 1,
                surchargeJson TEXT NULL,
                opsEmail VARCHAR(190) NOT NULL DEFAULT '',
                dunningDays INT NOT NULL DEFAULT 7,
                updatedAt DATETIME NOT NULL
            )`);
        await this.addColumnIfMissing('hulo_payment_settings', 'hostedBrandName', `VARCHAR(120) NOT NULL DEFAULT ''`);
        await this.addColumnIfMissing('hulo_payment_settings', 'hostedAccent', `VARCHAR(16) NOT NULL DEFAULT '#1d4ed8'`);
        await this.addColumnIfMissing('hulo_payment_settings', 'hostedLogoUrl', `VARCHAR(500) NOT NULL DEFAULT ''`);
        // 0.4.0: reconcile refunds made in the provider dashboard (off until the admin turns it on).
        await this.addColumnIfMissing('hulo_payment_settings', 'reconcileRefunds', `TINYINT NOT NULL DEFAULT 0`);
        // 0.2.8: the admin list and dashboard filter by channel; Vendure never indexes payment.transactionId (webhook lookups).
        for (const ddl of [
            'CREATE INDEX IF NOT EXISTS idx_hpt_channel ON hulo_payment_txn (channelId, id)',
            'CREATE INDEX IF NOT EXISTS idx_hulo_payment_txref ON payment (`transactionId`)',
        ]) { try { await this.db.query(ddl); } catch { /* optional */ } }
    }

    /** Undo a claim so the provider's redelivery can be processed (the error is kept for the events list until then). */
    async releaseEvent(provider: string, eventId: string, error?: string): Promise<void> {
        await this.db.query(`DELETE FROM hulo_payment_event WHERE provider = ? AND eventId = ?`, [provider, String(eventId).slice(0, 190)]).catch(() => undefined);
        if (error) Logger.warn(`${provider} event ${eventId} released after error: ${String(error).slice(0, 200)}`, loggerCtx);
    }

    // ── Transactions ────────────────────────────────────────────────────
    async record(t: TxnInput): Promise<number> {
        try {
            const res = await this.db.query(
                `INSERT INTO hulo_payment_txn (channelId, provider, kind, status, orderId, orderCode, paymentRef, amount, currency, reason, meta, createdAt)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
                [t.channelId ?? null, t.provider, t.kind, t.status, t.orderId ?? null, t.orderCode ?? null,
                 t.paymentRef ? String(t.paymentRef).slice(0, 190) : null, t.amount ?? null,
                 t.currency ? String(t.currency).toUpperCase().slice(0, 3) : null,
                 t.reason ? String(t.reason).slice(0, 500) : null, t.meta ? JSON.stringify(t.meta).slice(0, 60000) : null],
                { needInsertId: true },
            );
            return Number(res?.insertId || 0);
        } catch (e: any) {
            Logger.warn(`ledger write failed: ${e.message}`, loggerCtx);
            return 0;
        }
    }

    async list(opts: { channelId?: number | null; provider?: string; kind?: string; status?: string; orderCode?: string; days?: number; page?: number; perPage?: number }): Promise<{ items: any[]; totalItems: number; page: number; perPage: number }> {
        const where: string[] = []; const params: any[] = [];
        if (opts.channelId) { where.push('channelId = ?'); params.push(opts.channelId); }
        if (opts.provider) { where.push('provider = ?'); params.push(opts.provider); }
        if (opts.kind && opts.kind !== 'all') { where.push('kind = ?'); params.push(opts.kind); }
        if (opts.status && opts.status !== 'all') { where.push('status = ?'); params.push(opts.status); }
        if (opts.orderCode) { where.push('orderCode LIKE ?'); params.push(`%${opts.orderCode.slice(0, 32)}%`); }
        if (opts.days) { where.push('createdAt > DATE_SUB(NOW(), INTERVAL ? DAY)'); params.push(Number(opts.days)); }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const perPage = Math.min(200, Math.max(5, Number(opts.perPage) || 50));
        const page = Math.max(1, Number(opts.page) || 1);
        const [count] = await this.db.query(`SELECT COUNT(*) AS n FROM hulo_payment_txn ${whereSql}`, params);
        const items = await this.db.query(
            `SELECT id, channelId, provider, kind, status, orderId, orderCode, paymentRef, amount, currency, reason, createdAt
             FROM hulo_payment_txn ${whereSql} ORDER BY id DESC LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`, params);
        return { items, totalItems: Number(count?.n || 0), page, perPage };
    }

    async stats(channelId: number | null, days = 30): Promise<any> {
        const where = channelId ? 'WHERE channelId = ? AND' : 'WHERE';
        const params = channelId ? [channelId] : [];
        const byProvider = await this.db.query(
            `SELECT provider,
                    SUM(CASE WHEN kind IN ('capture','renewal') AND status = 'ok' THEN amount ELSE 0 END) AS volume,
                    SUM(CASE WHEN kind IN ('capture','renewal') AND status = 'ok' THEN 1 ELSE 0 END) AS captures,
                    SUM(CASE WHEN kind = 'failure' THEN 1 ELSE 0 END) AS failures,
                    SUM(CASE WHEN kind = 'refund' AND status = 'ok' THEN amount ELSE 0 END) AS refunded,
                    SUM(CASE WHEN kind = 'dispute' THEN 1 ELSE 0 END) AS disputes
             FROM hulo_payment_txn ${where} createdAt > DATE_SUB(NOW(), INTERVAL ${Number(days) || 30} DAY)
             GROUP BY provider`, params);
        const byDay = await this.db.query(
            `SELECT DATE(createdAt) AS day, provider,
                    SUM(CASE WHEN kind IN ('capture','renewal') AND status = 'ok' THEN amount ELSE 0 END) AS volume
             FROM hulo_payment_txn ${where} createdAt > DATE_SUB(NOW(), INTERVAL ${Number(days) || 30} DAY)
             GROUP BY DATE(createdAt), provider ORDER BY day ASC`, params);
        const [open] = await this.db.query(
            `SELECT SUM(CASE WHEN kind = 'dispute' AND status = 'open' THEN 1 ELSE 0 END) AS openDisputes,
                    SUM(CASE WHEN kind = 'authorize' AND status = 'ok' THEN 1 ELSE 0 END) AS authorisations
             FROM hulo_payment_txn ${where} createdAt > DATE_SUB(NOW(), INTERVAL 90 DAY)`, params);
        const captures = byProvider.reduce((n: number, r: any) => n + Number(r.captures || 0), 0);
        const failures = byProvider.reduce((n: number, r: any) => n + Number(r.failures || 0), 0);
        return {
            days,
            byProvider,
            byDay,
            totals: {
                volume: byProvider.reduce((n: number, r: any) => n + Number(r.volume || 0), 0),
                captures,
                failures,
                successRate: captures + failures ? Math.round((captures / (captures + failures)) * 1000) / 10 : null,
                refunded: byProvider.reduce((n: number, r: any) => n + Number(r.refunded || 0), 0),
                disputes: byProvider.reduce((n: number, r: any) => n + Number(r.disputes || 0), 0),
                openDisputes: Number(open?.openDisputes || 0),
            },
        };
    }

    // ── Webhook idempotency ─────────────────────────────────────────────
    /** True when this event has not been seen before (and is now claimed). */
    async claimEvent(provider: string, eventId: string, type: string, orderCode?: string | null): Promise<boolean> {
        try {
            await this.db.query(
                `INSERT INTO hulo_payment_event (provider, eventId, type, orderCode, receivedAt) VALUES (?, ?, ?, ?, NOW())`,
                [provider, String(eventId).slice(0, 190), String(type).slice(0, 64), orderCode || null]);
            return true;
        } catch {
            return false; // duplicate delivery
        }
    }

    async finishEvent(provider: string, eventId: string, error?: string): Promise<void> {
        await this.db.query(`UPDATE hulo_payment_event SET processedAt = NOW(), error = ? WHERE provider = ? AND eventId = ?`,
            [error ? String(error).slice(0, 500) : null, provider, String(eventId).slice(0, 190)]).catch(() => undefined);
    }

    async recentEvents(limit = 50): Promise<any[]> {
        return this.db.query(`SELECT provider, eventId, type, orderCode, receivedAt, processedAt, error FROM hulo_payment_event ORDER BY id DESC LIMIT ${Math.min(200, limit)}`).catch(() => []);
    }

    // ── Provider customers ──────────────────────────────────────────────
    async getCustomerRef(provider: string, customerId: number): Promise<string | null> {
        const [row] = await this.db.query(`SELECT providerCustomerRef FROM hulo_payment_customer WHERE provider = ? AND customerId = ?`, [provider, customerId]).catch(() => []);
        return row?.providerCustomerRef || null;
    }

    async setCustomerRef(provider: string, customerId: number, email: string, ref: string): Promise<void> {
        await this.db.query(
            `INSERT INTO hulo_payment_customer (provider, customerId, email, providerCustomerRef, createdAt) VALUES (?, ?, ?, ?, NOW())
             ON DUPLICATE KEY UPDATE providerCustomerRef = VALUES(providerCustomerRef), email = VALUES(email)`,
            [provider, customerId, String(email || '').slice(0, 190), String(ref).slice(0, 190)], { conflictColumns: ['provider', 'customerId'] });
    }

    // ── Settings ────────────────────────────────────────────────────────
    async getSettings(channelId: number): Promise<ChannelSettings> {
        const [row] = await this.db.query(`SELECT * FROM hulo_payment_settings WHERE channelId = ?`, [channelId]).catch(() => []);
        if (!row) return { ...DEFAULT_SETTINGS, channelId };
        let providerOrder = DEFAULT_SETTINGS.providerOrder; let surcharges = {};
        try { providerOrder = row.providerOrder ? JSON.parse(row.providerOrder) : providerOrder; } catch { /* keep default */ }
        try { surcharges = row.surchargeJson ? JSON.parse(row.surchargeJson) : {}; } catch { /* keep default */ }
        return {
            channelId,
            providerOrder,
            fallbackOnFailure: !!Number(row.fallbackOnFailure ?? 1),
            reconcileRefunds: !!Number(row.reconcileRefunds ?? 0),
            saveCardsDefault: !!Number(row.saveCardsDefault ?? 1),
            surcharges,
            opsEmail: row.opsEmail || '',
            dunningDays: Number(row.dunningDays ?? 7),
            hostedBrandName: row.hostedBrandName || '',
            hostedAccent: row.hostedAccent || '#1d4ed8',
            hostedLogoUrl: row.hostedLogoUrl || '',
        };
    }

    async saveSettings(s: ChannelSettings): Promise<void> {
        await this.db.query(
            `INSERT INTO hulo_payment_settings (channelId, providerOrder, fallbackOnFailure, reconcileRefunds, saveCardsDefault, surchargeJson, opsEmail, dunningDays, hostedBrandName, hostedAccent, hostedLogoUrl, updatedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
             ON DUPLICATE KEY UPDATE providerOrder = VALUES(providerOrder), fallbackOnFailure = VALUES(fallbackOnFailure), reconcileRefunds = VALUES(reconcileRefunds),
                saveCardsDefault = VALUES(saveCardsDefault), surchargeJson = VALUES(surchargeJson), opsEmail = VALUES(opsEmail),
                dunningDays = VALUES(dunningDays), hostedBrandName = VALUES(hostedBrandName), hostedAccent = VALUES(hostedAccent), hostedLogoUrl = VALUES(hostedLogoUrl), updatedAt = NOW()`,
            [s.channelId, JSON.stringify((s.providerOrder || []).filter(c => typeof c === 'string').slice(0, 12)),
             s.fallbackOnFailure ? 1 : 0, s.reconcileRefunds ? 1 : 0, s.saveCardsDefault ? 1 : 0, JSON.stringify(s.surcharges || {}).slice(0, 4000),
             String(s.opsEmail || '').slice(0, 190), Math.max(1, Math.min(60, Number(s.dunningDays) || 7)),
             String(s.hostedBrandName || '').slice(0, 120), /^#[0-9a-fA-F]{3,8}$/.test(String(s.hostedAccent || '')) ? String(s.hostedAccent) : '#1d4ed8', String(s.hostedLogoUrl || '').slice(0, 500)],
            { conflictColumns: ['channelId'] });
    }
}
