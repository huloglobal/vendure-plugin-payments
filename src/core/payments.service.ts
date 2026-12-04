// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Injectable } from '@nestjs/common';
import {
    ActiveOrderService, ChannelService, Customer, HistoryService, ID, Logger, Order, OrderService, Payment, Refund, RequestContext, RequestContextService, TransactionalConnection,
} from '@vendure/core';
import { HistoryEntryType } from '@vendure/common/lib/generated-types';
import { adapterFor } from '@huloglobal/vendure-licence-sdk';
import { ClientSession, NormalisedEvent, PaymentProvider, ProviderArgs, SavedMethod, SessionOptions, getProvider } from './provider';
import { ResolvedMethod, listHuloMethods, resolveMethod } from './credentials';
import { LedgerService, loggerCtx } from './ledger.service';
import { getRuntime, requirePremium } from './runtime';
import { clearSettledByWebhook, markSettledByWebhook, ownRefundInFlight, registerWebhookPayment } from './handlers';
import { request } from './rest';
import { formatMoney } from './money';
import { SURCHARGE_SKU_PREFIX, huloSurcharges, surchargeAmount, surchargeMatches, surchargeRule } from './surcharge';
import { ensureMollieCustomer } from '../providers/mollie';
import { SubscriptionService } from '../subscriptions/subscription.service';

/** Payment states that no longer take part in matching or de-duplication. */
const TERMINAL_PAYMENT_STATES = new Set(['Declined', 'Cancelled', 'Error']);
const PAID_ORDER_STATES = new Set(['PaymentSettled', 'PaymentAuthorized', 'Delivered', 'Shipped', 'PartiallyDelivered', 'PartiallyShipped']);

export interface OfferedProvider {
    methodCode: string;
    provider: string;
    name: string;
    capabilities: Record<string, any>;
    publicConfig: Record<string, any>;
    surcharge: { type: 'percent' | 'fixed'; value: number; label?: string } | null;
    preferred: boolean;
}

/**
 * Orchestration shared by the shop API, webhooks and the admin: which
 * providers to offer, session creation (with provider customer records for
 * saved cards / subscriptions), and turning verified webhook events into
 * ledger rows and Vendure payment state.
 *
 * @docsCategory Services
 * @category Services
 */
@Injectable()
export class PaymentsService {
    constructor(
        private connection: TransactionalConnection,
        private orderService: OrderService,
        private activeOrderService: ActiveOrderService,
        private channelService: ChannelService,
        private requestContextService: RequestContextService,
        private ledger: LedgerService,
        private subscriptions: SubscriptionService,
        private historyService: HistoryService,
    ) {}

    private get db() { return adapterFor(this.connection.rawConnection); }

    // ── Offering ────────────────────────────────────────────────────────
    async offeredProviders(ctx: RequestContext, order: Order): Promise<OfferedProvider[]> {
        const eligible = await this.orderService.getEligiblePaymentMethods(ctx, order.id);
        const methods = await listHuloMethods(this.connection, ctx.channelId as number);
        const settings = await this.ledger.getSettings(ctx.channelId as number);
        const premium = getRuntime().hasPremiumAccess();
        const out: OfferedProvider[] = [];
        for (const m of methods) {
            const provider = getProvider(m.handlerCode);
            if (!provider || !m.enabled) continue;
            if (!provider.freeTier && !premium) continue;
            const e = eligible.find(x => x.code === m.paymentMethodCode);
            if (!e || !e.isEligible) continue;
            out.push({
                methodCode: m.paymentMethodCode, provider: provider.code, name: provider.name, capabilities: provider.capabilities,
                publicConfig: provider.publicConfig(m.args), surcharge: premium ? settings.surcharges[m.handlerCode] || settings.surcharges[m.paymentMethodCode] || null : null, preferred: false,
            });
        }
        const rank = (code: string) => { const i = settings.providerOrder.indexOf(code); return i === -1 ? 99 : i; };
        out.sort((a, b) => rank(a.provider) - rank(b.provider));
        if (out[0]) out[0].preferred = true;
        return out;
    }

    /** The channel's routing / fallback / refund settings. */
    channelSettings(channelId: number) { return this.ledger.getSettings(channelId); }

