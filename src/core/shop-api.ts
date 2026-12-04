// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Args, Mutation, Query, Resolver } from '@nestjs/graphql';
import { Allow, Ctx, CustomerService, ForbiddenError, Permission, RequestContext, Transaction, UserInputError } from '@vendure/core';
import gql from 'graphql-tag';
import { PaymentsService } from './payments.service';
import { SubscriptionService } from '../subscriptions/subscription.service';
import { PremiumRequiredError, getRuntime } from './runtime';
import { HostedCheckoutService } from './hosted.service';
import { getOptions } from '../plugin';
import { fallbackActive, reorderAfterFailure } from './fallback';

/**
 * An absolute http(s) URL the hosted page may send the customer back to.
 * When the host lists `hostedReturnHosts`, only those hosts are accepted;
 * otherwise any http(s) origin is (the storefront's own choice).
 */
function hostedUrl(raw: string | undefined | null): string | null {
    const v = String(raw || '').trim();
    if (!v || v.length > 1000) return null;
    let u: URL;
    try { u = new URL(v); } catch { return null; }
    if (!/^https?:$/.test(u.protocol) || !u.host) return null;
    const allowed = (getOptions().hostedReturnHosts || []).map(h => String(h).toLowerCase());
    if (allowed.length && !allowed.includes(u.host.toLowerCase())) return null;
    return u.toString();
}

export const shopApiExtensions = gql`
    type HuloPaymentProviderInfo {
        methodCode: String!
        provider: String!
        name: String!
        capabilities: JSON!
        publicConfig: JSON!
        surcharge: JSON
        preferred: Boolean!
    }
    type HuloPaymentSession {
        provider: String!
        methodCode: String!
        clientSecret: String
        sessionId: String
        sessionData: String
        checkoutUrl: String
        publicKey: String
        environment: String
        config: JSON
        amount: Money!
        currency: String!
        expiresAt: String
    }
    type HuloSavedPaymentMethod {
        id: String!
        provider: String!
        type: String!
        brand: String
        last4: String
        expiry: String
    }
    type HuloSubscription {
        id: ID!
        provider: String!
        status: String!
        variantName: String!
        quantity: Int!
        amount: Money!
        currency: String!
        interval: String!
        intervalCount: Int!
        currentPeriodEnd: DateTime
        cancelAtPeriodEnd: Boolean!
        approveUrl: String
        orderCode: String!
        createdAt: DateTime!
    }
    type HuloHostedCheckout {
        url: String!
        expiresAt: DateTime!
    }
    input HuloSessionOptionsInput {
        savePaymentMethod: Boolean
        savedMethodId: String
        returnUrl: String
        locale: String
        countryCode: String
    }
    extend type Query {
        """
        Payment providers available for the active order, preferred first. Pass failedMethodCode after a
        decline: when the channel's fallback is on (licensed), that method moves to the end and the next
        provider in the routing order becomes preferred.
        """
        huloPaymentProviders(failedMethodCode: String): [HuloPaymentProviderInfo!]!
        """Cards / methods the signed-in customer has saved with any provider."""
        huloSavedPaymentMethods: [HuloSavedPaymentMethod!]!
        """The signed-in customer's subscriptions."""
        huloMySubscriptions: [HuloSubscription!]!
    }
    extend type Mutation {
        """Create the provider session for the active order (client secret / session data / checkout URL)."""
        huloCreatePaymentSession(methodCode: String!, options: HuloSessionOptionsInput): HuloPaymentSession!
        huloRemoveSavedPaymentMethod(provider: String!, id: String!): Boolean!
        """Cancel one of the customer's subscriptions, now or at the end of the paid period."""
        huloCancelSubscription(id: ID!, atPeriodEnd: Boolean): HuloSubscription!
        """Apply (or clear) the configured surcharge for a payment method to the active order."""
        huloApplyPaymentSurcharge(methodCode: String!): Order!
        """A hosted checkout page for the active order: send the customer there, they come back to returnUrl with ?order=&result=. methodCode preselects one of the enabled methods."""
        huloHostedCheckout(returnUrl: String!, cancelUrl: String, locale: String, methodCode: String): HuloHostedCheckout!
    }
`;

function friendly(e: any): never {
    if (e instanceof PremiumRequiredError) throw new UserInputError(e.message);
    throw e;
}

@Resolver()
export class HuloPaymentsShopResolver {
    constructor(private payments: PaymentsService, private subscriptions: SubscriptionService, private customerService: CustomerService, private hosted: HostedCheckoutService) {}

