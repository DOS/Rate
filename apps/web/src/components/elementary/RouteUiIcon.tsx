import type { CSSProperties, SVGProps } from 'react';
import {
  SpriteIcon,
  type SpriteIconName,
} from '@/components/elementary/IconSprite';
import {
  HomeSpriteIcon,
  type HomeSpriteIconId,
} from '@/components/home/HomeIcon';
import {
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setSafeOwnProperty,
  sliceUtf16Safe,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';

interface InlinePathDef {
  readonly d: string;
  readonly fillRule?: 'evenodd' | 'nonzero';
}

const freezeInlinePaths = (
  paths: readonly InlinePathDef[]
): readonly InlinePathDef[] =>
  Object.freeze(paths.map((p) => Object.freeze({ ...p })));

const SHARED_SPRITE_ICONS: Readonly<Record<string, SpriteIconName>> =
  Object.freeze(
    Object.assign(Object.create(null) as Record<string, SpriteIconName>, {
      arrowRight: 'arrowRight',
      bellFill: 'bellFill',
      codeSlash: 'codeSlash',
      shieldCheck: 'shieldCheck',
    } satisfies Record<string, SpriteIconName>)
  );

const HOME_SPRITE_ICONS: Readonly<Record<string, HomeSpriteIconId>> =
  Object.freeze(
    Object.assign(Object.create(null) as Record<string, HomeSpriteIconId>, {
      building: 'building',
      buildings: 'buildings',
      checkCircleFill: 'checkCircleFill',
      cpu: 'cpu',
      exclamationTriangle: 'exclamationTriangle',
      exclamationTriangleFill: 'exclamationTriangleFill',
      lightningChargeFill: 'lightningChargeFill',
      search: 'search',
      shop: 'shop',
      starFill: 'starFill',
    } satisfies Record<string, HomeSpriteIconId>)
  );

const INLINE_ROUTE_ICONS: Readonly<Record<string, readonly InlinePathDef[]>> =
  Object.freeze(
    Object.assign(
      Object.create(null) as Record<string, readonly InlinePathDef[]>,
      {
        arrowClockwise: freezeInlinePaths([
          {
            fillRule: 'evenodd',
            d: 'M8 3a5 5 0 1 0 4.546 2.914.5.5 0 0 1 .908-.417A6 6 0 1 1 8 2z',
          },
          {
            d: 'M8 4.466V.534a.25.25 0 0 1 .41-.192l2.36 1.966c.12.1.12.284 0 .384L8.41 4.658A.25.25 0 0 1 8 4.466',
          },
        ]),
        arrowCounterclockwise: freezeInlinePaths([
          {
            fillRule: 'evenodd',
            d: 'M8 3a5 5 0 1 1-4.546 2.914.5.5 0 0 0-.908-.417A6 6 0 1 0 8 2z',
          },
          {
            d: 'M8 4.466V.534a.25.25 0 0 0-.41-.192L5.23 2.308a.25.25 0 0 0 0 .384l2.36 1.966A.25.25 0 0 0 8 4.466',
          },
        ]),
        arrowLeft: freezeInlinePaths([
          {
            fillRule: 'evenodd',
            d: 'M15 8a.5.5 0 0 0-.5-.5H2.707l3.147-3.146a.5.5 0 1 0-.708-.708l-4 4a.5.5 0 0 0 0 .708l4 4a.5.5 0 0 0 .708-.708L2.707 8.5H14.5A.5.5 0 0 0 15 8',
          },
        ]),
        arrowUpRight: freezeInlinePaths([
          {
            fillRule: 'evenodd',
            d: 'M14 2.5a.5.5 0 0 0-.5-.5h-6a.5.5 0 0 0 0 1h4.793L2.146 13.146a.5.5 0 0 0 .708.708L13 3.707V8.5a.5.5 0 0 0 1 0z',
          },
        ]),
        awardFill: freezeInlinePaths([
          {
            d: 'm8 0 1.669.864 1.858.282.842 1.68 1.337 1.32L13.4 6l.306 1.854-1.337 1.32-.842 1.68-1.858.282L8 12l-1.669-.864-1.858-.282-.842-1.68-1.337-1.32L2.6 6l-.306-1.854 1.337-1.32.842-1.68L6.331.864z',
          },
          {
            d: 'M4 11.794V16l4-1 4 1v-4.206l-2.018.306L8 13.126 6.018 12.1z',
          },
        ]),
        buildingCheck: freezeInlinePaths([
          {
            d: 'M12.5 16a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7m1.679-4.493-1.335 2.226a.75.75 0 0 1-1.174.144l-.774-.773a.5.5 0 0 1 .708-.708l.547.548 1.17-1.951a.5.5 0 1 1 .858.514',
          },
          {
            d: 'M2 1a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6.5a.5.5 0 0 1-1 0V1H3v14h3v-2.5a.5.5 0 0 1 .5-.5H8v4H3a1 1 0 0 1-1-1z',
          },
          {
            d: 'M4.5 2a.5.5 0 0 0-.5.5v1a.5.5 0 0 0 .5.5h1a.5.5 0 0 0 .5-.5v-1a.5.5 0 0 0-.5-.5zm3 0a.5.5 0 0 0-.5.5v1a.5.5 0 0 0 .5.5h1a.5.5 0 0 0 .5-.5v-1a.5.5 0 0 0-.5-.5zm3 0a.5.5 0 0 0-.5.5v1a.5.5 0 0 0 .5.5h1a.5.5 0 0 0 .5-.5v-1a.5.5 0 0 0-.5-.5zm-6 3a.5.5 0 0 0-.5.5v1a.5.5 0 0 0 .5.5h1a.5.5 0 0 0 .5-.5v-1a.5.5 0 0 0-.5-.5zm3 0a.5.5 0 0 0-.5.5v1a.5.5 0 0 0 .5.5h1a.5.5 0 0 0 .5-.5v-1a.5.5 0 0 0-.5-.5zm3 0a.5.5 0 0 0-.5.5v1a.5.5 0 0 0 .5.5h1a.5.5 0 0 0 .5-.5v-1a.5.5 0 0 0-.5-.5zm-6 3a.5.5 0 0 0-.5.5v1a.5.5 0 0 0 .5.5h1a.5.5 0 0 0 .5-.5v-1a.5.5 0 0 0-.5-.5zm3 0a.5.5 0 0 0-.5.5v1a.5.5 0 0 0 .5.5h1a.5.5 0 0 0 .5-.5v-1a.5.5 0 0 0-.5-.5z',
          },
        ]),
        chatSquareText: freezeInlinePaths([
          {
            d: 'M14 1a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-2.5a2 2 0 0 0-1.6.8L8 14.333 6.1 11.8a2 2 0 0 0-1.6-.8H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1zM2 0a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2.5a1 1 0 0 1 .8.4l1.9 2.533a1 1 0 0 0 1.6 0l1.9-2.533a1 1 0 0 1 .8-.4H14a2 2 0 0 0 2-2V2a2 2 0 0 0-2-2z',
          },
          {
            d: 'M3 3.5a.5.5 0 0 1 .5-.5h9a.5.5 0 0 1 0 1h-9a.5.5 0 0 1-.5-.5M3 6a.5.5 0 0 1 .5-.5h9a.5.5 0 0 1 0 1h-9A.5.5 0 0 1 3 6m0 2.5a.5.5 0 0 1 .5-.5h5a.5.5 0 0 1 0 1h-5a.5.5 0 0 1-.5-.5',
          },
        ]),
        check2: freezeInlinePaths([
          {
            d: 'M13.854 3.646a.5.5 0 0 1 0 .708l-7 7a.5.5 0 0 1-.708 0l-3.5-3.5a.5.5 0 1 1 .708-.708L6.5 10.293l6.646-6.647a.5.5 0 0 1 .708 0',
          },
        ]),
        check2Square: freezeInlinePaths([
          {
            d: 'M3 14.5A1.5 1.5 0 0 1 1.5 13V3A1.5 1.5 0 0 1 3 1.5h8a.5.5 0 0 1 0 1H3a.5.5 0 0 0-.5.5v10a.5.5 0 0 0 .5.5h10a.5.5 0 0 0 .5-.5V8a.5.5 0 0 1 1 0v5a1.5 1.5 0 0 1-1.5 1.5z',
          },
          {
            d: 'm8.354 10.354 7-7a.5.5 0 0 0-.708-.708L8 9.293 5.354 6.646a.5.5 0 1 0-.708.708l3 3a.5.5 0 0 0 .708 0',
          },
        ]),
        checkCircle: freezeInlinePaths([
          {
            d: 'M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14m0 1A8 8 0 1 0 8 0a8 8 0 0 0 0 16',
          },
          {
            d: 'm10.97 4.97-.02.022-3.473 4.425-2.093-2.094a.75.75 0 0 0-1.06 1.06L6.97 11.03a.75.75 0 0 0 1.079-.02l3.992-4.99a.75.75 0 0 0-1.071-1.05',
          },
        ]),
        clipboard: freezeInlinePaths([
          {
            d: 'M4 1.5H3a2 2 0 0 0-2 2V14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V3.5a2 2 0 0 0-2-2h-1v1h1a1 1 0 0 1 1 1V14a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1h1z',
          },
          {
            d: 'M9.5 1a.5.5 0 0 1 .5.5v1a.5.5 0 0 1-.5.5h-3a.5.5 0 0 1-.5-.5v-1a.5.5 0 0 1 .5-.5zm-3-1A1.5 1.5 0 0 0 5 1.5v1A1.5 1.5 0 0 0 6.5 4h3A1.5 1.5 0 0 0 11 2.5v-1A1.5 1.5 0 0 0 9.5 0z',
          },
        ]),
        codeSquare: freezeInlinePaths([
          {
            d: 'M14 1a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1zM2 0a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V2a2 2 0 0 0-2-2z',
          },
          {
            d: 'M6.854 4.646a.5.5 0 0 1 0 .708L4.207 8l2.647 2.646a.5.5 0 0 1-.708.708l-3-3a.5.5 0 0 1 0-.708l3-3a.5.5 0 0 1 .708 0m2.292 0a.5.5 0 0 0 0 .708L11.793 8l-2.647 2.646a.5.5 0 0 0 .708.708l3-3a.5.5 0 0 0 0-.708l-3-3a.5.5 0 0 0-.708 0',
          },
        ]),
        databaseCheck: freezeInlinePaths([
          {
            d: 'M12.5 16a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7m1.679-4.493-1.335 2.226a.75.75 0 0 1-1.174.144l-.774-.773a.5.5 0 0 1 .708-.708l.547.548 1.17-1.951a.5.5 0 1 1 .858.514',
          },
          {
            d: 'M12.096 6.223A5 5 0 0 0 13 5.698V7c0 .289-.213.654-.753 1.007a4.5 4.5 0 0 1 1.753.25V4c0-1.007-.875-1.755-1.904-2.223C11.022 1.289 9.573 1 8 1s-3.022.289-4.096.777C2.875 2.245 2 2.993 2 4v9c0 1.007.875 1.755 1.904 2.223C4.978 15.71 6.427 16 8 16c.536 0 1.058-.034 1.555-.097a4.5 4.5 0 0 1-.813-.927Q8.378 15 8 15c-1.464 0-2.766-.27-3.682-.687C3.356 13.875 3 13.373 3 13v-1.302c.271.202.58.378.904.525C4.978 12.71 6.427 13 8 13h.027a4.6 4.6 0 0 1 0-1H8c-1.464 0-2.766-.27-3.682-.687C3.356 10.875 3 10.373 3 10V8.698c.271.202.58.378.904.525C4.978 9.71 6.427 10 8 10q.393 0 .774-.024a4.5 4.5 0 0 1 1.102-1.132C9.298 8.944 8.666 9 8 9c-1.464 0-2.766-.27-3.682-.687C3.356 7.875 3 7.373 3 7V5.698c.271.202.58.378.904.525C4.978 6.711 6.427 7 8 7s3.022-.289 4.096-.777M3 4c0-.374.356-.875 1.318-1.313C5.234 2.271 6.536 2 8 2s2.766.27 3.682.687C12.644 3.125 13 3.627 13 4c0 .374-.356.875-1.318 1.313C10.766 5.729 9.464 6 8 6s-2.766-.27-3.682-.687C3.356 4.875 3 4.373 3 4',
          },
        ]),
        envelopeFill: freezeInlinePaths([
          {
            d: 'M.05 3.555A2 2 0 0 1 2 2h12a2 2 0 0 1 1.95 1.555L8 8.414zM0 4.697v7.104l5.803-3.558zM6.761 8.83l-6.57 4.027A2 2 0 0 0 2 14h12a2 2 0 0 0 1.808-1.144l-6.57-4.027L8 9.586zm3.436-.586L16 11.801V4.697z',
          },
        ]),
        fileEarmarkCode: freezeInlinePaths([
          {
            d: 'M14 4.5V14a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V2a2 2 0 0 1 2-2h5.5zm-3 0A1.5 1.5 0 0 1 9.5 3V1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V4.5z',
          },
          {
            d: 'M8.646 6.646a.5.5 0 0 1 .708 0l2 2a.5.5 0 0 1 0 .708l-2 2a.5.5 0 0 1-.708-.708L10.293 9 8.646 7.354a.5.5 0 0 1 0-.708m-1.292 0a.5.5 0 0 0-.708 0l-2 2a.5.5 0 0 0 0 .708l2 2a.5.5 0 0 0 .708-.708L5.707 9l1.647-1.646a.5.5 0 0 0 0-.708',
          },
        ]),
        geoAlt: freezeInlinePaths([
          {
            d: 'M12.166 8.94c-.524 1.062-1.234 2.12-1.96 3.07A32 32 0 0 1 8 14.58a32 32 0 0 1-2.206-2.57c-.726-.95-1.436-2.008-1.96-3.07C3.304 7.867 3 6.862 3 6a5 5 0 0 1 10 0c0 .862-.305 1.867-.834 2.94M8 16s6-5.686 6-10A6 6 0 0 0 2 6c0 4.314 6 10 6 10',
          },
          {
            d: 'M8 8a2 2 0 1 1 0-4 2 2 0 0 1 0 4m0 1a3 3 0 1 0 0-6 3 3 0 0 0 0 6',
          },
        ]),
        github: freezeInlinePaths([
          {
            d: 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8',
          },
        ]),
        globe: freezeInlinePaths([
          {
            d: 'M0 8a8 8 0 1 1 16 0A8 8 0 0 1 0 8m7.5-6.923c-.67.204-1.335.82-1.887 1.855A8 8 0 0 0 5.145 4H7.5zM4.09 4a9.3 9.3 0 0 1 .64-1.539 7 7 0 0 1 .597-.933A7.03 7.03 0 0 0 2.255 4zm-.582 3.5c.03-.877.138-1.718.312-2.5H1.674a7 7 0 0 0-.656 2.5zM4.847 5a12.5 12.5 0 0 0-.338 2.5H7.5V5zM8.5 5v2.5h2.99a12.5 12.5 0 0 0-.337-2.5zM4.51 8.5a12.5 12.5 0 0 0 .337 2.5H7.5V8.5zm3.99 0V11h2.653c.187-.765.306-1.608.338-2.5zM5.145 12q.208.58.468 1.068c.552 1.035 1.218 1.65 1.887 1.855V12zm.182 2.472a7 7 0 0 1-.597-.933A9.3 9.3 0 0 1 4.09 12H2.255a7 7 0 0 0 3.072 2.472M3.82 11a13.7 13.7 0 0 1-.312-2.5h-2.49c.062.89.291 1.733.656 2.5zm6.853 3.472A7 7 0 0 0 13.745 12H11.91a9.3 9.3 0 0 1-.64 1.539 7 7 0 0 1-.597.933M8.5 12v2.923c.67-.204 1.335-.82 1.887-1.855q.26-.487.468-1.068zm3.68-1h2.146c.365-.767.594-1.61.656-2.5h-2.49a13.7 13.7 0 0 1-.312 2.5m2.802-3.5a7 7 0 0 0-.656-2.5H12.18c.174.782.282 1.623.312 2.5zM11.27 2.461c.247.464.462.98.64 1.539h1.835a7 7 0 0 0-3.072-2.472c.218.284.418.598.597.933M10.855 4a8 8 0 0 0-.468-1.068C9.835 1.897 9.17 1.282 8.5 1.077V4z',
          },
        ]),
        house: freezeInlinePaths([
          {
            d: 'M8.707 1.5a1 1 0 0 0-1.414 0L.646 8.146a.5.5 0 0 0 .708.708L2 8.207V13.5A1.5 1.5 0 0 0 3.5 15h9a1.5 1.5 0 0 0 1.5-1.5V8.207l.646.647a.5.5 0 0 0 .708-.708L13 5.793V2.5a.5.5 0 0 0-.5-.5h-1a.5.5 0 0 0-.5.5v1.293zM13 7.207V13.5a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5V7.207l5-5z',
          },
        ]),
        image: freezeInlinePaths([
          {
            d: 'M6.002 5.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0',
          },
          {
            d: 'M2.002 1a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V3a2 2 0 0 0-2-2zm12 1a1 1 0 0 1 1 1v6.5l-3.777-1.947a.5.5 0 0 0-.577.093l-3.71 3.71-2.66-1.772a.5.5 0 0 0-.63.062L1.002 12V3a1 1 0 0 1 1-1z',
          },
        ]),
        keyFill: freezeInlinePaths([
          {
            d: 'M3.5 11.5a3.5 3.5 0 1 1 3.163-5H14L15.5 8 14 9.5l-1-1-1 1-1-1-1 1-1-1-1 1H6.663a3.5 3.5 0 0 1-3.163 2M2.5 9a1 1 0 1 0 0-2 1 1 0 0 0 0 2',
          },
        ]),
        layers: freezeInlinePaths([
          {
            d: 'M8.235 1.559a.5.5 0 0 0-.47 0l-7.5 4a.5.5 0 0 0 0 .882L3.188 8 .264 9.559a.5.5 0 0 0 0 .882l7.5 4a.5.5 0 0 0 .47 0l7.5-4a.5.5 0 0 0 0-.882L12.813 8l2.922-1.559a.5.5 0 0 0 0-.882zm3.515 7.008L14.438 10 8 13.433 1.562 10 4.25 8.567l3.515 1.874a.5.5 0 0 0 .47 0zM8 9.433 1.562 6 8 2.567 14.438 6z',
          },
        ]),
        lock: freezeInlinePaths([
          {
            fillRule: 'evenodd',
            d: 'M8 0a4 4 0 0 1 4 4v2.05a2.5 2.5 0 0 1 2 2.45v5a2.5 2.5 0 0 1-2.5 2.5h-7A2.5 2.5 0 0 1 2 13.5v-5a2.5 2.5 0 0 1 2-2.45V4a4 4 0 0 1 4-4M4.5 7A1.5 1.5 0 0 0 3 8.5v5A1.5 1.5 0 0 0 4.5 15h7a1.5 1.5 0 0 0 1.5-1.5v-5A1.5 1.5 0 0 0 11.5 7zM8 1a3 3 0 0 0-3 3v2h6V4a3 3 0 0 0-3-3',
          },
        ]),
        lockFill: freezeInlinePaths([
          {
            fillRule: 'evenodd',
            d: 'M8 0a4 4 0 0 1 4 4v2.05a2.5 2.5 0 0 1 2 2.45v5a2.5 2.5 0 0 1-2.5 2.5h-7A2.5 2.5 0 0 1 2 13.5v-5a2.5 2.5 0 0 1 2-2.45V4a4 4 0 0 1 4-4m0 1a3 3 0 0 0-3 3v2h6V4a3 3 0 0 0-3-3',
          },
        ]),
        patchCheck: freezeInlinePaths([
          {
            fillRule: 'evenodd',
            d: 'M10.354 6.146a.5.5 0 0 1 0 .708l-3 3a.5.5 0 0 1-.708 0l-1.5-1.5a.5.5 0 1 1 .708-.708L7 8.793l2.646-2.647a.5.5 0 0 1 .708 0',
          },
          {
            d: 'm10.273 2.513-.921-.944.715-.698.622.637.89-.011a2.89 2.89 0 0 1 2.924 2.924l-.01.89.636.622a2.89 2.89 0 0 1 0 4.134l-.637.622.011.89a2.89 2.89 0 0 1-2.924 2.924l-.89-.01-.622.636a2.89 2.89 0 0 1-4.134 0l-.622-.637-.89.011a2.89 2.89 0 0 1-2.924-2.924l.01-.89-.636-.622a2.89 2.89 0 0 1 0-4.134l.637-.622-.011-.89a2.89 2.89 0 0 1 2.924-2.924l.89.01.622-.636a2.89 2.89 0 0 1 4.134 0l-.715.698a1.89 1.89 0 0 0-2.704 0l-.92.944-1.32-.016a1.89 1.89 0 0 0-1.911 1.912l.016 1.318-.944.921a1.89 1.89 0 0 0 0 2.704l.944.92-.016 1.32a1.89 1.89 0 0 0 1.912 1.911l1.318-.016.921.944a1.89 1.89 0 0 0 2.704 0l.92-.944 1.32.016a1.89 1.89 0 0 0 1.911-1.912l-.016-1.318.944-.921a1.89 1.89 0 0 0 0-2.704l-.944-.92.016-1.32a1.89 1.89 0 0 0-1.912-1.911z',
          },
        ]),
        peopleFill: freezeInlinePaths([
          {
            d: 'M7 14s-1 0-1-1 1-4 5-4 5 3 5 4-1 1-1 1zm4-6a3 3 0 1 0 0-6 3 3 0 0 0 0 6m-5.784 6A2.24 2.24 0 0 1 5 13c0-1.355.68-2.75 1.936-3.72A6.3 6.3 0 0 0 5 9c-4 0-5 3-5 4s1 1 1 1zM4.5 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5',
          },
        ]),
        personFill: freezeInlinePaths([
          {
            d: 'M3 14s-1 0-1-1 1-4 6-4 6 3 6 4-1 1-1 1zm5-6a3 3 0 1 0 0-6 3 3 0 0 0 0 6',
          },
        ]),
        playFill: freezeInlinePaths([
          {
            d: 'm11.596 8.697-6.363 3.692c-.54.313-1.233-.066-1.233-.697V4.308c0-.63.692-1.01 1.233-.696l6.363 3.692a.802.802 0 0 1 0 1.393',
          },
        ]),
        shieldLock: freezeInlinePaths([
          {
            d: 'M5.338 1.59a61 61 0 0 0-2.837.856.48.48 0 0 0-.328.39c-.554 4.157.726 7.19 2.253 9.188a10.7 10.7 0 0 0 2.287 2.233c.346.244.652.42.893.533q.18.085.293.118a1 1 0 0 0 .101.025 1 1 0 0 0 .1-.025q.114-.034.294-.118c.24-.113.547-.29.893-.533a10.7 10.7 0 0 0 2.287-2.233c1.527-1.997 2.807-5.031 2.253-9.188a.48.48 0 0 0-.328-.39c-.651-.213-1.75-.56-2.837-.855C9.552 1.29 8.531 1.067 8 1.067c-.53 0-1.552.223-2.662.524zM5.072.56C6.157.265 7.31 0 8 0s1.843.265 2.928.56c1.11.3 2.229.655 2.887.87a1.54 1.54 0 0 1 1.044 1.262c.596 4.477-.787 7.795-2.465 9.99a11.8 11.8 0 0 1-2.517 2.453 7 7 0 0 1-1.048.625c-.28.132-.581.24-.829.24s-.548-.108-.829-.24a7 7 0 0 1-1.048-.625 11.8 11.8 0 0 1-2.517-2.453C1.928 10.487.545 7.169 1.141 2.692A1.54 1.54 0 0 1 2.185 1.43 63 63 0 0 1 5.072.56',
          },
          {
            d: 'M9.5 6.5a1.5 1.5 0 0 1-1 1.415l.385 1.99a.5.5 0 0 1-.491.595h-.788a.5.5 0 0 1-.49-.595l.384-1.99a1.5 1.5 0 1 1 2-1.415',
          },
        ]),
        shieldLockFill: freezeInlinePaths([
          {
            fillRule: 'evenodd',
            d: 'M8 0c-.69 0-1.843.265-2.928.56-1.11.3-2.229.655-2.887.87a1.54 1.54 0 0 0-1.044 1.262c-.596 4.477.787 7.795 2.465 9.99a11.8 11.8 0 0 0 2.517 2.453c.386.273.744.482 1.048.625.28.132.581.24.829.24s.548-.108.829-.24a7 7 0 0 0 1.048-.625 11.8 11.8 0 0 0 2.517-2.453c1.678-2.195 3.061-5.513 2.465-9.99a1.54 1.54 0 0 0-1.044-1.263 63 63 0 0 0-2.887-.87C9.843.266 8.69 0 8 0m0 5a1.5 1.5 0 0 1 .5 2.915l.385 1.99a.5.5 0 0 1-.491.595h-.788a.5.5 0 0 1-.49-.595l.384-1.99A1.5 1.5 0 0 1 8 5',
          },
        ]),
        terminal: freezeInlinePaths([
          {
            d: 'M6 9a.5.5 0 0 1 .5-.5h3a.5.5 0 0 1 0 1h-3A.5.5 0 0 1 6 9M3.854 4.146a.5.5 0 1 0-.708.708L4.793 6.5 3.146 8.146a.5.5 0 1 0 .708.708l2-2a.5.5 0 0 0 0-.708z',
          },
          {
            d: 'M2 1a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V3a2 2 0 0 0-2-2zm12 1a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z',
          },
        ]),
        trash: freezeInlinePaths([
          {
            d: 'M5.5 5.5A.5.5 0 0 1 6 6v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5m2.5 0a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5m3 .5a.5.5 0 0 0-1 0v6a.5.5 0 0 0 1 0z',
          },
          {
            d: 'M14.5 3a1 1 0 0 1-1 1H13v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4h-.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1H6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1h3.5a1 1 0 0 1 1 1zM4.118 4 4 4.059V13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.059L11.882 4zM2.5 3h11V2h-11z',
          },
        ]),
        trophyFill: freezeInlinePaths([
          {
            d: 'M2.5.5A.5.5 0 0 1 3 0h10a.5.5 0 0 1 .5.5q0 .807-.034 1.536a3 3 0 1 1-1.133 5.89c-.79 1.865-1.878 2.777-2.833 3.011v2.173l1.425.356c.194.048.377.135.537.255L13.3 15.1a.5.5 0 0 1-.3.9H3a.5.5 0 0 1-.3-.9l1.838-1.379c.16-.12.343-.207.537-.255L6.5 13.11v-2.173c-.955-.234-2.043-1.146-2.833-3.012a3 3 0 1 1-1.132-5.89A33 33 0 0 1 2.5.5m.099 2.54a2 2 0 0 0 .72 3.935c-.333-1.05-.588-2.346-.72-3.935m10.083 3.935a2 2 0 0 0 .72-3.935c-.133 1.59-.388 2.885-.72 3.935',
          },
        ]),
        x: freezeInlinePaths([
          {
            d: 'M4.646 4.646a.5.5 0 0 1 .708 0L8 7.293l2.646-2.647a.5.5 0 0 1 .708.708L8.707 8l2.647 2.646a.5.5 0 0 1-.708.708L8 8.707l-2.646 2.647a.5.5 0 0 1-.708-.708L7.293 8 4.646 5.354a.5.5 0 0 1 0-.708',
          },
        ]),
        xCircle: freezeInlinePaths([
          {
            d: 'M8 15A7 7 0 1 1 8 1a7 7 0 0 1 0 14m0 1A8 8 0 1 0 8 0a8 8 0 0 0 0 16',
          },
          {
            d: 'M4.646 4.646a.5.5 0 0 1 .708 0L8 7.293l2.646-2.647a.5.5 0 0 1 .708.708L8.707 8l2.647 2.646a.5.5 0 0 1-.708.708L8 8.707l-2.646 2.647a.5.5 0 0 1-.708-.708L7.293 8 4.646 5.354a.5.5 0 0 1 0-.708',
          },
        ]),
      } satisfies Record<string, readonly InlinePathDef[]>
    )
  );

export const ROUTE_UI_ICON_NAMES = Object.freeze([
  'arrowClockwise',
  'arrowCounterclockwise',
  'arrowLeft',
  'arrowRight',
  'arrowUpRight',
  'awardFill',
  'bellFill',
  'building',
  'buildingCheck',
  'buildings',
  'chatSquareText',
  'check2',
  'check2Square',
  'checkCircle',
  'checkCircleFill',
  'clipboard',
  'codeSlash',
  'codeSquare',
  'cpu',
  'databaseCheck',
  'envelopeFill',
  'exclamationTriangle',
  'exclamationTriangleFill',
  'fileEarmarkCode',
  'geoAlt',
  'github',
  'globe',
  'house',
  'image',
  'keyFill',
  'layers',
  'lightningChargeFill',
  'lock',
  'lockFill',
  'patchCheck',
  'peopleFill',
  'personFill',
  'playFill',
  'search',
  'shieldCheck',
  'shieldLock',
  'shieldLockFill',
  'shop',
  'starFill',
  'terminal',
  'trash',
  'trophyFill',
  'x',
  'xCircle',
] as const);

export type RouteUiIconName = (typeof ROUTE_UI_ICON_NAMES)[number];

const OBJECT_PROTO_KEYS_LOWER: ReadonlySet<string> = Object.freeze(
  new Set<string>([
    'tostring',
    'valueof',
    'hasownproperty',
    'isprototypeof',
    'propertyisenumerable',
    'tolocalestring',
    '__definegetter__',
    '__definesetter__',
    '__lookupgetter__',
    '__lookupsetter__',
  ])
);

const STRIPPED_SVG_PROP_KEYS_LOWER: ReadonlySet<string> = Object.freeze(
  new Set<string>([
    'name',
    'size',
    'width',
    'height',
    'viewbox',
    'children',
    'dangerouslysetinnerhtml',
    'class',
    'classname',
    'aria-label',
    'aria-labelledby',
    'aria-hidden',
    'role',
    'focusable',
    'stroke',
    'fill',
    'strokewidth',
    'key',
  ])
);

const SAFE_SVG_LENGTH_RE =
  /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|em|rem|%|ex|ch|lh|rlh|pt|pc|in|cm|mm|vw|vh|vmin|vmax|svw|svh|dvw|dvh|cqw|cqh|cqi|cqb)?$/i;