    async activeOrderOrThrow(ctx: RequestContext): Promise<Order> {
        const order = await this.activeOrderService.getActiveOrder(ctx, undefined);
        if (!order) throw new Error('No active order');
        const full = await this.orderService.findOne(ctx, order.id, ['lines', 'lines.productVariant', 'customer', 'customer.groups', 'surcharges', 'payments']);
        if (!full) throw new Error('No active order');
        return full;
    }

    // ── Sessions ────────────────────────────────────────────────────────
    async createSession(ctx: RequestContext, order: Order, methodCode: string, opts: SessionOptions): Promise<ClientSession & { methodCode: string }> {
        const handlerCode = await this.handlerCodeFor(methodCode, ctx.channelId as number);
        const method = await resolveMethod(this.connection, handlerCode, ctx.channelId as number, methodCode);
        if (!method) throw new Error(`Payment method ${methodCode} is not configured on this channel`);
        const provider = getProvider(handlerCode);
        if (!provider) throw new Error(`Unknown provider for ${methodCode}`);
        if (!provider.freeTier) requirePremium(provider.name);
        const subscription = this.subscriptions.orderHasSubscriptionLines(order);
        if (subscription) requirePremium('Subscriptions');
        if (opts.savePaymentMethod || opts.savedMethodId) requirePremium('Saved payment methods');
        order = await this.ensureSurchargeFor(ctx, order, handlerCode, method.paymentMethodCode || methodCode);
        const settings = await this.ledger.getSettings(ctx.channelId as number);
        const wantsCustomer = !!(opts.savePaymentMethod || opts.savedMethodId || subscription || (settings.saveCardsDefault && getRuntime().hasPremiumAccess() && order.customer?.user));
        let providerCustomerRef: string | undefined;
        if (wantsCustomer && order.customer?.user) providerCustomerRef = (await this.ensureCustomerRef(provider, method.args, order.customer)) || undefined;
        const session = await provider.createSession(ctx, order, method.args, { ...opts, subscription, providerCustomerRef, savePaymentMethod: opts.savePaymentMethod || subscription || (wantsCustomer && settings.saveCardsDefault) });
        return { ...session, methodCode };
    }

    private async handlerCodeFor(methodCode: string, channelId: number): Promise<string> {
        const all = await listHuloMethods(this.connection, channelId);
        const m = all.find(x => x.paymentMethodCode === methodCode) || all.find(x => x.handlerCode === methodCode);
        if (!m) throw new Error(`Payment method ${methodCode} is not a HULO Payments method`);
        return m.handlerCode;
    }

    /** Provider-side customer object for signed-in customers (Stripe, Mollie). */
    async ensureCustomerRef(provider: PaymentProvider, args: ProviderArgs, customer: Customer): Promise<string | null> {
        const existing = await this.ledger.getCustomerRef(provider.code, customer.id as number);
        if (existing) return existing;
        let ref: string | null = null;
        const name = [customer.firstName, customer.lastName].filter(Boolean).join(' ');
        try {
            if (provider.code === 'hulo-stripe') {
                const c = await request('Stripe', 'https://api.stripe.com/v1/customers', { headers: { authorization: `Bearer ${args.secretKey}` }, form: { email: customer.emailAddress, name: name || undefined, metadata: { vendureCustomerId: String(customer.id) } } });
                ref = c.id;
            } else if (provider.code === 'hulo-mollie') {
                ref = await ensureMollieCustomer(args, customer.emailAddress, name);
            } else if (provider.code === 'hulo-adyen') {
                ref = `cust-${customer.id}`;
            }
        } catch (e: any) {
            Logger.warn(`${provider.code} customer creation failed: ${e.message}`, loggerCtx);
        }
        if (ref) await this.ledger.setCustomerRef(provider.code, customer.id as number, customer.emailAddress, ref);
        return ref;
    }

