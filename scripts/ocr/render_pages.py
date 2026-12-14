#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""书蛊 OCR 管线 · 页面栅格化（DESIGN.md §11 / 方案 C）

把 PDF 指定页按给定 dpi 渲染成 PNG，并输出每页的 pt 尺寸 / 像素尺寸元数据。
OCR 的像素坐标只有配上「同页 pt 尺寸」才能换算回 PDF 坐标，缺一不可。

用法：
    python scripts/ocr/render_pages.py --pdf book.pdf --out-dir temp/ocr/x/rasters \
        --dpi 300 --pages 1-20,35
    python scripts/ocr/render_pages.py --pdf book.pdf --out-dir temp/ocr/x --pages all --meta-only

输出（stdout 或 --out-json 文件）：
    {"pdf": "...", "page_count": 626, "dpi": 300, "pages": [
        {"page": 30, "width_pt": 595.3, "height_pt": 841.9,
         "image_width": 2480, "image_height": 3508, "png": "...", "rotation": 0}],
     "failures": []}
"""
import argparse
import json
import os
import sys
import traceback


def parse_pages(spec, total):
    """'all' / '1-20,35' / '3' -> 升序页码列表（1-based，越界自动裁剪）"""
    if not spec or spec.strip().lower() in ('all', '*'):
        return list(range(1, total + 1))
    out = []
    for chunk in spec.replace('，', ',').split(','):
        chunk = chunk.strip()
        if not chunk:
            continue
        if '-' in chunk:
            a, _, b = chunk.partition('-')
            try:
                start, end = int(a), int(b)
            except ValueError:
                continue
            if start > end:
                start, end = end, start
            out.extend(range(start, end + 1))
        else:
            try:
                out.append(int(chunk))
            except ValueError:
                continue
    seen, uniq = set(), []
    for p in out:
        if 1 <= p <= total and p not in seen:
            seen.add(p)
            uniq.append(p)
    return sorted(uniq)


def main():
    ap = argparse.ArgumentParser(description='render PDF pages to PNG for OCR')
    ap.add_argument('--pdf', required=True)
    ap.add_argument('--out-dir', required=True)
    ap.add_argument('--dpi', type=int, default=300)
    ap.add_argument('--pages', default='all', help="页码表达式：'all' / '1-20' / '1,3,5'")
    ap.add_argument('--prefix', default='p', help='PNG 文件名前缀，实际名形如 p0030.png')
    ap.add_argument('--meta-only', action='store_true', help='只算元数据不落 PNG（ABBYY XML 模式用）')
    ap.add_argument('--out-json', default='', help='把结果 JSON 写入该路径（UTF-8）')
    args = ap.parse_args()

    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

    try:
        import fitz  # PyMuPDF
    except ImportError:
        print(json.dumps({'error': 'PyMuPDF 未安装，请执行 pip install pymupdf'}, ensure_ascii=False))
        return 2

    pdf_path = os.path.abspath(args.pdf)
    if not os.path.isfile(pdf_path):
        print(json.dumps({'error': 'PDF 不存在: %s' % pdf_path}, ensure_ascii=False))
        return 2

    out_dir = os.path.abspath(args.out_dir)
    os.makedirs(out_dir, exist_ok=True)

    doc = fitz.open(pdf_path)
    total = doc.page_count
    targets = parse_pages(args.pages, total)

    pages, failures = [], []
    for pno in targets:
        try:
            page = doc.load_page(pno - 1)
            rect = page.rect  # 已考虑 /Rotate 的显示尺寸，单位 pt
            width_pt = round(float(rect.width), 2)
            height_pt = round(float(rect.height), 2)
            image_w = int(round(width_pt / 72.0 * args.dpi))
            image_h = int(round(height_pt / 72.0 * args.dpi))
            png_path = ''
            if not args.meta_only:
                try:
                    pix = page.get_pixmap(dpi=args.dpi, alpha=False)
                except TypeError:  # 老版本 PyMuPDF 无 dpi 参数
                    pix = page.get_pixmap(matrix=fitz.Matrix(args.dpi / 72.0, args.dpi / 72.0), alpha=False)
                png_path = os.path.join(out_dir, '%s%04d.png' % (args.prefix, pno))
                pix.save(png_path)
                image_w, image_h = pix.width, pix.height
            pages.append({
                'page': pno,
                'width_pt': width_pt,
                'height_pt': height_pt,
                'image_width': int(image_w),
                'image_height': int(image_h),
                'png': png_path,
                'rotation': int(getattr(page, 'rotation', 0) or 0),
            })
        except Exception as exc:  # 单页失败不打断整批
            failures.append({'page': pno, 'error': '%s: %s' % (type(exc).__name__, exc)})
            sys.stderr.write('render page %d failed: %s\n' % (pno, traceback.format_exc(limit=1)))

    doc.close()

    payload = {
        'pdf': pdf_path,
        'page_count': total,
        'dpi': args.dpi,
        'pages': pages,
        'failures': failures,
    }
    text = json.dumps(payload, ensure_ascii=False)
    if args.out_json:
        with open(args.out_json, 'w', encoding='utf-8') as fh:
            fh.write(text)
    print(text)
    return 0 if pages else 1


if __name__ == '__main__':
    sys.exit(main())
