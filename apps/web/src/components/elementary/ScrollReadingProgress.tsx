import styles from './ScrollReadingProgress.module.css';

/**
 * Pure-CSS document reading progress bar for long detail and editorial views
 * (DOS/Rate#4148). Server Component with zero client JS and zero scroll
 * listeners; progressive enhancement activates only when the browser supports
 * `animation-timeline: scroll()` and the user has not requested reduced motion.
 */
export default function ScrollReadingProgress() {
  return (
    <div
      aria-hidden="true"
      data-slot="scroll-reading-progress"
      data-testid="scroll-reading-progress"
      className={styles.bar}
    />
  );
}