    async savedMethods(ctx: RequestContext, customer: Customer): Promise<SavedMethod[]> {
        requirePremium('Saved payment methods');
        const out: SavedMethod[] = [];
        for (const m of await listHuloMethods(this.connection, ctx.channelId as number)) {
            const provider = getProvider(m.handlerCode);
            if (!provider?.listSavedMethods || !m.enabled) continue;
            const ref = await this.ledger.getCustomerRef(provider.code, customer.id as number);
            if (!ref) continue;
            try { out.push(...await provider.listSavedMethods(m.args, ref)); } catch (e: any) { Logger.warn(`${provider.code} listSavedMethods: ${e.message}`, loggerCtx); }
        }
        return out;
    }

    async removeSavedMethod(ctx: RequestContext, customer: Customer, providerCode: string, id: string): Promise<boolean> {
        requirePremium('Saved payment methods');
        const provider = getProvider(providerCode);
        const m = await resolveMethod(this.connection, providerCode, ctx.channelId as number);
        const ref = await this.ledger.getCustomerRef(providerCode, customer.id as number);
        if (!provider?.removeSavedMethod || !m || !ref) return false;
        // Only the customer's own methods can be removed: the id must be in their list.
        const mine = provider.listSavedMethods ? await provider.listSavedMethods(m.args, ref) : [];
        if (!mine.some(x => x.id === id)) return false;
        return provider.removeSavedMethod(m.args, ref, id);
    }

    // ── Surcharges ──────────────────────────────────────────────────────
    async applySurcharge(ctx: RequestContext, order: Order, methodCode: string): Promise<Order> {
        requirePremium('Payment surcharges');
        const settings = await this.ledger.getSettings(ctx.channelId as number);
        const handlerCode = await this.handlerCodeFor(methodCode, ctx.channelId as number).catch(() => methodCode);
        const rule = surchargeRule(settings.surcharges, handlerCode, methodCode);
        const amount = surchargeAmount(rule, order);
        for (const s of huloSurcharges(order)) await this.orderService.removeSurchargeFromOrder(ctx, order.id, s.id);
        if (amount > 0) {
            await this.orderService.addSurchargeToOrder(ctx, order.id, { description: rule!.label || `${methodCode} payment fee`, listPrice: amount, listPriceIncludesTax: true, sku: `${SURCHARGE_SKU_PREFIX}${methodCode}`, taxLines: [] } as any);
        }
        return (await this.orderService.findOne(ctx, order.id)) as Order;
    }

    /**
     * Put the fee of the method a session is being created for on the order (and drop any other
     * method's fee) so the provider session is created for the right amount; the handler refuses
     * a payment whose fee does not match the method charged.
     */
    private async ensureSurchargeFor(ctx: RequestContext, order: Order, handlerCode: string, methodCode: string): Promise<Order> {
        if (!getRuntime().hasPremiumAccess()) return order;
        const settings = await this.ledger.getSettings(ctx.channelId as number);
        const rule = surchargeRule(settings.surcharges, handlerCode, methodCode);
        if (surchargeMatches(rule, order, methodCode)) return order;
        await this.applySurcharge(ctx, order, methodCode);
        return (await this.orderService.findOne(ctx, order.id, ['lines', 'lines.productVariant', 'customer', 'customer.groups', 'surcharges', 'payments', 'channels'])) || order;
    }

    // ── Webhook application ─────────────────────────────────────────────
    async adminCtx(channelId?: number | null): Promise<RequestContext> {
        const channel = channelId ? await this.channelService.findOne(RequestContext.empty(), channelId) : null;
        return this.requestContextService.create({ apiType: 'admin', channelOrToken: channel || (await this.channelService.getDefaultChannel()) });
    }

