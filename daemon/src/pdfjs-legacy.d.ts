/** pdfjs-dist 的 legacy ESM 构建没有自带类型声明，这里复用主包类型 */
declare module 'pdfjs-dist/legacy/build/pdf.mjs' {
  export * from 'pdfjs-dist';
}
