/**
 * The spoken value of a slider handle: the number and its unit, so a screen
 * reader says "2 triệu đồng" instead of a bare "2" (DOS/Rate#2307).
 */
export function sliderValueText(value: number, unitSuffix = ''): string {
  return unitSuffix ? `${value} ${unitSuffix}` : String(value);
}
