/** 页面渲染（P0 留桩，P1 随阅读器交付 pdfjs + @napi-rs/canvas 实现） */
import { ApiError, ERROR_CODES } from './types.js';

export async function renderPageImage(bookId: string, page: number, dpi = 144): Promise<never> {
  throw new ApiError(
    ERROR_CODES.NOT_IMPLEMENTED,
    'get_page_image 将在 P1（浏览器阅读器 + 渲染管线）交付；P0 请先用 get_page_text / get_chapter_text 读取内容',
    501,
    { book_id: bookId, page, dpi, planned_phase: 'P1' },
  );
}
