// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Body, Controller, Get, Post, Query, Res } from '@nestjs/common';
import { Ctx, Permission, RequestContext } from '@vendure/core';
import { Response } from 'express';
import { describeLicence, evalInstanceId, performSelfUpdate, selfUpdateEnv, isAdminApiSession } from '@huloglobal/vendure-licence-sdk';
import { HuloPaymentsPlugin, getOptions } from './plugin';
import { HuloPaymentsLicenceService } from './licence.service';
import { HuloPaymentsEngagementService, PREMIUM_FEATURES } from './engagement.service';
import { BUY_URL } from './core/runtime';

function denyUnlessAdmin(ctx: RequestContext, res: Response, write: boolean | 'superadmin'): boolean {
    const needed = write === 'superadmin' ? [Permission.SuperAdmin] : write ? [Permission.UpdateOrder] : [Permission.ReadOrder];
    if (!isAdminApiSession(ctx) || !ctx.userHasPermissions(needed)) {
        res.status(403).json({ error: 'forbidden' });
        return true;
    }
    return false;
}

/**
 * Plugin-level admin endpoints: version + update banner, effective
 * settings, and the licence lifecycle (activate / deactivate /
 * buy-from-admin / billing portal). Feature endpoints live in the
 * module controllers under the same `/hulo-payments` prefix.
 */
@Controller('hulo-payments')
export class HuloPaymentsLicenceController {
    constructor(private licence: HuloPaymentsLicenceService, private engagement: HuloPaymentsEngagementService) {}

    @Get('meta')
    async meta(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const updater = HuloPaymentsPlugin.getUpdateChecker();
        const licence = HuloPaymentsPlugin.getLicenceStatus();
        const recentStats = await this.engagement.recentStats().catch(() => []);
        return res.json({
            name: HuloPaymentsPlugin.getPackageName(),
            version: HuloPaymentsPlugin.getPackageVersion(),
            update: updater ? updater.getStatus() : null,
            selfUpdate: selfUpdateEnv(),
            licensed: !!licence?.valid,
            licence: describeLicence(licence),
            licenceMessage: licence?.valid ? '' : (licence?.message || 'No licence key configured'),
            tier: licence?.valid ? 'paid' : (HuloPaymentsPlugin.getEvalState()?.active ? 'trial' : 'free'),
            eval: HuloPaymentsPlugin.getEvalState(),
            notice: this.engagement.notice(),
            premiumFeatures: PREMIUM_FEATURES,
            recentStats,
        });
    }

    /** Effective options as the plugin sees them (secrets never included). */
    @Get('options')
    async options(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const o = getOptions();
        return res.json({ premium: HuloPaymentsPlugin.hasPremiumAccess(), publicBaseUrl: o.publicBaseUrl, ops: { webhook: !!o.ops?.webhookUrl, email: !!o.ops?.email } });
    }

