// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { clearCredentialCache } from './core/credentials';
import { EventBus, PaymentMethodEvent, PluginCommonModule, RuntimeVendureConfig, Type, VendurePlugin, TransactionalConnection } from '@vendure/core';
import { ScheduleModule } from '@nestjs/schedule';
import {
    fingerprintPublicKey, Heartbeat, LicenceStatus, RevocationChecker, UpdateChecker, verifyLicence,
    warnIfIncompatibleVendure, EvaluationClient, EvaluationState, LicenceStore, adapterFor,
} from '@huloglobal/vendure-licence-sdk';

import { HuloPaymentsLicenceService, PLUGIN_ID } from './licence.service';
import { HuloPaymentsLicenceController } from './licence.controller';
import { HuloPaymentsEngagementService } from './engagement.service';
import { LedgerService } from './core/ledger.service';
import { PaymentsService } from './core/payments.service';
import { WebhookController, webhookRawBodyMiddleware } from './core/webhook.controller';
import { HuloPaymentsAdminController } from './core/admin.controller';
import { CspReportController, HostedCheckoutController, cspReportBodyMiddleware } from './core/hosted.controller';
import { HostedCheckoutService } from './core/hosted.service';
import { PayLinkService } from './core/pay-link.service';
import { configureRateLimits, RateLimitOptions } from './core/rate-limit';
import { HuloPaymentsShopResolver, shopApiExtensions } from './core/shop-api';
import { huloPaymentRulesChecker } from './core/eligibility';
import { makeHandler } from './core/handlers';
import { allProviders, registerProvider } from './core/provider';
import { ChannelBranding, configureRuntime, getRuntime, OpsEvent, OpsMail } from './core/runtime';
import { renderEmail } from './core/email-layout';
import { stripeProvider } from './providers/stripe';
import { adyenProvider } from './providers/adyen';
import { paypalProvider } from './providers/paypal';
import { mollieProvider } from './providers/mollie';
import { squareProvider } from './providers/square';
import { braintreeProvider } from './providers/braintree';
import { gocardlessProvider } from './providers/gocardless';
import { checkoutComProvider } from './providers/checkout-com';
import { coinbaseProvider } from './providers/coinbase';
import { bankTransferProvider, payLaterProvider } from './providers/offline';
import { SubscriptionService } from './subscriptions/subscription.service';
import { SubscriptionCron } from './subscriptions/subscription.cron';
import { registerSubscriptionCustomFields } from './subscriptions/custom-fields';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const PKG_VERSION: string = require('../package.json').version;
const PKG_NAME = '@huloglobal/vendure-plugin-payments';

export interface HuloPaymentsPluginOptions {
    /** Public origin of the Vendure server, e.g. https://shop.example.com — used for
     *  webhook URLs, pay-by-link return pages and licence domain matching. */
    publicBaseUrl: string;
    /** JWT licence key from huloglobal.com. Without it the plugin runs in the
     *  FREE tier after the 14-day evaluation: Stripe, bank transfer, pay later,
     *  the hosted checkout page, pay links, provider routing, refund
     *  reconciliation, the ledger and the dashboard stay on; the other eight
     *  providers, subscriptions, saved cards, surcharges, fallback after a
     *  decline, the weekly report and the set-up checklist need a licence. */
    licenceKey?: string;
    /**
     * Requests per minute per client IP on the public routes: `hostedPage` (GET of the hosted
     * page, default 120), `hostedAction` (its session/complete calls, 40), `webhook` (provider
     * webhooks, 1200), `cspReport` (60). `false` turns them all off (e.g. when a proxy in front
     * already limits). The client IP is the TCP peer, or — when the peer is a private address —
     * what the proxy reports (`CF-Connecting-IP`, `X-Forwarded-For`, `X-Real-IP`).
     */
    rateLimits?: RateLimitOptions;
    /** Where disputes and failed renewals are reported. */
    ops?: {
        /** Signed JSON POST (Slack/Discord/Teams-compatible payload: { text }). */
        webhookUrl?: string;
        /** Email via SMTP_* env (uses nodemailer when the host has it). */
        email?: string;
    };
    /**
     * Look of the plugin's e-mails (ops alerts). A channel's hosted-page brand name, accent colour and
     * logo (Payments → Settings) win; these are the fallbacks for every channel.
     */
    email?: {
        /** Accent colour, `#rrggbb` (default `#155dfc`). */
        accentColor?: string;
        /** Absolute URL of the logo shown at the top of the e-mail. */
        logoUrl?: string;
        /** Store name when the channel has no brand name. */
        storeName?: string;
        /** Shown under the sign-off. */
        supportEmail?: string;
        /** Footer or legal text (company name, registration, address). */
        footerText?: string;
    };
    /** Disable the hourly renewal scheduler (e.g. hosts running it elsewhere). */
    disableScheduler?: boolean;
    /**
     * Hosts the hosted checkout page may return the customer to
     * (`huloHostedCheckout(returnUrl, cancelUrl)`), e.g. `['shop.example.com']`.
     * Unset = any http(s) URL the storefront asks for.
     */
    hostedReturnHosts?: string[];
    /**
     * Content-Security-Policy on the hosted checkout page. The policy allows the page's own
     * script by nonce and every provider client (Stripe, Adyen, PayPal, Square, Braintree) by
     * host. `'report-only'` (default) sends it as `Content-Security-Policy-Report-Only` and logs
     * violations posted to `/hulo-payments/csp-report`; `'enforce'` blocks them; `'off'` keeps
     * only `frame-ancestors 'none'; base-uri 'none'`.
     */
    hostedCsp?: 'enforce' | 'report-only' | 'off';
}