    async applyEvent(providerCode: string, ev: NormalisedEvent, method: ResolvedMethod & { handlerCode: string }): Promise<void> {
        const provider = getProvider(providerCode);
        if (!provider || ev.type === 'ignored') return;
        if (ev.foreign) { Logger.verbose(`${providerCode} ${ev.type} for ${ev.orderCode || ev.paymentRef}: not ours, ignored`, loggerCtx); return; }
        if (ev.type.startsWith('subscription.') || (ev.subscription && (ev.type === 'payment.authorized' || ev.type === 'payment.settled'))) {
            await this.subscriptions.applyEvent(providerCode, ev, method.args);
            if (ev.type.startsWith('subscription.')) return;
        }
        // Locate the order (default-channel ctx sees every channel), then act in
        // the ORDER's channel with the method that channel actually uses — two
        // channels sharing one provider account have different method codes.
        const baseCtx = await this.adminCtx(method.channelIds[0]);
        const located = ev.orderCode ? await this.orderService.findOneByCode(baseCtx, ev.orderCode, ['payments', 'payments.refunds', 'channels', 'customer', 'lines']) : await this.findOrderByPaymentRef(baseCtx, ev.paymentRef);
        const channelId = located ? Number((located.channels || []).find((c: any) => c.code !== '__default_channel__')?.id || located.channels?.[0]?.id || baseCtx.channelId) : (method.channelIds[0] || null);
        const actCtx = located && channelId && Number(baseCtx.channelId) !== channelId ? await this.adminCtx(channelId) : baseCtx;
        if (located && channelId) {
            const mine = (await listHuloMethods(this.connection, channelId)).find(m => m.handlerCode === method.handlerCode && (located.payments || []).some(p => p.method === m.paymentMethodCode));
            if (mine) method = mine;
        }
        // Every write below runs in one transaction with the order row locked:
        // Vendure's addPaymentToOrder insists on a transaction, and a webhook
        // delivered twice (or racing the customer's own completion) must not
        // record two payments.
        await this.connection.withTransaction(actCtx, async ctx => {
        const order = located ? await this.lockOrder(ctx, located.id) : undefined;
        const rec = (kind: any, status: any, extra: Partial<Parameters<LedgerService['record']>[0]> = {}) =>
            this.ledger.record({ channelId, provider: providerCode, kind, status, orderId: order ? (order.id as number) : null, orderCode: order?.code || ev.orderCode || null, paymentRef: ev.paymentRef || null, amount: ev.amount ?? null, currency: ev.currency || order?.currencyCode || null, reason: ev.reason || null, meta: { event: ev.type, eventId: ev.id }, ...extra });
        // Match the live payment for this event: exact reference first, then the
        // provider-specific aliases; never a Declined/Cancelled/Error one (an
        // Adyen decline-then-retry must settle the retry, not the failure).
        const live = (order?.payments || []).filter(p => p.method === method.paymentMethodCode && !TERMINAL_PAYMENT_STATES.has(p.state));
        const payment = live.find(p => ev.paymentRef && p.transactionId === ev.paymentRef)
            ?? live.find(p => ev.paymentRef && String(p.metadata?.paypalOrderId || '') === ev.paymentRef)
            ?? live.find(p => ev.paymentRef && String(p.transactionId).startsWith('adyen-session:') && p.state === 'Authorized')
            ?? (!ev.paymentRef ? live[0] : undefined);

        // A provider confirmation only settles the Vendure payment it covers: same currency, same amount.
        // (An Adyen session payment is recorded at the order total before the AUTHORISATION arrives.)
        if (order && payment && (ev.type === 'payment.authorized' || ev.type === 'payment.settled') && payment.state === 'Authorized'
            && ev.amount != null && ev.currency && (ev.currency.toUpperCase() !== order.currencyCode || Number(ev.amount) !== Number(payment.amount))) {
            const reason = `amount mismatch: provider ${ev.amount} ${ev.currency}, payment ${payment.amount} ${order.currencyCode}`;
            Logger.warn(`${providerCode} ${ev.type} for ${order.code} not applied — ${reason}`, loggerCtx);
            await rec('failure', 'failed', { reason });
            void getRuntime().notifyOps({
                kind: 'payments.amount_mismatch', subject: `${provider.name} confirmed a different amount on order ${order.code}`,
                text: `${provider.name} reported ${ev.type} for ${formatMoney(Number(ev.amount), ev.currency)} (ref ${ev.paymentRef || '?'}) but the Vendure payment is ${formatMoney(payment.amount, order.currencyCode)}. The payment was left Authorized.`,
                warning: 'Check the payment in the provider dashboard before fulfilling this order.',
                details: [
                    { label: 'Provider', value: provider.name },
                    { label: 'Provider amount', value: formatMoney(Number(ev.amount), ev.currency) },
                    { label: 'Order payment', value: formatMoney(payment.amount, order.currencyCode) },
                    { label: 'Payment ref', value: String(ev.paymentRef || '?'), mono: true },
                ],
                orderCode: order.code, channelId,
            });
            return;
        }
        switch (ev.type) {
            case 'payment.authorized': {
                if (!order) { await rec('authorize', 'ok'); return; }
                if (!payment) {
                    // An Adyen pay-by-link AUTHORISATION: no session, no payment yet — record one against the pspReference.
                    if (await this.recordPayLinkPayment(ctx, order, method, ev, rec, true)) return;
                    await rec('authorize', 'ok');
                    return;
                }
                if (ev.paymentRef && String(payment.transactionId).startsWith('adyen-session:')) {
                    await this.db.query(`UPDATE payment SET \`transactionId\` = ? WHERE id = ?`, [ev.paymentRef, payment.id]);
                    payment.transactionId = ev.paymentRef;
                }
                await rec('authorize', 'ok', { meta: { event: ev.type, eventId: ev.id, via: 'webhook' } });
                const immediate = providerCode === 'hulo-adyen' ? method.args.captureMode !== 'manual' : false;
                if (immediate && payment.state === 'Authorized') await this.settleFromWebhook(ctx, order, payment.id, ev.type);
                return;
            }
            case 'payment.settled': {
                if (!order) { await rec('capture', 'ok'); return; }
                if (payment && payment.state === 'Authorized') {
                    await this.settleFromWebhook(ctx, order, payment.id, ev.type);
                    return; // the handler's settle wrote the ledger row
                }
                if (!payment && await this.recordPayLinkPayment(ctx, order, method, ev, rec, false)) return;
                if (payment?.state !== 'Settled') await rec('capture', 'ok', { meta: { event: ev.type, eventId: ev.id, note: 'no matching Vendure payment' } });
                return;
            }
            case 'payment.failed':
            case 'payment.canceled': {
                await rec(ev.type === 'payment.canceled' ? 'cancel' : 'failure', ev.type === 'payment.canceled' ? 'ok' : 'failed');
                if (order && payment && payment.state === 'Authorized' && ev.type === 'payment.failed') {
                    try { await this.orderService.cancelPayment(ctx, payment.id); } catch (e: any) { Logger.warn(`cancelPayment after ${ev.type}: ${e.message}`, loggerCtx); }
                }
                return;
            }
            case 'refund.settled':
            case 'refund.failed': {
                // The Vendure refund this event is about: its own id first, then an exact amount, then the
                // only pending one — never "the first pending refund" when several are open.
                const refunds = payment?.refunds || [];
                const byRef = ev.refundRef ? refunds.find(r => String(r.transactionId || '') === ev.refundRef) : undefined;
                const pending = refunds.filter(r => r.state === 'Pending');
                const target = byRef
                    ?? (ev.refundAmount != null ? pending.find(r => Number(r.total) === ev.refundAmount) : undefined)
                    ?? (pending.length === 1 && ev.refundAmount == null ? pending[0] : undefined);
                if (byRef && byRef.state === 'Settled' && ev.type === 'refund.settled') {
                    Logger.verbose(`${providerCode} ${ev.type} ${ev.refundRef}: refund already settled, ledger row exists`, loggerCtx);
                    return;
                }
                // A refund nobody asked Vendure for (made in the provider's dashboard): when the channel
                // reconciles refunds, it becomes a Vendure refund on the payment, once.
                if (order && payment && !byRef && !target && ev.type === 'refund.settled' && (await this.ledger.getSettings(Number(channelId) || 1)).reconcileRefunds) {
                    await this.reconcileProviderRefunds(ctx, order, payment, provider, method, ev, rec);
                    return;
                }
                await rec('refund', ev.type === 'refund.settled' ? 'ok' : 'failed', { paymentRef: ev.refundRef || ev.paymentRef || null, amount: ev.refundAmount ?? ev.amount ?? null });
                if (order && target && target.state === 'Pending' && ev.type === 'refund.settled') {
                    try { await this.orderService.settleRefund(ctx, { id: target.id, transactionId: String(ev.refundRef || target.transactionId || ev.paymentRef || '') }); }
                    catch (e: any) { Logger.warn(`settleRefund: ${e.message}`, loggerCtx); }
                }
                return;
            }
            case 'dispute.opened':
            case 'dispute.closed': {
                await rec('dispute', ev.type === 'dispute.opened' ? 'open' : (/won|reversed|resolved_seller|seller_favour/i.test(ev.reason || '') ? 'won' : 'lost'));
                const opened = ev.type === 'dispute.opened';
                const disputed = ev.amount != null && ev.currency ? formatMoney(Number(ev.amount), ev.currency) : null;
                void getRuntime().notifyOps({
                    kind: `payments.${ev.type}`, subject: `${provider.name} dispute ${opened ? 'opened' : 'closed'}${order ? ` on order ${order.code}` : ''}`,
                    text: `${provider.name} reported a ${opened ? 'new' : 'closed'} dispute${ev.reason ? ` (${ev.reason})` : ''}${disputed ? ` for ${disputed}` : ''}. Payment ref ${ev.paymentRef || '?'}.`,
                    warning: opened ? 'Respond in the provider dashboard before its deadline, or the dispute is lost by default.' : undefined,
                    details: [
                        { label: 'Provider', value: provider.name },
                        ...(disputed ? [{ label: 'Amount', value: disputed }] : []),
                        ...(ev.reason ? [{ label: 'Reason', value: String(ev.reason) }] : []),
                        { label: 'Payment ref', value: String(ev.paymentRef || '?'), mono: true },
                    ],
                    orderCode: order?.code, channelId,
                });
                return;
            }
            case 'paylink.completed': {
                if (!order) { await rec('paylink', 'ok'); return; }
                if (['PaymentSettled', 'PaymentAuthorized', 'Delivered', 'Shipped'].includes(order.state)) { await rec('paylink', 'ok', { meta: { event: ev.type, note: 'already paid' } }); return; }
                if (order.state !== 'ArrangingPayment') {
                    const t: any = await this.orderService.transitionToState(ctx, order.id, 'ArrangingPayment');
                    if (t?.errorCode) { await rec('paylink', 'failed', { reason: t.message }); return; }
                }
                await this.addPaymentFromWebhook(ctx, order, method, ev);
                return;
            }
            default:
                return;
        }
        });
    }

