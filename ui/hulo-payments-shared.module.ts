// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { NgModule } from '@angular/core';
import { Router } from '@angular/router';
import { SharedModule, addActionBarItem, addNavMenuItem, registerCustomDetailComponent, registerDashboardWidget, registerDataTableComponent } from '@vendure/admin-ui/core';
import { HuloPaymentMethodPanelComponent } from './components/payment-method-panel.component';
import { HuloPaymentMethodNameCellComponent } from './components/payment-method-name-cell.component';

/**
 * Always-loaded part of the extension: the "Payments" nav entry, a
 * "Connect a payment provider" button on Settings → Payment methods, the
 * explanatory panel under any payment method that uses a HULO handler, and
 * the "Payments" dashboard widget (Dashboard → Add widget → Payments).
 */
@NgModule({
    imports: [SharedModule],
    declarations: [HuloPaymentMethodPanelComponent, HuloPaymentMethodNameCellComponent],
    providers: [
        addNavMenuItem(
            {
                id: 'hulo-payments',
                label: 'Payments',
                routerLink: ['/extensions/hulo-payments'],
                icon: 'credit-card',
                requiresPermission: 'ReadOrder',
            },
            'sales',
        ),
        addActionBarItem({
            id: 'hulo-payments-connect',
            label: 'All payment providers',
            locationId: 'payment-method-list',
            icon: 'plugin',
            buttonColor: 'primary',
            buttonStyle: 'outline',
            requiresPermission: 'ReadOrder',
            onClick: (_event, context) => {
                context.injector.get(Router).navigate(['/extensions/hulo-payments'], { queryParams: { tab: 'methods' } });
            },
        }),
        registerCustomDetailComponent({
            locationId: 'payment-method-detail',
            component: HuloPaymentMethodPanelComponent,
        }),
        // Name cell of Settings → Payment methods: brand mark + one status word + first line of the description.
        registerDataTableComponent({
            tableId: 'payment-method-list',
            columnId: 'name',
            component: HuloPaymentMethodNameCellComponent,
        }),
        registerDashboardWidget('hulo-vendure-plugin-payments', {
            title: 'Payments',
            supportedWidths: [4, 6, 8],
            requiresPermissions: ['ReadOrder'],
            loadComponent: () => import('./components/hulo-payments-widget.component').then(m => m.HuloPaymentsWidgetComponent),
        }),
    ],
})
export class HuloPaymentsSharedModule {}
