import { routing } from '@/lib/navigation';

// Use type safe message keys with `next-intl`
type Messages = typeof import('../../locales/en.json');

export interface IntlMessages extends Messages {}

export type AppLocale = (typeof routing.locales)[number];