    /**
     * Dashboard-refund reconciliation (0.4.0, free, per channel). Each refund the provider reports that
     * Vendure does not have — matched by the provider's refund id — becomes a Settled Vendure refund on
     * the payment, capped at what is left to refund, with an order history note and one `refund` ledger
     * row (`"origin":"provider"`). The refund id is the key: a second event for the same refund (Stripe
     * sends `charge.refunded` and `refund.updated`) finds it and does nothing. Refunds this plugin made
     * itself are recognised by their ledger row (or are still in flight, and the event is retried).
     */
    private async reconcileProviderRefunds(ctx: RequestContext, order: Order, payment: Payment, provider: PaymentProvider, method: ResolvedMethod, ev: NormalisedEvent, rec: (kind: any, status: any, extra?: any) => Promise<number>): Promise<void> {
        const refunds = payment.refunds || [];
        const known = new Set(refunds.map(r => String(r.transactionId || '')).filter(Boolean));
        let candidates: Array<{ id: string; amount: number }> = [];
        if (ev.refundRef) {
            const amount = ev.refundAmount ?? (ev.refundedTotal == null ? ev.amount : undefined);
            if (amount != null) candidates = [{ id: ev.refundRef, amount: Number(amount) }];
        } else if (provider.listRefunds && ev.paymentRef) {
            // The event names no refund (Stripe's charge.refunded on API versions from 2022-11-15): read them back.
            const list = await provider.listRefunds(method.args, ev.paymentRef);
            candidates = list.filter(r => r.status === 'succeeded').sort((a, b) => Number(a.created || 0) - Number(b.created || 0)).map(r => ({ id: r.id, amount: r.amount }));
        } else if (ev.refundedTotal != null && ev.paymentRef) {
            // Only a running total (Mollie): what it exceeds the refunds Vendure has is one dashboard refund.
            const counted = refunds.filter(r => r.state !== 'Failed').reduce((n, r) => n + Number(r.total || 0), 0);
            const diff = Number(ev.refundedTotal) - counted;
            if (diff > 0 && !ownRefundInFlight(payment.transactionId)) candidates = [{ id: `${ev.paymentRef}:refunded:${ev.refundedTotal}`.slice(0, 190), amount: diff }];
        }
        if (!candidates.length) {
            Logger.verbose(`${provider.code} ${ev.type} on ${order.code}: no refund to reconcile`, loggerCtx);
            return;
        }
        let left = Number(payment.amount) - refunds.filter(r => r.state !== 'Failed').reduce((n, r) => n + Number(r.total || 0), 0);
        for (const c of candidates) {
            if (known.has(c.id)) continue;
            if (await this.ledger.isOwnRefund(provider.code, c.id)) continue; // ours: Vendure's own Refund row carries it
            if (ownRefundInFlight(payment.transactionId)) throw new Error(`refund ${c.id} may be one this plugin is making right now — retry`);
            const amount = Math.min(Math.round(c.amount), left);
            if (!(amount > 0)) {
                Logger.warn(`${provider.code} refund ${c.id} on ${order.code} not applied: nothing left to refund on payment ${payment.id}`, loggerCtx);
                continue;
            }
            const refund = new Refund({
                payment, paymentId: payment.id, total: amount, items: 0, shipping: 0, adjustment: 0, method: payment.method,
                reason: `Refunded in the ${provider.name} dashboard`, state: 'Settled', transactionId: c.id, lines: [] as any,
                metadata: { origin: 'provider', provider: provider.code, eventId: ev.id },
            } as any);
            await this.connection.getRepository(ctx, Refund).save(refund);
            known.add(c.id);
            left -= amount;
            await rec('refund', 'ok', { paymentRef: c.id, amount, meta: { event: ev.type, eventId: ev.id, origin: 'provider' } });
            try {
                await this.historyService.createHistoryEntryForOrder({ ctx, orderId: order.id, type: HistoryEntryType.ORDER_NOTE, data: { note: `${provider.name} reported a refund of ${(amount / 100).toFixed(2)} ${order.currencyCode} made in its dashboard (${c.id}); recorded as a settled refund on payment ${payment.id}.` } });
            } catch (e: any) { Logger.verbose(`history note for ${order.code}: ${e?.message || e}`, loggerCtx); }
            Logger.info(`${provider.code} dashboard refund ${c.id} of ${amount} ${order.currencyCode} recorded on ${order.code}`, loggerCtx);
        }
    }