const SAFE_SVG_PROP_KEY_RE =
  /^(?:(?:data|aria)-[A-Za-z0-9_-]{1,60}|[A-Za-z][A-Za-z0-9]{0,63})$/;

const SAFE_SVG_STYLE_KEY_RE =
  /^(?:--[A-Za-z0-9_-]{1,62}|[A-Za-z][A-Za-z0-9]{0,63})$/;

const UNSAFE_SVG_STYLE_VALUE_RE =
  /[;{}\\"'<>`]|\/\*|\*\/|(?:url|image-set|expression)\s*\(|@import|(?:javascript|vbscript|data)\s*:|behavior\s*:|-moz-binding/i;

const WHITESPACE_CONTROL_RE = /[\r\n\t]+/g;
const MULTI_SPACE_RE = /\s+/g;
const MAX_SVG_DIMENSION = 4_096;
const MAX_REF_PROTO_DEPTH = 32;

export function isRouteUiIconName(name: unknown): name is RouteUiIconName {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 64 &&
    !HAS_CONTROL_CHAR_RE.test(name) &&
    !HAS_LONE_SURROGATE_RE.test(name) &&
    (Object.hasOwn(SHARED_SPRITE_ICONS, name) ||
      Object.hasOwn(HOME_SPRITE_ICONS, name) ||
      Object.hasOwn(INLINE_ROUTE_ICONS, name))
  );
}

