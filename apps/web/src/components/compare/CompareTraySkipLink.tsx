'use client';

import { useEffect, useState } from 'react';
import { getCompareTray, subscribeCompareTray } from './compare-tray';

/**
 * A second skip link, shown on focus right after "skip to content" while the
 * comparison tray holds items: the tray sits at the foot of the page, so a
 * keyboard user would otherwise tab through the whole page to reach it
 * (DOS/Rate#2304). The label is passed in because pages render this without
 * a client message provider.
 */
export default function CompareTraySkipLink({
  label,
  targetId = 'rate-compare-tray',
}: {
  readonly label: string;
  readonly targetId?: string;
}) {
  const [hasItems, setHasItems] = useState(false);

  useEffect(() => {
    const sync = () => setHasItems(getCompareTray().length > 0);
    sync();
    return subscribeCompareTray(sync);
  }, []);

  if (!hasItems) return null;
  return (
    <a
      href={`#${targetId}`}
      className="rate-skip-link visually-hidden-focusable"
      data-testid="compare-tray-skip-link"
      onClick={(event) => {
        // The hash alone would leave focus where it was in some browsers.
        const target = document.getElementById(targetId);
        if (target) {
          event.preventDefault();
          target.focus();
        }
      }}
    >
      {label}
    </a>
  );
}