    /** Settle a Vendure payment because the provider said so; the handler trusts the mark for 60 s at most. */
    private async settleFromWebhook(ctx: RequestContext, order: Order, paymentId: ID, eventType: string): Promise<void> {
        markSettledByWebhook(paymentId);
        try {
            const r: any = await this.orderService.settlePayment(ctx, paymentId);
            if (r?.errorCode) Logger.warn(`settle after ${eventType} failed for ${order.code}: ${r.message}`, loggerCtx);
        } finally {
            clearSettledByWebhook(paymentId);
        }
    }

    /**
     * A pay-by-link from a provider that reports plain authorisation / settlement (Adyen, Mollie, Square,
     * Checkout.com, Coinbase): the order is a draft/quote that never entered ArrangingPayment and has no
     * payment yet. Returns false when this event is not a pay-link completion for this order.
     * `linkOnly` demands pay-link evidence even in ArrangingPayment (an AUTHORISATION racing the
     * customer's own Drop-in completion is not a pay-link).
     */
    private async recordPayLinkPayment(ctx: RequestContext, order: Order, method: ResolvedMethod, ev: NormalisedEvent, rec: (kind: any, status: any, extra?: any) => Promise<number>, linkOnly: boolean): Promise<boolean> {
        if ((order.payments || []).some(p => p.method !== method.paymentMethodCode && !TERMINAL_PAYMENT_STATES.has(p.state))) return false;
        let target: Order | undefined = order;
        const arranging = order.state === 'ArrangingPayment';
        if (!arranging || linkOnly) {
            const viaLink = !!ev.raw?.metadata?.huloPayLink || !!ev.raw?.data?.object?.metadata?.huloPayLink || await this.ledger.hasPendingPayLink(order.code);
            if (!viaLink || PAID_ORDER_STATES.has(order.state)) return false;
        }
        if (!arranging) {
            const t: any = await this.orderService.transitionToState(ctx, order.id, 'ArrangingPayment');
            if (t?.errorCode) { await rec('paylink', 'failed', { reason: t.message }); return true; }
            target = (await this.orderService.findOne(ctx, order.id, ['payments', 'channels'])) || order;
        }
        await this.addPaymentFromWebhook(ctx, target, method, ev);
        return true;
    }