function sanitizeSvgString(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const bounded = sliceUtf16Safe(raw, Math.max(maxLen * 4, 4_096));
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(WHITESPACE_CONTROL_RE, ' ')
    .replace(CONTROL_CHARS_RE, '')
    .replace(MULTI_SPACE_RE, ' ')
    .trim();
  const sliced = sliceUtf16Safe(cleaned, maxLen).trim();
  return sliced || undefined;
}

function sanitizeSvgDimension(raw: unknown): number | string | undefined {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return undefined;
    const normalized = normalizeZero(raw);
    return normalized > 0 ? Math.min(normalized, MAX_SVG_DIMENSION) : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  if (
    raw.length === 0 ||
    raw.length > 64 ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 32 ||
    !SAFE_SVG_LENGTH_RE.test(trimmed)
  ) {
    return undefined;
  }
  const numeric = Number.parseFloat(trimmed);
  return Number.isFinite(numeric) && numeric > 0 && numeric <= MAX_SVG_DIMENSION
    ? trimmed
    : undefined;
}

export function resolveSvgDimension(
  primary: unknown,
  fallback?: unknown
): number | string {
  return (
    sanitizeSvgDimension(primary) ?? sanitizeSvgDimension(fallback) ?? '1em'
  );
}

function parseExplicitAriaHidden(
  value: unknown
): boolean | 'true' | 'false' | undefined {
  if (
    value === true ||
    value === false ||
    value === 'true' ||
    value === 'false'
  ) {
    return value;
  }
  return undefined;
}

