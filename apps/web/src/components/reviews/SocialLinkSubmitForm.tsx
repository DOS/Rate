'use client';

import { lazy, Suspense, useState } from 'react';

const LazySocialLinkSubmitPanel = lazy(() => import('./SocialLinkSubmitPanel'));

export default function SocialLinkSubmitForm({
  masterProductId,
  triggerLabel,
}: {
  masterProductId: string;
  triggerLabel: string;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div className="mt-[10px]">
      {!open ? (
        <button
          type="button"
          data-testid="social-link-submit-toggle"
          onClick={() => setOpen(true)}
          className="inline-flex cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-elevated px-[10px] py-[6px] text-[12px] font-medium text-fg-primary transition-colors hover:border-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
        >
          {triggerLabel}
        </button>
      ) : (
        <Suspense fallback={null}>
          <LazySocialLinkSubmitPanel
            masterProductId={masterProductId}
            onClose={() => setOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}