    /** The order row under `SELECT … FOR UPDATE`, then a fresh copy with its payments. */
    private async lockOrder(ctx: RequestContext, id: ID): Promise<Order | undefined> {
        await this.connection.getRepository(ctx, Order).createQueryBuilder('o').setLock('pessimistic_write').where('o.id = :id', { id }).getOne();
        return (await this.orderService.findOne(ctx, id, ['payments', 'payments.refunds', 'channels', 'customer', 'lines'])) || undefined;
    }

    private async addPaymentFromWebhook(ctx: RequestContext, order: Order, method: ResolvedMethod, ev: NormalisedEvent): Promise<void> {
        // The customer's own completion may have landed first (same locked order, fresh payments).
        const ref = ev.paymentRef || '';
        const sessionId = String(ev.raw?.sessionId || '');
        const dup = (order.payments || []).some(p => !TERMINAL_PAYMENT_STATES.has(p.state)
            && ((ref && (p.transactionId === ref || String(p.metadata?.paymentIntentId || '') === ref || String(p.metadata?.molliePaymentId || '') === ref || String(p.metadata?.paypalOrderId || '') === ref))
                || (sessionId && String(p.metadata?.sessionId || '') === sessionId)));
        if (dup) { Logger.verbose(`${ev.type} for ${order.code}: payment already recorded, skipped`, loggerCtx); return; }
        const metadata = { paymentIntentId: ev.paymentRef, molliePaymentId: ev.paymentRef, paypalOrderId: ev.paymentRef, pspReference: ev.paymentRef, sessionId: ev.raw?.sessionId, viaWebhook: ev.type };
        // Providers without a "fetch payment" API (Adyen) confirm from these verified facts; the handler
        // only accepts a pspReference that was registered here, so clients cannot forge one.
        if (ev.paymentRef) registerWebhookPayment(order.code, { paymentRef: ev.paymentRef, type: ev.type, amount: ev.amount ?? undefined, currency: ev.currency || undefined });
        const r: any = await this.orderService.addPaymentToOrder(ctx, order.id, { method: method.paymentMethodCode, metadata });
        if (r?.errorCode) {
            Logger.warn(`addPaymentToOrder from webhook (${ev.type}) failed for ${order.code}: ${r.message}`, loggerCtx);
            await this.ledger.record({ channelId: ctx.channelId as number, provider: method.args?.provider || '', kind: 'paylink', status: 'failed', orderId: order.id as number, orderCode: order.code, paymentRef: ev.paymentRef, amount: ev.amount ?? null, currency: ev.currency || order.currencyCode, reason: r.message });
        } else if (ev.type === 'paylink.completed') {
            await this.ledger.record({ channelId: ctx.channelId as number, provider: method.args?.provider || '', kind: 'paylink', status: 'ok', orderId: order.id as number, orderCode: order.code, paymentRef: ev.paymentRef, amount: ev.amount ?? null, currency: ev.currency || order.currencyCode });
        }
    }

    private async findOrderByPaymentRef(ctx: RequestContext, ref?: string): Promise<Order | undefined> {
        if (!ref) return undefined;
        const [row] = await this.db.query(`SELECT \`orderId\` FROM payment WHERE \`transactionId\` = ? ORDER BY id DESC LIMIT 1`, [ref]).catch(() => []);
        if (!row?.orderId) return undefined;
        return this.orderService.findOne(ctx, row.orderId as ID, ['payments', 'payments.refunds', 'channels', 'customer', 'lines']);
    }
}