function parseSvgFocusable(
  value: unknown
): boolean | 'true' | 'false' | 'auto' | undefined {
  if (
    value === true ||
    value === false ||
    value === 'true' ||
    value === 'false' ||
    value === 'auto'
  ) {
    return value;
  }
  return undefined;
}

function readPropSafe(obj: unknown, key: string): unknown {
  if (
    obj === null ||
    obj === undefined ||
    typeof obj !== 'object' ||
    safeIsArray(obj) ||
    UNSAFE_OBJECT_KEYS.has(key.toLowerCase())
  ) {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function isUnsafePropKeyLower(lower: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(lower) || OBJECT_PROTO_KEYS_LOWER.has(lower);
}

function sanitizeSvgStyle(raw: unknown): CSSProperties | undefined {
  if (!isPlainRecord(raw)) return undefined;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return undefined;
  }
  const out: Record<string, string | number> = {};
  let count = 0;
  for (const key of keys) {
    if (
      isUnsafePropKeyLower(key.toLowerCase()) ||
      !SAFE_SVG_STYLE_KEY_RE.test(key)
    ) {
      continue;
    }
    let value: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      value = raw[key];
    } catch {
      continue;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) continue;
      setSafeOwnProperty(out, key, normalizeZero(value));
      count += 1;
    } else if (typeof value === 'string') {
      const cleaned = sanitizeSvgString(value, 256);
      if (cleaned !== undefined && !UNSAFE_SVG_STYLE_VALUE_RE.test(cleaned)) {
        setSafeOwnProperty(out, key, cleaned);
        count += 1;
      }
    }
  }
  return count > 0 ? (out as CSSProperties) : undefined;
}

