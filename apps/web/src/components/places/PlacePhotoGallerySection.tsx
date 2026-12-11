import type { PlacePhotoItem } from '@/lib/place-photo-urls';
import PlacePhotoInteractiveLoader from './PlacePhotoInteractiveLoader';

export interface PlacePhotoGallerySectionProps {
  readonly placeId: string;
  readonly placeName: string;
  readonly locale: string;
  readonly initialPhotos: readonly PlacePhotoItem[];
  readonly initialOwnPhotoCount: number;
}

/**
 * Pure Server Component wrapper for place photos (DOS/Rate#3576).
 * Delegates interactive gallery, upload, and report dialog to a minimal client
 * loader that dynamically imports the interactive bundle inside `useEffect`,
 * keeping non-place product pages at 0 B extra preloaded JS.
 */
export default function PlacePhotoGallerySection(
  props: PlacePhotoGallerySectionProps
) {
  return <PlacePhotoInteractiveLoader {...props} />;
}