    @Post('update/run')
    async updateRun(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, 'superadmin')) return;
        const updater = HuloPaymentsPlugin.getUpdateChecker();
        const target = String(body?.version || updater?.getStatus()?.latest || '').trim();
        if (target && !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(target)) return res.status(400).json({ ok: false, message: 'Not a valid version.' });
        if (!target) return res.status(400).json({ ok: false, message: 'No target version known yet — the registry check runs daily; try again shortly.' });
        const result = await performSelfUpdate({ packageName: HuloPaymentsPlugin.getPackageName(), targetVersion: target });
        return res.status(result.ok ? 200 : 400).json(result);
    }

    @Post('licence/activate')
    async licenceActivate(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, 'superadmin')) return;
        const key = String(body?.key || '').trim();
        if (!key) return res.status(400).json({ licensed: false, message: 'Paste your licence key first.' });
        const status = HuloPaymentsPlugin.activateRuntimeLicence(key);
        if (!status.valid) return res.status(400).json({ licensed: false, message: status.message || 'Invalid licence key.' });
        await this.licence.saveStoredLicenceKey(key);
        return res.json({ licensed: true, message: status.message });
    }

    @Post('licence/deactivate')
    async licenceDeactivate(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, 'superadmin')) return;
        await this.licence.clearStoredLicenceKey();
        HuloPaymentsPlugin.deactivateRuntimeLicence();
        return res.json({ licensed: false });
    }

    @Post('licence/purchase-link')
    async licencePurchaseLink(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const plan = (['monthly', 'annual', 'lifetime'].includes(String(body?.plan)) ? String(body.plan) : 'annual') as 'monthly' | 'annual' | 'lifetime';
        try {
            const r = await this.purchaseClaimClient().createPurchaseLink(plan, String(body?.email || '').trim() || undefined);
            return res.json({ url: r.url, state: 'pending' });
        } catch (e: any) {
            return res.status(500).json({ message: e?.message || 'Could not start the purchase — try again shortly.' });
        }
    }

    @Get('licence/claim-status')
    async licenceClaimStatus(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('check') check?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const client = this.purchaseClaimClient();
        const st = check ? await client.checkNow() : await client.status();
        return res.json({ ...st, licensed: HuloPaymentsPlugin.isLicensed() });
    }

    @Post('licence/portal-link')
    async licencePortalLink(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        let storedKey: string | null = null;
        try { storedKey = await this.licence.loadStoredLicenceKey(); } catch { storedKey = null; }
        const url = await this.purchaseClaimClient().billingPortalUrl(storedKey);
        if (!url) return res.status(404).json({ message: 'No billing portal is available for this licence (lifetime and master licences have nothing to manage; for a key set via the environment, reply to your receipt email for a portal link).' });
        return res.json({ url });
    }

    @Post('eval/remind-me')
    async evalRemindMe(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const email = String(body?.email || '').trim().slice(0, 320);
        const instanceId = HuloPaymentsPlugin.getEvalInstanceId();
        if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(email) || !instanceId) return res.status(400).json({ error: 'bad-request' });
        try {
            const base = (process.env.HULO_LICENCE_EVAL_URL || 'https://elite.charity/licence/eval/register').replace(/\/register$/, '');
            const resp = await fetch(`${base}/lead`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ plugin: HuloPaymentsPlugin.getPackageName(), instanceId, email }),
                signal: AbortSignal.timeout(8_000),
            });
            if (!resp.ok) return res.status(502).json({ error: 'upstream', status: resp.status });
            await this.engagement.prefs.set('eval.leadEmail', email);
            return res.json({ ok: true });
        } catch {
            return res.status(502).json({ error: 'unreachable' });
        }
    }

    // ── Set-up checklist, dashboard widget, weekly report ──────────────

    @Get('setup')
    async setup(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try { return res.json(await this.engagement.setup()); }
        catch (e: any) { return res.status(500).json({ error: e?.message || 'setup check failed' }); }
    }

    @Get('widget')
    async widget(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try { return res.json(await this.engagement.widget()); }
        catch (e: any) { return res.status(500).json({ error: e?.message || 'widget failed' }); }
    }

    @Get('digest/settings')
    async digestSettings(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.engagement.digestSettings());
    }

    @Post('digest/settings')
    async digestSaveSettings(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const patch: { enabled?: boolean; recipient?: string | null } = {};
        if (typeof body?.enabled === 'boolean') patch.enabled = body.enabled;
        if (body && 'recipient' in body) patch.recipient = body.recipient == null ? null : String(body.recipient).slice(0, 320);
        try { return res.json(await this.engagement.digest.updateSettings(patch)); }
        catch (e: any) { return res.status(400).json({ error: 'bad-request', message: e?.message || 'Invalid settings' }); }
    }

    @Post('digest/send-test')
    async digestSendTest(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const to = String(body?.to || '').trim().slice(0, 320) || undefined;
        if (to && !/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(to)) return res.status(400).json({ error: 'bad-request', message: 'Enter a valid email address' });
        const r = await this.engagement.digest.sendNow(to);
        if (r.reason === 'licence-required') return res.status(402).json({ error: 'licence-required', message: 'The weekly report needs a HULO Payments licence', buyUrl: BUY_URL });
        return res.json({ sent: r.sent, to: r.to, ...(r.reason ? { reason: r.reason } : {}), subject: r.preview.subject });
    }

    /** This week's report as HTML, for the "Preview" button. */
    @Get('digest/preview')
    async digestPreview(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            const mail = await this.engagement.preview();
            res.setHeader('Cache-Control', 'no-store');
            return res.status(200).type('text/html').send(mail.html);
        } catch (e: any) {
            return res.status(500).type('text/plain').send(`Could not build the report: ${e?.message || e}`);
        }
    }

    private purchaseClaimClient() {
        return this.licence.initPurchaseClaim({
            packageName: HuloPaymentsPlugin.getPackageName(),
            instanceId: () => evalInstanceId(),
            onLicence: async (key: string) => {
                const status = HuloPaymentsPlugin.activateRuntimeLicence(key);
                if (!status.valid) return false;
                await this.licence.saveStoredLicenceKey(key);
                return true;
            },
        });
    }

    async onApplicationBootstrap() {
        await this.purchaseClaimClient().resume().catch(() => undefined);
    }
}