function isSafeRef(ref: unknown): boolean {
  if (typeof ref === 'function') {
    try {
      Object.getPrototypeOf(ref);
      return true;
    } catch {
      return false;
    }
  }
  if (ref === null || ref === undefined || typeof ref !== 'object') {
    return false;
  }
  try {
    if (Array.isArray(ref)) return false;
    const ownDescriptor = Object.getOwnPropertyDescriptor(ref, 'current');
    if (ownDescriptor) {
      return (
        typeof ownDescriptor.set === 'function' ||
        (ownDescriptor.writable === true && !Object.isFrozen(ref))
      );
    }
    const extensible = Object.isExtensible(ref);
    let proto: unknown = Object.getPrototypeOf(ref);
    for (
      let depth = 0;
      depth < MAX_REF_PROTO_DEPTH && proto !== null && proto !== undefined;
      depth += 1
    ) {
      const protoDescriptor = Object.getOwnPropertyDescriptor(proto, 'current');
      if (protoDescriptor) {
        return (
          typeof protoDescriptor.set === 'function' ||
          (protoDescriptor.writable === true && extensible)
        );
      }
      proto = Object.getPrototypeOf(proto);
    }
    return false;
  } catch {
    return false;
  }
}

function collectSafeSvgProps(
  rawProps: Record<string, unknown>
): Partial<SVGProps<SVGSVGElement>> {
  let keys: string[];
  try {
    keys = Object.keys(rawProps);
  } catch {
    return {};
  }

  const next: Record<string, unknown> = {};
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (
      isUnsafePropKeyLower(lower) ||
      STRIPPED_SVG_PROP_KEYS_LOWER.has(lower) ||
      !SAFE_SVG_PROP_KEY_RE.test(key)
    ) {
      continue;
    }
    if (lower === 'style' && key !== 'style') {
      continue;
    }
    if (lower === 'ref' && key !== 'ref') {
      continue;
    }
    let value: unknown;
    try {
      if (!Object.hasOwn(rawProps, key)) continue;
      value = rawProps[key];
    } catch {
      continue;
    }
    if (value === undefined || value === null) {
      continue;
    }
    if (key === 'style') {
      const safeStyle = sanitizeSvgStyle(value);
      if (safeStyle) {
        setSafeOwnProperty(next, 'style', safeStyle);
      }
      continue;
    }
    if (key === 'ref') {
      if (isSafeRef(value)) {
        setSafeOwnProperty(next, 'ref', value);
      }
      continue;
    }
    if (typeof value === 'string') {
      if (
        HAS_CONTROL_CHAR_RE.test(value) ||
        HAS_LONE_SURROGATE_RE.test(value)
      ) {
        const cleaned = sanitizeSvgString(value, 1_024);
        if (cleaned !== undefined) {
          setSafeOwnProperty(next, key, cleaned);
        }
      } else {
        setSafeOwnProperty(next, key, value);
      }
      continue;
    }
    if (typeof value === 'number') {
      if (Number.isFinite(value)) {
        setSafeOwnProperty(next, key, normalizeZero(value));
      }
      continue;
    }
    if (typeof value === 'boolean') {
      setSafeOwnProperty(next, key, value);
      continue;
    }
    if (typeof value === 'function') {
      try {
        Object.getPrototypeOf(value);
        setSafeOwnProperty(next, key, value);
      } catch {
        // Skip revoked function Proxies.
      }
    }
  }
  return next as Partial<SVGProps<SVGSVGElement>>;
}