    @Query()
    @Allow(Permission.Public)
    async huloPaymentProviders(@Ctx() ctx: RequestContext, @Args() args: { failedMethodCode?: string }) {
        const order = await this.payments.activeOrderOrThrow(ctx).catch(() => null);
        if (!order) return [];
        const offered = await this.payments.offeredProviders(ctx, order);
        const failed = typeof args?.failedMethodCode === 'string' ? args.failedMethodCode.slice(0, 64) : '';
        if (!failed) return offered;
        return fallbackActive(await this.payments.channelSettings(ctx.channelId as number), getRuntime().hasPremiumAccess()) ? reorderAfterFailure(offered, failed) : offered;
    }

    @Query()
    @Allow(Permission.Owner)
    async huloSavedPaymentMethods(@Ctx() ctx: RequestContext) {
        const customer = await this.customerService.findOneByUserId(ctx, ctx.activeUserId!);
        if (!customer) return [];
        try { return await this.payments.savedMethods(ctx, customer); } catch (e) { return friendly(e); }
    }

    @Query()
    @Allow(Permission.Owner)
    async huloMySubscriptions(@Ctx() ctx: RequestContext) {
        const customer = await this.customerService.findOneByUserId(ctx, ctx.activeUserId!);
        if (!customer) return [];
        return this.subscriptions.listForCustomer(customer.id as number);
    }

    @Mutation()
    @Transaction()
    @Allow(Permission.Public)
    async huloCreatePaymentSession(@Ctx() ctx: RequestContext, @Args() args: { methodCode: string; options?: any }) {
        const order = await this.payments.activeOrderOrThrow(ctx);
        try { return await this.payments.createSession(ctx, order, args.methodCode, args.options || {}); } catch (e) { return friendly(e); }
    }

    @Mutation()
    @Transaction()
    @Allow(Permission.Owner)
    async huloRemoveSavedPaymentMethod(@Ctx() ctx: RequestContext, @Args() args: { provider: string; id: string }) {
        const customer = await this.customerService.findOneByUserId(ctx, ctx.activeUserId!);
        if (!customer) throw new ForbiddenError();
        try { return await this.payments.removeSavedMethod(ctx, customer, args.provider, args.id); } catch (e) { return friendly(e); }
    }

    @Mutation()
    @Transaction()
    @Allow(Permission.Owner)
    async huloCancelSubscription(@Ctx() ctx: RequestContext, @Args() args: { id: string; atPeriodEnd?: boolean }) {
        const customer = await this.customerService.findOneByUserId(ctx, ctx.activeUserId!);
        if (!customer) throw new ForbiddenError();
        const sub = await this.subscriptions.findOne(Number(args.id));
        if (!sub || Number(sub.customerId) !== Number(customer.id)) throw new ForbiddenError();
        return this.subscriptions.cancel(Number(args.id), args.atPeriodEnd !== false, `customer:${customer.emailAddress}`);
    }

    @Mutation()
    @Transaction()
    @Allow(Permission.Public)
    async huloHostedCheckout(@Ctx() ctx: RequestContext, @Args() args: { returnUrl: string; cancelUrl?: string; locale?: string; methodCode?: string }) {
        const order = await this.payments.activeOrderOrThrow(ctx);
        const returnUrl = hostedUrl(args.returnUrl);
        if (!returnUrl) throw new UserInputError('returnUrl must be an absolute http(s) URL');
        const cancelUrl = args.cancelUrl ? hostedUrl(args.cancelUrl) : returnUrl;
        if (!cancelUrl) throw new UserInputError('cancelUrl must be an absolute http(s) URL');
        const methodCode = args.methodCode ? String(args.methodCode) : undefined;
        if (methodCode && !/^[A-Za-z0-9_-]{1,64}$/.test(methodCode)) throw new UserInputError('methodCode is not valid');
        const locale = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/.test(args.locale || '') ? args.locale! : (ctx.languageCode || 'en-GB');
        const s = await this.hosted.create(order.id, order.code, ctx.channelId as number, returnUrl, cancelUrl, locale, methodCode);
        return { url: `${getRuntime().publicBaseUrl().replace(/\/$/, '')}/hulo-payments/pay/${s.token}`, expiresAt: new Date(s.expiresAt) };
    }

    @Mutation()
    @Transaction()
    @Allow(Permission.Public)
    async huloApplyPaymentSurcharge(@Ctx() ctx: RequestContext, @Args() args: { methodCode: string }) {
        const order = await this.payments.activeOrderOrThrow(ctx);
        try { return await this.payments.applySurcharge(ctx, order, args.methodCode); } catch (e) { return friendly(e); }
    }
}
