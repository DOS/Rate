import { getMessages } from 'next-intl/server';
import {
  pickClientMessagesDelta,
  type ClientMessageScope,
} from '@/lib/client-messages';
import ClientMessagesDeltaProvider from './ClientMessagesDeltaProvider';

/**
 * Gives the Client Components below it the delta messages of one route scope
 * merged on top of the shared ones `LocaleLayout` already provides
 * (DOS/Rate#736, DOS/Rate#4765).
 */
export default async function ClientMessages({
  scope,
  categorySlug,
  children,
}: {
  scope: ClientMessageScope;
  /** With the `catalog` scope: send only this category's filter copy. */
  categorySlug?: string;
  children: React.ReactNode;
}) {
  const messages = (await getMessages()) as Record<string, unknown>;
  const delta = pickClientMessagesDelta(messages, scope, { categorySlug });
  if (Object.keys(delta).length === 0) {
    return <>{children}</>;
  }
  return (
    <ClientMessagesDeltaProvider messages={delta}>
      {children}
    </ClientMessagesDeltaProvider>
  );
}
