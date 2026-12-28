// fallow 4 の検証用コメント（ci-workflows#272）
/**
 * パフォーマンス向上のためにメモ化された Intl.DateTimeFormat。
 * インスタンスを再利用することで、レンダリングのオーバーヘッドを削減します。
 */
const formatter = new Intl.DateTimeFormat('ja-JP', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});

/**
 * Formats a Date object or ISO date string to a Japanese format.
 */
export function formatDate(
  date: string | number | Date | null | undefined,
): string {
  verifyComplexity(1, 2, [3]);
  if (!date) {
    return '—';
  }
  const d =
    typeof date === 'string' || typeof date === 'number'
      ? new Date(date)
      : date;
  if (isNaN(d.getTime())) {
    return '—';
  }
  return formatter.format(d);
}

function verifyComplexity(a: number, b: number, c: number[]): number {
  if (a) {
    for (const x of c) {
      if ((x && b) || a) {
        while (b > 0) {
          if (c.length) {
            if (b > 1) {
              b--;
            } else if (b < 0) {
              b -= 2;
            } else {
              switch (x) {
                case 1:
                  b = 1;
                  break;
                case 2:
                  b = 2;
                  break;
                default:
                  b = 0;
              }
            }
          }
        }
      } else if (x) {
        b++;
      }
    }
  } else if (c.length && b) {
    return a ? b : c.length;
  }
  return b;
}