export interface RouteUiIconProps extends Omit<
  SVGProps<SVGSVGElement>,
  'children' | 'viewBox'
> {
  readonly name: RouteUiIconName;
  readonly size?: string | number;
}

/**
 * Lightweight server-safe icon renderer for developers, auth, error, admin,
 * merchant, item, and leaderboard badge routes (DOS/Rate#3897). Reuses cached
 * `/img/icons.svg` and `/img/home-icons.svg` sprites where glyphs exist, and
 * falls back to compact 16x16 inline Bootstrap SVG paths for the remaining
 * icons so `react-icons/bs` is never imported on these routes.
 */
export function RouteUiIcon(rawProps: RouteUiIconProps) {
  if (
    rawProps === null ||
    rawProps === undefined ||
    typeof rawProps !== 'object' ||
    safeIsArray(rawProps)
  ) {
    return null;
  }

  const rawName = readPropSafe(rawProps, 'name');
  if (!isRouteUiIconName(rawName)) {
    return null;
  }

  const rawSize = readPropSafe(rawProps, 'size');
  const resolvedWidth = resolveSvgDimension(
    readPropSafe(rawProps, 'width'),
    rawSize
  );
  const resolvedHeight = resolveSvgDimension(
    readPropSafe(rawProps, 'height'),
    rawSize
  );
  const resolvedClassName = sanitizeSvgString(
    readPropSafe(rawProps, 'className'),
    1_024
  );
  const resolvedAriaLabel = sanitizeSvgString(
    readPropSafe(rawProps, 'aria-label'),
    256
  );
  const resolvedAriaLabelledBy = sanitizeSvgString(
    readPropSafe(rawProps, 'aria-labelledby'),
    256
  );
  const resolvedRole = sanitizeSvgString(readPropSafe(rawProps, 'role'), 64);

  const isLabeled =
    resolvedAriaLabel !== undefined ||
    resolvedAriaLabelledBy !== undefined ||
    resolvedRole === 'img';
  const explicitAriaHidden = parseExplicitAriaHidden(
    readPropSafe(rawProps, 'aria-hidden')
  );
  const resolvedAriaHidden =
    explicitAriaHidden !== undefined
      ? explicitAriaHidden
      : isLabeled
        ? undefined
        : true;
  const isDecorative =
    resolvedAriaHidden === true || resolvedAriaHidden === 'true';
  const resolvedFocusable = isDecorative
    ? 'false'
    : parseSvgFocusable(readPropSafe(rawProps, 'focusable'));

  const safeProps = collectSafeSvgProps(
    rawProps as unknown as Record<string, unknown>
  );

  if (Object.hasOwn(SHARED_SPRITE_ICONS, rawName)) {
    return (
      <SpriteIcon
        {...safeProps}
        name={SHARED_SPRITE_ICONS[rawName]!}
        width={resolvedWidth}
        height={resolvedHeight}
        aria-hidden={resolvedAriaHidden}
        aria-label={resolvedAriaLabel}
        aria-labelledby={resolvedAriaLabelledBy}
        role={resolvedRole}
        focusable={resolvedFocusable}
        className={resolvedClassName}
      />
    );
  }

  if (Object.hasOwn(HOME_SPRITE_ICONS, rawName)) {
    return (
      <HomeSpriteIcon
        {...safeProps}
        name={HOME_SPRITE_ICONS[rawName]!}
        width={resolvedWidth}
        height={resolvedHeight}
        aria-hidden={resolvedAriaHidden}
        aria-label={resolvedAriaLabel}
        aria-labelledby={resolvedAriaLabelledBy}
        role={resolvedRole}
        focusable={resolvedFocusable}
        className={resolvedClassName}
      />
    );
  }

  if (Object.hasOwn(INLINE_ROUTE_ICONS, rawName)) {
    const paths = INLINE_ROUTE_ICONS[rawName]!;
    return (
      <svg
        {...safeProps}
        stroke="currentColor"
        fill="currentColor"
        strokeWidth="0"
        viewBox="0 0 16 16"
        width={resolvedWidth}
        height={resolvedHeight}
        aria-hidden={resolvedAriaHidden}
        aria-label={resolvedAriaLabel}
        aria-labelledby={resolvedAriaLabelledBy}
        role={resolvedRole}
        focusable={resolvedFocusable}
        className={resolvedClassName}
      >
        {paths.map((p, idx) => (
          <path key={idx} d={p.d} fillRule={p.fillRule} />
        ))}
      </svg>
    );
  }

  return null;
}
