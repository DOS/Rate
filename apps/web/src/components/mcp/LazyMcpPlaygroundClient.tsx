'use client';

import React, {
  Suspense,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
} from 'react';
import type McpPlaygroundClient from './McpPlaygroundClient';

/**
 * Client-side React.lazy loader for `McpPlaygroundClient` on `/mcp`
 * (DOS/Rate#5956). Preserves route ISR (`revalidate = 3600`) and splits the
 * interactive playground into an on-demand chunk loaded near the viewport or
 * when deep-linked via `#playground`.
 */
const InnerMcpPlaygroundClient = React.lazy(
  () => import('./McpPlaygroundClient')
);

export const MCP_PLAYGROUND_OBSERVER_OPTIONS: IntersectionObserverInit = {
  rootMargin: '400px 0px',
};

const MCP_PLAYGROUND_FALLBACK = (
  <div
    data-lazy-section="mcp-playground"
    aria-busy="true"
    className="min-h-[420px] rounded-[14px] border-[1px] border-solid border-border-subtle bg-surface"
  />
);

export type LazyMcpPlaygroundClientProps = ComponentProps<
  typeof McpPlaygroundClient
>;

export default function LazyMcpPlaygroundClient(
  props: LazyMcpPlaygroundClientProps
) {
  const [shouldMount, setShouldMount] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (shouldMount) return;
    const node = sentinelRef.current;

    const matchesHash = () => {
      try {
        return (
          typeof window !== 'undefined' &&
          window.location?.hash === '#playground'
        );
      } catch {
        return false;
      }
    };

    if (typeof IntersectionObserver !== 'function' || !node || matchesHash()) {
      setShouldMount(true);
      return;
    }

    let settled = false;
    let observer: IntersectionObserver | null = null;

    const trigger = () => {
      if (settled) return;
      settled = true;
      observer?.disconnect();
      observer = null;
      setShouldMount(true);
    };

    const onHashChange = () => {
      if (matchesHash()) {
        trigger();
      }
    };

    try {
      observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (entry && (entry.isIntersecting || entry.intersectionRatio > 0)) {
            trigger();
            break;
          }
        }
      }, MCP_PLAYGROUND_OBSERVER_OPTIONS);
      observer.observe(node);
    } catch {
      trigger();
      return;
    }

    window.addEventListener('beforeprint', trigger);
    window.addEventListener('hashchange', onHashChange);

    return () => {
      settled = true;
      observer?.disconnect();
      window.removeEventListener('beforeprint', trigger);
      window.removeEventListener('hashchange', onHashChange);
    };
  }, [shouldMount]);

  if (!shouldMount) {
    return (
      <div
        ref={sentinelRef}
        data-lazy-section="mcp-playground"
        aria-busy="true"
        className="min-h-[420px] rounded-[14px] border-[1px] border-solid border-border-subtle bg-surface"
      />
    );
  }

  return (
    <Suspense fallback={MCP_PLAYGROUND_FALLBACK}>
      <InnerMcpPlaygroundClient {...props} />
    </Suspense>
  );
}
