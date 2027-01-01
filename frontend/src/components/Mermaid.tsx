import { useEffect, useId, useRef } from 'react';
import mermaid from 'mermaid';
import DOMPurify from 'dompurify';

// v11 までの見た目に寄せる設定。配置は v13 の `layered` で、dagre と同じにはならない。
// v12 までの `default` テーマは v13 で `classic` に改名され、v13 の `default` は別の新しいテーマを指す。
// フォントと線の形とラベルの折り返し幅は v13 の既定値が異なるため、明示する。
// 折り返し幅は、Help.tsx のフロー図が `<br>` の位置以外で改行されない値にする。
// 文字幅の広い Verdana で表示される端末でも改行されない幅を取る。
mermaid.initialize({
  startOnLoad: false,
  theme: 'classic',
  fontFamily: '"trebuchet ms", verdana, arial, sans-serif',
  flowchart: { curve: 'basis', wrappingWidth: 280 },
  securityLevel: 'strict',
});

interface MermaidProps {
  chart: string;
  /**
   * true のとき、`mermaid.render` が `bindFunctions` を返せば、サニタイズ後の DOM に適用する。
   *
   * mermaid v13 は `click` のコールバックをコアで扱わず、
   * `@mermaid-js/plugin-interactions` を登録して `securityLevel: 'loose'` にしない限り
   * `bindFunctions` を返さない。本コンポーネントはどちらも満たさないため、
   * 現状は指定しても何も起きない。
   */
  interactive?: boolean;
}

// mermaid v13 の本体はラベルを SVG の <text> で出力するため、HTML ラベルのプラグインを
// 登録していない現状では、以下の <foreignObject> の退避と復元は対象が無い。
//
// Mermaid v11 のフローチャートはノードラベルを <foreignObject> 内に xhtml 名前空間の
// <div>/<span>/<p>/<br> として描画する。DOMPurify の SVG プロファイルは xhtml 子要素を
// 剥がしてしまうため、SVG 本体と foreignObject 内 HTML を別プロファイルで二段階に
// サニタイズし、最後に foreignObject へ戻す。これでラベル文字を保持しつつ、XSS は
// foreignObject 内外いずれの注入も防げる（中身は HTML profile、外側は SVG profile）。
function sanitizeMermaidSvg(svgContent: string): string {
  // text/html パーサーを使う。`image/svg+xml` だと <br> が XML void でないため
  // 後続テキストノードを巻き込んで壊れる。HTML パーサーは foreignObject 内の
  // HTML を仕様通り解釈するので Mermaid 出力をそのまま読める。
  const parser = new DOMParser();
  const sourceDoc = parser.parseFromString(svgContent, 'text/html');
  const sourceSvg = sourceDoc.querySelector('svg');
  if (!sourceSvg) {
    return '';
  }

  // 1. 各 foreignObject の中身を HTML として抽出し、HTML プロファイルでサニタイズして退避。
  const sourceForeignObjects = sourceSvg.querySelectorAll('foreignObject');
  const sanitizedInners: string[] = Array.from(sourceForeignObjects).map((fo) =>
    DOMPurify.sanitize(fo.innerHTML, {
      ALLOWED_TAGS: ['div', 'span', 'p', 'br'],
      ALLOWED_ATTR: ['class', 'style', 'xmlns'],
    }),
  );

  // 2. パース済みの sourceSvg を DOM ノードとして DOMPurify に渡し、RETURN_DOM:true で
  //    サニタイズ済み DOM を直接受け取る。DOMPurify v3 は RETURN_DOM:true で
  //    ラッパー要素を返す場合があるため、SVG 要素を querySelector で取り直す（防御的）。
  const sanitizedRoot = DOMPurify.sanitize(sourceSvg, {
    USE_PROFILES: { svg: true },
    ADD_TAGS: ['style', 'foreignObject'],
    RETURN_DOM: true,
    RETURN_DOM_FRAGMENT: false,
  }) as Element | null;
  if (!sanitizedRoot) {
    return '';
  }
  const resultSvg =
    sanitizedRoot.tagName.toLowerCase() === 'svg'
      ? sanitizedRoot
      : sanitizedRoot.querySelector('svg');
  if (!resultSvg) {
    return '';
  }

  // 3. 空になった foreignObject へ退避したラベルを戻す。
  const resultForeignObjects = resultSvg.querySelectorAll('foreignObject');
  // サニタイズで foreignObject が除去された場合、インデックス不整合を防ぐ
  if (resultForeignObjects.length !== sanitizedInners.length) {
    console.warn(
      'foreignObject count mismatch after sanitization:',
      sanitizedInners.length,
      '→',
      resultForeignObjects.length,
    );
  }
  resultForeignObjects.forEach((fo, i) => {
    const inner = sanitizedInners[i];
    if (inner) {
      fo.innerHTML = inner;
    }
  });

  return resultSvg.outerHTML;
}

export default function Mermaid({ chart, interactive = false }: MermaidProps) {
  const uniqueId = useId();
  const id = useRef(`mermaid-${uniqueId.replace(/:/g, '')}`);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let ignore = false;
    const renderChart = async () => {
      try {
        const { svg: svgContent, bindFunctions } = await mermaid.render(
          id.current,
          chart,
        );
        const container = containerRef.current;
        if (ignore || !container) {
          return;
        }
        container.innerHTML = sanitizeMermaidSvg(svgContent);
        if (interactive) {
          bindFunctions?.(container);
        }
      } catch (err) {
        if (!ignore) {
          console.error('Mermaid rendering failed', err);
          if (containerRef.current) {
            containerRef.current.innerHTML = '';
          }
        }
      }
    };
    void renderChart();
    return () => {
      ignore = true;
    };
  }, [chart, interactive]);

  return <div ref={containerRef} />;
}
