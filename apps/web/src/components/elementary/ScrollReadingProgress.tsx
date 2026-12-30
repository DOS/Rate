/**
 * Pure-CSS document reading progress bar for long detail and editorial views
 * (DOS/Rate#4148). Server Component with zero client JS and zero scroll
 * listeners; progressive enhancement activates only when the browser supports
 * `animation-timeline: scroll()` and the user has not requested reduced motion.
 * Styles live in `app/style/tailwind.css` (.rate-scroll-progress) to avoid an
 * extra uncompressed <1 KB CSS chunk on detail routes (DOS/Rate#6841).
 */
export default function ScrollReadingProgress() {
  return (
    <div
      aria-hidden="true"
      data-slot="scroll-reading-progress"
      data-testid="scroll-reading-progress"
      className="rate-scroll-progress"
    />
  );
}