const HULO_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAoLmNM5UljRqe71drM6lR
Ba5vXrLOcV3GAHkYvnVFQSqdE0avrge/jsD7WdA6x8qQFNRugxQcxDJa2l0+C+BH
SbU9TimGwhA1yusHHfuz9LAXks5IQ48+2e6Pulh7iThXPJUnIKqKZUN5HhL79aaK
vrZKIgSfVhwE5PMPXWZ+Ij5IRf74PLIUn1Er75qhBXlDJ4vF8y8/3owURNC1XiUB
DGElwV/LYNoqAQei4oixe4EAxPGvFi11pgHiGuRxuWckA88y6ZHLt6urfAY9sCkj
kF+2dc2yS3j7lD+SYAaV5LQYYjePP1CYvxCZ7HHRKqthHopxY1hsK2tBtni3f7/c
UwIDAQAB
-----END PUBLIC KEY-----`;

const REVOCATION_URL = process.env.HULO_LICENCE_REVOCATION_URL || 'https://elite.charity/licence/revoked.json';

let cachedOptions: HuloPaymentsPluginOptions = { publicBaseUrl: 'http://localhost:3000' };
export function getOptions(): HuloPaymentsPluginOptions { return cachedOptions; }

for (const p of [stripeProvider, adyenProvider, paypalProvider, mollieProvider, squareProvider, braintreeProvider, gocardlessProvider, checkoutComProvider, coinbaseProvider, bankTransferProvider, payLaterProvider]) registerProvider(p);

/** SMTP_SERVER (or SMTP_HOST) is set — the only thing ops e-mail and the weekly report need. */
function smtpConfigured(): boolean { return !!(process.env.SMTP_SERVER || process.env.SMTP_HOST); }

/**
 * One pooled SMTP transport with timeouts (nodemailer's defaults are 2 min connect / 10 min socket).
 * Connect and greeting get 30 s: a server may hold its greeting while it checks the sender's
 * reverse DNS (Gmail has taken just over 5 s). The socket idle timer runs during the greeting
 * wait, so it must be longer, or a server that never greets fails with a bare "Timeout" instead
 * of "Greeting never received".
 */
let opsTransport: { key: string; t: any } | null = null;
function opsTransporter(): any {
    const host = process.env.SMTP_SERVER || process.env.SMTP_HOST;
    const port = Number(process.env.SMTP_PORT || 587);
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASSWORD || process.env.SMTP_PASS;
    const key = [host, port, user, pass].join('|');
    if (opsTransport?.key === key) return opsTransport.t;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const nodemailer = require('nodemailer');
    try { opsTransport?.t?.close?.(); } catch { /* ignore */ }
    const t = nodemailer.createTransport({
        host, port, secure: port === 465, auth: user ? { user, pass } : undefined,
        pool: true, maxConnections: 2, maxMessages: 100, connectionTimeout: 30_000, greetingTimeout: 30_000, socketTimeout: 45_000,
    });
    opsTransport = { key, t };
    return t;
}

/** Send through the ops transport (60 s cap). Throws when SMTP is unset or the send fails — callers decide whether that matters. */
export async function sendOpsMail(mail: OpsMail): Promise<void> {
    if (!smtpConfigured()) throw new Error('SMTP is not configured — set SMTP_SERVER, SMTP_USER and SMTP_PASSWORD in the host environment');
    try {
        await Promise.race([
            opsTransporter().sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, ...mail }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('smtp timeout (60 s)')), 60_000)),
        ]);
    } catch (e) {
        try { opsTransport?.t?.close?.(); } catch { /* ignore */ }
        opsTransport = null;
        throw e;
    }
}

/**
 * The ops alert e-mail (compact shared design, HTML and plain text). Pure: `branding` is the
 * channel's look, `options` the plugin's `email` fallbacks.
 */
export function composeOpsMail(event: OpsEvent, branding: ChannelBranding, options: HuloPaymentsPluginOptions['email'] = {}, adminUrl?: string | null): { subject: string; text: string; html: string } {
    const rows = [...(event.details || [])];
    if (event.orderCode && !rows.some(r => /^order$/i.test(r.label))) rows.unshift({ label: 'Order', value: event.orderCode, mono: true });
    const mail = renderEmail({
        storeName: branding.storeName || options?.storeName || 'Your store',
        accentColor: branding.accentColor || options?.accentColor,
        logoUrl: branding.logoUrl || options?.logoUrl,
        supportEmail: options?.supportEmail,
        footerText: options?.footerText,
    }, {
        compact: true,
        preheader: event.text.slice(0, 140),
        heading: event.subject,
        paragraphs: [event.text],
        warning: event.warning ? { text: event.warning } : null,
        details: rows.length ? { title: 'Details', rows } : null,
        primaryButton: adminUrl ? { label: 'Open Payments in Admin', url: adminUrl } : null,
    });
    return { subject: `[Payments] ${event.subject}`, text: mail.text, html: mail.html };
}

async function notifyOps(event: OpsEvent): Promise<void> {
    const ops = getOptions().ops || {};
    // eslint-disable-next-line no-console
    console.warn(`[${PKG_NAME}] ${event.kind}: ${event.subject} — ${event.text}`);
    if (ops.webhookUrl) {
        try {
            const r = await (globalThis as any).fetch(ops.webhookUrl, {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ text: `*${event.subject}*\n${event.text}`, kind: event.kind, orderCode: event.orderCode, source: PKG_NAME }),
                signal: AbortSignal.timeout(5_000),
            });
            if (!r?.ok) console.warn(`[${PKG_NAME}] ops webhook answered HTTP ${r?.status}`);
        } catch (e: any) { console.warn(`[${PKG_NAME}] ops webhook failed: ${e?.message || e}`); }
    }
    // The channel's own address (Settings → Operations) wins; the `ops.email` option is the fallback for every channel.
    const channelEmail = event.channelId ? await getRuntime().channelOpsEmail(Number(event.channelId)).catch(() => null) : null;
    const to = channelEmail || ops.email;
    if (to && smtpConfigured()) {
        try {
            const branding = await getRuntime().channelBranding(event.channelId ?? null).catch(() => ({ storeName: '', accentColor: null, logoUrl: null }));
            const base = String(getOptions().publicBaseUrl || '').replace(/\/$/, '');
            const adminUrl = /^https?:\/\//.test(base) ? `${base}/admin/extensions/hulo-payments` : null;
            const mail = composeOpsMail(event, branding, getOptions().email, adminUrl);
            await sendOpsMail({ to, ...mail });
        }
        catch (e: any) { console.warn(`[${PKG_NAME}] ops e-mail failed: ${e?.message || e}`); }
    }
}

/**
 * `@huloglobal/vendure-plugin-payments`
 *
 * One payments plugin for Vendure. Stripe, Adyen, PayPal and Mollie behind
 * a single contract: hosted / embedded sessions with wallets and 3-D
 * Secure, automatic or manual capture, partial captures and refunds,
 * disputes, saved cards, subscriptions (native or scheduler-billed),
 * pay links for any unpaid order (hosted page or provider link), eligibility
 * rules and surcharges, provider routing with fallback after a decline, signed idempotent webhooks, and a ledger
 * every provider writes to — with a dashboard on top.
 *
 * @docsCategory Plugin
 * @category Plugin
 */
@VendurePlugin({
    // ScheduleModule here so the renewal cron fires on hosts that never registered it themselves (Nest de-duplicates the dynamic module).
    imports: [PluginCommonModule, ScheduleModule.forRoot()],
    controllers: [HuloPaymentsLicenceController, WebhookController, HuloPaymentsAdminController, HostedCheckoutController, CspReportController],
    providers: [HuloPaymentsLicenceService, LedgerService, SubscriptionService, PaymentsService, SubscriptionCron, HostedCheckoutService, HuloPaymentsEngagementService, PayLinkService],
    shopApiExtensions: { schema: shopApiExtensions, resolvers: [HuloPaymentsShopResolver] },
    compatibility: '>=3.5.0 <4.0.0',
    configuration: (config: RuntimeVendureConfig) => {
        const handlers = config.paymentOptions.paymentMethodHandlers;
        for (const p of allProviders()) {
            if (!handlers.some(h => h.code === p.code)) handlers.push(makeHandler(p));
        }
        const checkers = config.paymentOptions.paymentMethodEligibilityCheckers || [];
        if (!checkers.some(c => c.code === huloPaymentRulesChecker.code)) checkers.push(huloPaymentRulesChecker);
        config.paymentOptions.paymentMethodEligibilityCheckers = checkers;
        registerSubscriptionCustomFields(config);
        config.apiOptions.middleware = [...(config.apiOptions.middleware || []), webhookRawBodyMiddleware, cspReportBodyMiddleware];
        return config;
    },
})
export class HuloPaymentsPlugin {
    private static evalClientInternal: EvaluationClient | null = null;
    static getEvalState(): EvaluationState | null { return HuloPaymentsPlugin.evalClientInternal?.getState() ?? null; }
    static getEvalInstanceId(): string | null { return HuloPaymentsPlugin.evalClientInternal?.getInstanceId() ?? null; }

    static hasPremiumAccess(): boolean {
        if (HuloPaymentsPlugin.licenceStatus?.valid) return true;
        return !!HuloPaymentsPlugin.evalClientInternal?.getState()?.active;
    }
    static isLicensed(): boolean { return !!HuloPaymentsPlugin.licenceStatus?.valid; }

    static startEvaluation(): void {
        if (!HuloPaymentsPlugin.evalClientInternal) {
            HuloPaymentsPlugin.evalClientInternal = new EvaluationClient({ packageName: PKG_NAME, packageVersion: PKG_VERSION, site: () => HuloPaymentsPlugin.licenceHost || null });
            if (HuloPaymentsPlugin.statsProvider) HuloPaymentsPlugin.evalClientInternal.setStatsProvider(HuloPaymentsPlugin.statsProvider);
            HuloPaymentsPlugin.evalClientInternal.start();
        }
    }

    /** Usage aggregates (numbers only, last 30 days) sent with the evaluation ping before purchase and the
     *  heartbeat after it, so the licence server's renewal and win-back mails can say what the plugin did. */
    private static statsProvider: (() => Promise<Record<string, number>>) | null = null;
    static setStatsProvider(fn: () => Promise<Record<string, number>>): void {
        HuloPaymentsPlugin.statsProvider = fn;
        HuloPaymentsPlugin.heartbeat?.setStatsProvider(fn);
        HuloPaymentsPlugin.evalClientInternal?.setStatsProvider(fn);
    }

    private static licenceHost = '';
    /** The key installed at runtime (admin activation, buy-from-admin claim, boot restore); null = env/init key or none. */
    private static runtimeLicenceKey: string | null = null;
    /** The key currently in force — what the heartbeat reports the jti of. */
    static currentLicenceKey(): string | undefined { return HuloPaymentsPlugin.runtimeLicenceKey ?? cachedOptions.licenceKey; }

    static activateRuntimeLicence(key: string): LicenceStatus {
        const status = verifyLicence({ licenceKey: key, pluginId: PLUGIN_ID, host: HuloPaymentsPlugin.licenceHost, publicKey: HULO_PUBLIC_KEY, revokedIds: HuloPaymentsPlugin.revocation?.getRevokedIds() });
        if (status.valid) { HuloPaymentsPlugin.licenceStatus = status; HuloPaymentsPlugin.runtimeLicenceKey = key; HuloPaymentsPlugin.evalClientInternal?.stop(); }
        return status;
    }

    static deactivateRuntimeLicence(): void {
        HuloPaymentsPlugin.runtimeLicenceKey = null;
        HuloPaymentsPlugin.licenceStatus = { valid: false, message: 'No licence key configured. The plugin will run in the free tier.' } as LicenceStatus;
        HuloPaymentsPlugin.startEvaluation();
        HuloPaymentsPlugin.evalClientInternal?.start();
    }

    constructor(private connection: TransactionalConnection, private eventBus: EventBus) {}

    async onApplicationBootstrap() {
        // Enabling or editing a payment method in Settings must take effect at once (webhooks, providers tab).
        this.eventBus.ofType(PaymentMethodEvent).subscribe(() => clearCredentialCache());
        if (HuloPaymentsPlugin.licenceStatus?.valid) return;
        try {
            const store = new LicenceStore((sql, params, opts) => adapterFor(this.connection.rawConnection).query(sql, params, opts));
            await store.ensureTable();
            const stored = await store.load(PLUGIN_ID);
            if (stored) {
                const st = HuloPaymentsPlugin.activateRuntimeLicence(stored);
                // eslint-disable-next-line no-console
                if (st.valid) console.log(`[${PKG_NAME}] licence restored from admin activation — ${st.message}`);
            }
        } catch { /* store failures never affect boot */ }
    }

    private static revocation: RevocationChecker | null = null;
    private static updateChecker: UpdateChecker | null = null;
    private static heartbeat: Heartbeat | null = null;
    private static licenceStatus: LicenceStatus | null = null;

    static getUpdateChecker(): UpdateChecker | null { return HuloPaymentsPlugin.updateChecker; }
    static getPackageVersion(): string { return PKG_VERSION; }
    static getPackageName(): string { return PKG_NAME; }
    static getLicenceStatus(): LicenceStatus | null { return HuloPaymentsPlugin.licenceStatus; }

    static init(options: HuloPaymentsPluginOptions): Type<HuloPaymentsPlugin> {
        cachedOptions = { ...options };
        configureRateLimits(options.rateLimits);
        warnIfIncompatibleVendure({ pluginPackageName: PKG_NAME, pluginPackageVersion: PKG_VERSION, supportedRange: { min: '3.5.0', max: '4.0.0' } });
        if (!HuloPaymentsPlugin.revocation) { HuloPaymentsPlugin.revocation = new RevocationChecker(REVOCATION_URL); HuloPaymentsPlugin.revocation.start(); }
        if (!HuloPaymentsPlugin.updateChecker) { HuloPaymentsPlugin.updateChecker = new UpdateChecker(PKG_NAME, PKG_VERSION); HuloPaymentsPlugin.updateChecker.start(); }
        const host = (options.publicBaseUrl || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        HuloPaymentsPlugin.licenceHost = host;
        const status = verifyLicence({ licenceKey: options.licenceKey, pluginId: PLUGIN_ID, host, publicKey: HULO_PUBLIC_KEY, revokedIds: HuloPaymentsPlugin.revocation.getRevokedIds() });
        HuloPaymentsPlugin.licenceStatus = status;
        if (!status.valid) {
            HuloPaymentsPlugin.startEvaluation();
            // eslint-disable-next-line no-console
            console.warn(`[${PKG_NAME}] ${status.message} — Running in FREE tier after the 14-day evaluation: Stripe, bank transfer, pay-later, the hosted checkout page, pay links, routing, the ledger and the dashboard stay on; the other eight providers, subscriptions, saved cards, surcharges, fallback after a decline, the weekly report and the set-up checklist need a licence. Buy at https://elite.charity/licence/buy/${PLUGIN_ID}`);
        }
        if (!HuloPaymentsPlugin.heartbeat) {
            HuloPaymentsPlugin.heartbeat = new Heartbeat({ packageName: PKG_NAME, packageVersion: PKG_VERSION, licenceKey: options.licenceKey, publicKeyFingerprint: fingerprintPublicKey(HULO_PUBLIC_KEY), licenceKeyProvider: () => HuloPaymentsPlugin.currentLicenceKey() });
            HuloPaymentsPlugin.heartbeat.start();
        }
        configureRuntime({ hasPremiumAccess: () => HuloPaymentsPlugin.hasPremiumAccess(), publicBaseUrl: () => getOptions().publicBaseUrl, notifyOps, sendMail: sendOpsMail });
        return HuloPaymentsPlugin;
    }

    static uiExtensions = {
        extensionPath: __dirname + '/../ui',
        ngModules: [
            { type: 'lazy' as const, route: 'hulo-payments', ngModuleFileName: 'hulo-payments.module.ts', ngModuleName: 'HuloPaymentsModule' },
            { type: 'shared' as const, ngModuleFileName: 'hulo-payments-shared.module.ts', ngModuleName: 'HuloPaymentsSharedModule' },
        ],
    };
}
