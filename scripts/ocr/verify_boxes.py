#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""书蛊 OCR 管线 · 字符框叠加核对（DESIGN.md §11 自检步骤）

把 textmap.json 里某一页的行框 / 字符框按 pt 坐标等比放大画回渲染图，
用来肉眼判断 OCR 框是否错位（错位 > 半个字高即该页判 degraded）。

用法：
    python scripts/ocr/verify_boxes.py --textmap temp/ocr/x/textmap.json \
        --pdf book.pdf --page 30 --lines 6 --out temp/ocr/x/verify_p30.png

输出：stdout 打印该页前若干行文本 + 框坐标摘要（JSON），并落一张叠加图。
"""
import argparse
import json
import os
import sys


def main():
    ap = argparse.ArgumentParser(description='overlay textmap boxes on rendered page')
    ap.add_argument('--textmap', required=True)
    ap.add_argument('--pdf', required=True)
    ap.add_argument('--page', type=int, required=True)
    ap.add_argument('--lines', type=int, default=6, help='只画前 N 行（0=全页）')
    ap.add_argument('--out', required=True)
    ap.add_argument('--dpi', type=int, default=150)
    args = ap.parse_args()

    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

    import fitz

    with open(args.textmap, 'r', encoding='utf-8') as fh:
        tm = json.load(fh)
    page_obj = None
    for p in tm.get('pages', []):
        if int(p.get('page')) == args.page:
            page_obj = p
            break
    if page_obj is None:
        print(json.dumps({'error': 'textmap 中无该页: %d' % args.page}, ensure_ascii=False))
        return 2

    doc = fitz.open(os.path.abspath(args.pdf))
    page = doc.load_page(args.page - 1)
    try:
        pix = page.get_pixmap(dpi=args.dpi, alpha=False)
    except TypeError:
        pix = page.get_pixmap(matrix=fitz.Matrix(args.dpi / 72.0, args.dpi / 72.0), alpha=False)

    width_pt = float(page_obj.get('width') or 0) or float(page.rect.width)
    k = pix.width / width_pt if width_pt else args.dpi / 72.0

    out_path = os.path.abspath(args.out)
    os.makedirs(os.path.dirname(out_path) or '.', exist_ok=True)
    pix.save(out_path)

    lines = page_obj.get('lines', [])
    sel = lines if args.lines <= 0 else lines[: args.lines]

    # 二次打开为可绘图对象：用 Pixmap + fitz.Pixmap 无法画线，改为在新建 PDF 页上绘制后栅格化
    tmp_doc = fitz.open()
    tmp_page = tmp_doc.new_page(width=page.rect.width, height=page.rect.height)
    tmp_page.insert_image(tmp_page.rect, filename=out_path)
    red = (1, 0, 0)
    blue = (0, 0.35, 0.95)
    for idx, line in enumerate(sel, 1):
        lx0, ly0, lx1, ly1 = [float(v) for v in line.get('bbox', [0, 0, 0, 0])]
        tmp_page.draw_rect(fitz.Rect(lx0, ly0, lx1, ly1), color=red, width=0.8)
        for ch in line.get('chars', []):
            bx0, by0, bx1, by1 = [float(v) for v in ch.get('bbox', [0, 0, 0, 0])]
            tmp_page.draw_rect(fitz.Rect(bx0, by0, bx1, by1), color=blue, width=0.3)
        # 行号标在行首左侧，便于对照 JSON 摘要
        tmp_page.insert_text((max(1.0, lx0 - 14), (ly0 + ly1) / 2), str(idx), fontsize=7, color=red)

    tmp_page.get_pixmap(dpi=args.dpi, alpha=False).save(out_path)
    tmp_doc.close()
    doc.close()

    summary = {
        'page': args.page,
        'width_pt': width_pt,
        'height_pt': float(page_obj.get('height') or 0),
        'line_count': len(lines),
        'drawn_lines': len(sel),
        'scale_px_per_pt': round(k, 3),
        'out': out_path,
        'sample': [
            {
                'i': i,
                'text': l.get('text', ''),
                'bbox': [round(float(v), 2) for v in l.get('bbox', [])],
                'chars': len(l.get('chars', [])),
            }
            for i, l in enumerate(sel, 1)
        ],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
