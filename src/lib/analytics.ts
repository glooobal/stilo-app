import Aptabase, { trackEvent } from '@aptabase/react-native';

import { readTextPreference, writePreference } from './preferences';

/**
 * Usage statistics (Aptabase, hosted in the EU), as the privacy policy
 * describes: which screens are opened and which features are used. Never
 * amounts, portfolios, transactions or instrument names. Aptabase keeps no
 * device identifiers. The user can switch it off in Settings. Every call is
 * safe: statistics never break the app.
 */

const ENABLED_PREFERENCE = 'analytics.enabled';

/** Set in `.env` (`A-EU-…`); without it nothing is sent (e.g. in development). */
const APP_KEY = process.env.EXPO_PUBLIC_APTABASE_APP_KEY ?? '';

/** Events the app reports; parameters are only small counts and kinds. */
export type AnalyticsEvent =
  | { name: 'onboarding_complete'; params: { created_portfolio: boolean; set_goal: boolean } }
  | { name: 'portfolio_create'; params: { account_type: string; is_cash: boolean } }
  | { name: 'transaction_add'; params: { side: string } }
  | {
      name: 'import_complete';
      params: { broker: string; trades: number; dividends: number; cash_operations: number };
    }
  | { name: 'backup_restore'; params: Record<string, never> }
  | { name: 'backup_save'; params: Record<string, never> }
  | { name: 'dividend_goal_set'; params: { period: string } };

let isStarted = false;

/** Statistics switched on in the app (on by default; see the privacy policy). */
export function isAnalyticsOn(): boolean {
  return readTextPreference(ENABLED_PREFERENCE) !== 'false';
}

/** Starts or stops the SDK by the setting (call once at start and after a change). */
export function applyAnalyticsSetting() {
  try {
    if (isAnalyticsOn() && APP_KEY && !isStarted) {
      Aptabase.init(APP_KEY);
      isStarted = true;
    } else if (!isAnalyticsOn() && isStarted) {
      Aptabase.dispose();
      isStarted = false;
    }
  } catch {
    // Not in this build (e.g. before the native rebuild).
  }
}

export function setAnalyticsOn(isOn: boolean) {
  writePreference(ENABLED_PREFERENCE, String(isOn));
  applyAnalyticsSetting();
}

function send(name: string, props?: Record<string, string | number | boolean>) {
  if (!isStarted || !isAnalyticsOn()) return;
  try {
    trackEvent(name, props);
  } catch {
    // Statistics never break the app.
  }
}

export function track(event: AnalyticsEvent) {
  send(event.name, event.params);
}

/**
 * A screen, by its route pattern (e.g. `(tabs)/(summary)/position/[symbol]`),
 * never with the symbol or ids from the address.
 */
export function trackScreen(route: string) {
  if (route) send('screen_view', { screen: route });
}
